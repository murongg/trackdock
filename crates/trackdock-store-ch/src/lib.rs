mod compiler;

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use tracing::info;
use trackdock_core::{
    AiCrawlerHit, AiModelStat, AiObservabilityResult, BreakdownQuery, BreakdownResult,
    BreakdownRow, CrawlerSourceStat, CrawlerSummaryResult, DateRange, EnrichedEvent, EventListQuery,
    EventPage, EventSource, EventStore, FieldRef, FilterRule, FunnelOrder, FunnelQuery,
    FunnelResult, FunnelStepResult, LiveStatsResult, MaintenanceStats, MetricAgg, MetricsQuery,
    MetricsResult, ProfileListPage, ProfileListQuery, ProfileMutation, ProfileSummary,
    ProfileTimelineQuery, ReplaySegment, ReplaySessionSummary, RetentionCohortRow, RetentionQuery,
    RetentionResult, SessionBreakdownQuery, SessionDelta, SessionDimension, SessionListPage,
    SessionListQuery, SessionListRow, StandardColumn,
    TimelinePage, TrackdockError, TrackdockResult, TrendQuery, TrendResult,
    TrendSeriesResult,
};
use url::Url;
use uuid::Uuid;

use crate::compiler::{
    agg_sql_expr_with_profile_ex, compile_filters_param_mode, compile_single_filter_param_mode,
    escape_ch_str, field_text_expr_mode, ChParams,
};

const CORE_MIGRATION_SQL: &str = include_str!("../../../migrations/clickhouse/0001_core_tables.sql");
const ROLLUP_MIGRATION_SQL: &str =
    include_str!("../../../migrations/clickhouse/0002_rollups_and_indexes.sql");
const OVERVIEW_DIM_ROLLUP_MIGRATION_SQL: &str =
    include_str!("../../../migrations/clickhouse/0003_overview_and_dim_rollups.sql");

const APPROX_UNIQ_SPAN_THRESHOLD_MS: i64 = 30 * 86_400_000;

/// L2 ClickHouse OLAP `EventStore` communicating over ClickHouse's native HTTP interface
/// (`FORMAT JSONEachRow` for high-throughput batch writes, `FORMAT JSON` for analytical reads).
#[derive(Clone)]
pub struct ClickHouseStore {
    http: reqwest::Client,
    endpoint: String,
    database: String,
    username: Option<String>,
    password: Option<String>,
    /// When true (default), appends `FINAL` to `events` SELECTs for exact retry deduplication.
    /// Set `TRACKDOCK_CH_SELECT_FINAL=false` on clean single-write pipelines for 2-4x faster scans.
    select_final: bool,
    /// When true (`TRACKDOCK_CH_NATIVE_JSON=true` on ClickHouse v25.3+), compiles `props.*`
    /// to columnar native JSON subcolumn access (`properties.\`key\``) instead of `JSONExtract*`.
    native_json: bool,
}

#[derive(Deserialize)]
struct ChJsonResponse<T> {
    data: Vec<T>,
}

impl ClickHouseStore {
    async fn maintain(
        &self,
        project: Option<Uuid>,
        retention_days: u32,
    ) -> TrackdockResult<MaintenanceStats> {
        let cutoff = Utc::now().timestamp_millis() - (retention_days as i64) * 86_400_000;
        let hour_cutoff = (cutoff / 3_600_000) * 3_600_000;
        let day_cutoff = (cutoff / 86_400_000) * 86_400_000;
        let scope = project
            .map(|id| format!("project_id = toUUID('{}') AND ", id))
            .unwrap_or_default();
        for (table, col, bound) in [
            ("events", "created_at", cutoff),
            ("events_hourly_rollup", "hour_ts", hour_cutoff),
            ("events_overview_hourly_rollup", "hour_ts", hour_cutoff),
            ("events_daily_dim_rollup", "day_ts", day_cutoff),
            ("sessions", "ended_at", cutoff),
            ("ai_crawler_hits", "created_at", cutoff),
            ("replay_segments", "started_at", cutoff),
        ] {
            let _ = self
                .exec_raw(
                    &format!("ALTER TABLE {table} DELETE WHERE {scope}{col} < {bound} SETTINGS mutations_sync = 1"),
                    Some(&self.database),
                )
                .await?;
        }
        Ok(MaintenanceStats {
            deleted_events: 0,
            dropped_partitions: 0,
        })
    }

    /// Connects to a ClickHouse URL (`clickhouse://user:pass@host:8123/db` or `http(s)://...`)
    /// and ensures core analytical tables exist.
    pub async fn connect(raw_url: &str) -> TrackdockResult<Self> {
        let store = Self::from_url(raw_url)?;
        store.ensure_schema().await?;
        info!(
            endpoint = %store.endpoint,
            database = %store.database,
            "initialized L2 ClickHouse EventStore"
        );
        Ok(store)
    }

    pub fn from_url(raw_url: &str) -> TrackdockResult<Self> {
        let normalized = if let Some(rest) = raw_url.strip_prefix("clickhouse://") {
            format!("http://{rest}")
        } else {
            raw_url.to_string()
        };
        let parsed = Url::parse(&normalized)
            .map_err(|e| TrackdockError::InvalidInput(format!("invalid ClickHouse URL: {e}")))?;

        let scheme = parsed.scheme();
        let host = parsed
            .host_str()
            .ok_or_else(|| TrackdockError::InvalidInput("ClickHouse URL missing host".into()))?;
        let port = parsed.port().unwrap_or(8123);
        let endpoint = format!("{scheme}://{host}:{port}");
        let database = parsed
            .path()
            .trim_start_matches('/')
            .split('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_string();
        let username = if parsed.username().is_empty() {
            None
        } else {
            Some(percent_decode_str(parsed.username()))
        };
        let password = parsed.password().map(percent_decode_str);

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| TrackdockError::Internal(format!("build http client: {e}")))?;

        let select_final = std::env::var("TRACKDOCK_CH_SELECT_FINAL")
            .ok()
            .map(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off"))
            .unwrap_or(true);
        let native_json = std::env::var("TRACKDOCK_CH_NATIVE_JSON")
            .ok()
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);

        Ok(Self {
            http,
            endpoint,
            database,
            username,
            password,
            select_final,
            native_json,
        })
    }

    pub fn with_select_final(mut self, enabled: bool) -> Self {
        self.select_final = enabled;
        self
    }

    pub fn with_native_json(mut self, enabled: bool) -> Self {
        self.native_json = enabled;
        self
    }

    fn events_from(&self) -> &'static str {
        if self.select_final {
            "events FINAL"
        } else {
            "events"
        }
    }

    /// ClickHouse grammar requires the table alias BEFORE `FINAL` (`events AS e FINAL`), never
    /// `events FINAL AS e` (which fails with Code 62 SYNTAX_ERROR).
    fn events_from_alias(&self, alias: &str) -> String {
        if self.select_final {
            format!("events AS {alias} FINAL")
        } else {
            format!("events AS {alias}")
        }
    }

    async fn ensure_schema(&self) -> TrackdockResult<()> {
        let db = self.database.clone();
        if db != "default" {
            self.exec_raw(&format!("CREATE DATABASE IF NOT EXISTS `{}`", db.replace('`', "")), None)
                .await?;
        }
        for migration_sql in [
            CORE_MIGRATION_SQL,
            ROLLUP_MIGRATION_SQL,
            OVERVIEW_DIM_ROLLUP_MIGRATION_SQL,
            include_str!("../../../migrations/clickhouse/0004_counter_operations.sql"),
            include_str!("../../../migrations/clickhouse/0005_crawler_sources.sql"),
            include_str!("../../../migrations/clickhouse/0006_visitor_networks.sql"),
        ] {
            for stmt in migration_sql.split(';') {
                let trimmed = stmt.trim();
                if trimmed.is_empty()
                    || trimmed
                        .lines()
                        .all(|l| l.trim().is_empty() || l.trim().starts_with("--"))
                {
                    continue;
                }
                self.exec_raw(trimmed, Some(&self.database)).await?;
            }
        }
        self.backfill_rollups_if_empty().await?;
        Ok(())
    }

    /// Populates rollup tables once on upgrade if historical `events` exist
    /// before the materialized views were installed.
    async fn backfill_rollups_if_empty(&self) -> TrackdockResult<()> {
        #[derive(Deserialize)]
        struct FlagRow {
            #[allow(dead_code)]
            one: Value,
        }
        let has_events = self
            .query_json::<FlagRow>("SELECT 1 AS one FROM events LIMIT 1")
            .await?;
        if has_events.is_empty() {
            return Ok(());
        }
        let has_hourly = self
            .query_json::<FlagRow>("SELECT 1 AS one FROM events_hourly_rollup LIMIT 1")
            .await?;
        if has_hourly.is_empty() {
            let _ = self
                .exec_raw(
                    "INSERT INTO events_hourly_rollup \
                     SELECT project_id, intDiv(created_at, 3600000) * 3600000 AS hour_ts, name, \
                            countState(toUInt64(1)), sumState(ifNull(revenue, 0.0)) \
                     FROM events FINAL GROUP BY project_id, hour_ts, name",
                    Some(&self.database),
                )
                .await?;
        }
        let has_overview = self
            .query_json::<FlagRow>("SELECT 1 AS one FROM events_overview_hourly_rollup LIMIT 1")
            .await?;
        if has_overview.is_empty() {
            let _ = self
                .exec_raw(
                    "INSERT INTO events_overview_hourly_rollup \
                     SELECT project_id, intDiv(created_at, 3600000) * 3600000 AS hour_ts, \
                            countState(toUInt64(1)), uniqState(profile_id), \
                            uniqIfState(session_id, toUInt8(session_id != '')), \
                            countIfState(toUInt8(name = 'screen_view')), \
                            sumState(ifNull(revenue, 0.0)) \
                     FROM events FINAL GROUP BY project_id, hour_ts",
                    Some(&self.database),
                )
                .await?;
        }
        let has_dim = self
            .query_json::<FlagRow>("SELECT 1 AS one FROM events_daily_dim_rollup LIMIT 1")
            .await?;
        if has_dim.is_empty() {
            let _ = self
                .exec_raw(
                    "INSERT INTO events_daily_dim_rollup \
                     SELECT project_id, intDiv(created_at, 86400000) * 86400000 AS day_ts, \
                            dim.1 AS dim_key, dim.2 AS dim_val, \
                            countState(toUInt64(1)), sumState(ifNull(revenue, 0.0)) \
                     FROM events FINAL \
                     ARRAY JOIN [ \
                        ('path', path), ('referrer', referrer), ('channel', channel), \
                        ('ai_engine', ai_engine), ('country', country), ('browser', browser), \
                        ('os', os), ('device', device) \
                     ] AS dim \
                     WHERE dim.2 != '' \
                     GROUP BY project_id, day_ts, dim_key, dim_val",
                    Some(&self.database),
                )
                .await?;
        }
        Ok(())
    }

    /// Read-path ClickHouse safety & parallel-FINAL guardrails attached to analytical SELECTs:
    /// - `max_execution_time` & `max_memory_usage` prevent runaway 365d queries from OOMing CH.
    /// - `do_not_merge_across_partitions_select_final=1` parallelizes `FINAL` per monthly partition
    ///   (safe because `event_id` never spans multiple months), cutting multi-month scan time 4-10x.
    pub(crate) fn read_guard_params(&self) -> Vec<(&'static str, String)> {
        let max_exec = std::env::var("TRACKDOCK_CH_MAX_EXECUTION_TIME_SECS")
            .ok()
            .filter(|v| v.parse::<u64>().is_ok())
            .unwrap_or_else(|| "15".to_string());
        let max_mem = std::env::var("TRACKDOCK_CH_MAX_MEMORY_BYTES")
            .ok()
            .filter(|v| v.parse::<u64>().is_ok())
            .unwrap_or_else(|| "2147483648".to_string());
        vec![
            ("max_execution_time", max_exec),
            ("max_memory_usage", max_mem),
            ("do_not_merge_across_partitions_select_final", "1".to_string()),
        ]
    }

    async fn exec_raw(&self, sql: &str, database: Option<&str>) -> TrackdockResult<String> {
        self.exec_raw_params(sql, database, &ChParams::new(), &[]).await
    }

    async fn exec_raw_params(
        &self,
        sql: &str,
        database: Option<&str>,
        params: &ChParams,
        extra_settings: &[(&'static str, String)],
    ) -> TrackdockResult<String> {
        let mut req = self.http.post(&self.endpoint).body(sql.to_string());
        if let Some(db) = database {
            req = req.query(&[("database", db)]);
        }
        if !extra_settings.is_empty() {
            req = req.query(extra_settings);
        }
        if !params.as_query_pairs().is_empty() {
            req = req.query(params.as_query_pairs());
        }
        if let Some(ref u) = self.username {
            req = req.basic_auth(u, self.password.as_deref());
        }
        let resp = req
            .send()
            .await
            .map_err(|e| TrackdockError::Storage(format!("clickhouse request failed: {e}")))?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| TrackdockError::Storage(format!("clickhouse response read failed: {e}")))?;
        if !status.is_success() {
            return Err(TrackdockError::Storage(format!(
                "clickhouse HTTP {status}: {}",
                text.trim()
            )));
        }
        Ok(text)
    }

    async fn insert_json_each_row(&self, table: &str, rows: &[Value]) -> TrackdockResult<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut ndjson = String::with_capacity(rows.len() * 256);
        for row in rows {
            let line = serde_json::to_string(row)
                .map_err(|e| TrackdockError::Internal(format!("serialize ch row: {e}")))?;
            ndjson.push_str(&line);
            ndjson.push('\n');
        }
        let query = format!("INSERT INTO {table} FORMAT JSONEachRow");
        let mut req = self
            .http
            .post(&self.endpoint)
            .query(&[("database", self.database.as_str()), ("query", query.as_str())])
            .body(ndjson);
        if let Some(ref u) = self.username {
            req = req.basic_auth(u, self.password.as_deref());
        }
        let resp = req
            .send()
            .await
            .map_err(|e| TrackdockError::Storage(format!("clickhouse insert failed: {e}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(TrackdockError::Storage(format!(
                "clickhouse insert HTTP {status}: {}",
                text.trim()
            )));
        }
        Ok(())
    }

    async fn query_json<T: for<'de> Deserialize<'de>>(&self, sql: &str) -> TrackdockResult<Vec<T>> {
        self.query_json_params(sql, &ChParams::new()).await
    }

    async fn query_json_params<T: for<'de> Deserialize<'de>>(
        &self,
        sql: &str,
        params: &ChParams,
    ) -> TrackdockResult<Vec<T>> {
        let wrapped = format!("{sql} FORMAT JSON");
        let guards = self.read_guard_params();
        let text = self
            .exec_raw_params(&wrapped, Some(&self.database), params, &guards)
            .await?;
        let parsed: ChJsonResponse<T> = serde_json::from_str(&text)
            .map_err(|e| TrackdockError::Storage(format!("parse clickhouse json: {e}")))?;
        Ok(parsed.data)
    }

    async fn query_metrics_window(
        &self,
        project_id: Uuid,
        range: &DateRange,
        filters: &[FilterRule],
    ) -> TrackdockResult<MetricsResult> {
        let mut params = ChParams::for_project(project_id);
        let filter_sql = compile_filters_param_mode(filters, &mut params, self.native_json)?;
        let pid = escape_ch_str(&project_id.to_string());
        let events_src = self.events_from();
        let span_ms = range.end_ms.saturating_sub(range.start_ms);
        let use_approx = span_ms > APPROX_UNIQ_SPAN_THRESHOLD_MS;
        let (first_full_hour, last_full_hour) = full_hour_bounds(range.start_ms, range.end_ms);
        // Incremental views see retries before ReplacingMergeTree deduplication.
        let use_overview_mv = !self.select_final && filters.is_empty()
            && use_approx
            && first_full_hour == range.start_ms
            && last_full_hour == range.end_ms
            && first_full_hour < last_full_hour;

        #[derive(Deserialize)]
        struct EvMetricRow {
            total_events: Value,
            unique_visitors: Value,
            total_sessions: Value,
            pageviews: Value,
            revenue_by_currency: Vec<(String, f64)>,
        }

        // The overview rollup has no currency dimension. Never add its mixed revenue states.
        let revenue_sql=format!(
            "(SELECT groupArray((unit,amount)) FROM (SELECT ifNull(nullIf(currency,''),'XXX') AS unit, sum(revenue) AS amount \
             FROM {events_src} WHERE project_id=toUUID({pid}) AND created_at >= {} AND created_at < {} \
             AND revenue IS NOT NULL{filter_sql} GROUP BY unit)) AS revenue_by_currency",
             range.start_ms,range.end_ms);
        let ev_sql = if use_overview_mv {
            // Long-range (>30d) unfiltered Overview reads pre-aggregated HLL/count states (~10-30ms).
            format!(
                "SELECT \
                    countMerge(events_state) AS total_events, \
                    uniqMerge(uv_state) AS unique_visitors, \
                    uniqIfMerge(sessions_state) AS total_sessions, \
                    countIfMerge(pv_state) AS pageviews, \
                    {revenue_sql} \
                 FROM events_overview_hourly_rollup \
                 WHERE project_id = toUUID({pid}) AND hour_ts >= {} AND hour_ts < {}",
                range.start_ms, range.end_ms
            )
        } else {
            let im_join = format!(
                "LEFT JOIN (SELECT device_id, argMax(profile_id, updated_at) AS mapped_profile \
                 FROM identity_map FINAL WHERE project_id = toUUID({pid}) GROUP BY device_id) AS im \
                 ON events.device_id = im.device_id"
            );
            let resolved_prof = "if(events.profile_id = events.device_id AND im.mapped_profile != '', im.mapped_profile, events.profile_id)";
            let uniq_fn = if use_approx { "uniq" } else { "uniqExact" };
            let uniq_if_fn = if use_approx { "uniqIf" } else { "uniqExactIf" };
            format!(
                "SELECT \
                    count() AS total_events, \
                    {uniq_fn}({resolved_prof}) AS unique_visitors, \
                    {uniq_if_fn}(events.session_id, events.session_id != '') AS total_sessions, \
                    countIf(events.name = 'screen_view') AS pageviews, \
                    {revenue_sql} \
                 FROM {events_src} {im_join} \
                 WHERE events.project_id = toUUID({pid}) AND events.created_at >= {} AND events.created_at < {}{filter_sql}",
                range.start_ms, range.end_ms
            )
        };

        #[derive(Deserialize)]
        struct SessMetricRow {
            sess_cnt: Value,
            avg_dur: Value,
            bounced: Value,
        }
        // OpenPanel-aligned session metrics: exclude 0ms bounces from avg duration, and classify
        // pageview sessions as bounced when pageview_count <= 1 (falling back to event_count <= 1
        // only for custom-event-only sessions with 0 pageviews).
        const BOUNCE_COND: &str =
            "((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))";
        let sess_sql = if filters.is_empty() {
            format!(
                "SELECT \
                    count() AS sess_cnt, \
                    ifNull(if(isNaN(avgIf(duration_ms, duration_ms >= 1000)), 0.0, avgIf(duration_ms, duration_ms >= 1000)), 0.0) AS avg_dur, \
                    countIf({BOUNCE_COND}) AS bounced \
                 FROM sessions FINAL \
                 WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {}",
                range.start_ms, range.end_ms
            )
        } else {
            format!(
                "SELECT \
                    count() AS sess_cnt, \
                    ifNull(if(isNaN(avgIf(duration_ms, duration_ms >= 1000)), 0.0, avgIf(duration_ms, duration_ms >= 1000)), 0.0) AS avg_dur, \
                    countIf({BOUNCE_COND}) AS bounced \
                 FROM sessions FINAL \
                 WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {} \
                   AND session_id IN ( \
                     SELECT DISTINCT session_id FROM {events_src} \
                     WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {} \
                       AND session_id != ''{filter_sql} \
                 )",
                range.start_ms, range.end_ms, range.start_ms, range.end_ms
            )
        };

        let (ev_rows, s_rows) = tokio::try_join!(
            self.query_json_params::<EvMetricRow>(&ev_sql, &params),
            self.query_json_params::<SessMetricRow>(&sess_sql, &params),
        )?;
        let ev_row = ev_rows.into_iter().next();
        let srow = s_rows.into_iter().next();

        let (total_events, unique_visitors, total_sessions, pageviews, revenue_by_currency) =
            match ev_row {
                Some(r) => (
                    val_u64(&r.total_events),
                    val_u64(&r.unique_visitors),
                    val_u64(&r.total_sessions),
                    val_u64(&r.pageviews),
                    r.revenue_by_currency
                        .into_iter()
                        .collect::<std::collections::BTreeMap<_, _>>(),
                ),
                None => (0, 0, 0, 0, Default::default()),
            };
        let (sess_cnt, avg_dur, bounced) = match srow {
            Some(r) => (
                val_u64(&r.sess_cnt),
                val_f64(&r.avg_dur),
                val_u64(&r.bounced),
            ),
            None => (0, 0.0, 0),
        };
        let bounce_rate = if sess_cnt > 0 {
            (bounced as f64 / sess_cnt as f64) * 100.0
        } else {
            0.0
        };

        Ok(MetricsResult {
            total_events,
            unique_visitors,
            total_sessions,
            pageviews,
            bounce_rate,
            avg_session_duration_ms: avg_dur,
            total_revenue: if revenue_by_currency.len() == 1 {
                revenue_by_currency.values().sum()
            } else {
                0.0
            },
            revenue_by_currency,
            previous: None,
        })
    }

    async fn fetch_existing_profile(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<Option<ExistingChProfile>> {
        let mut params = ChParams::new();
        let pid = escape_ch_str(&project_id.to_string());
        let prof = params.bind_str(profile_id);
        let sql = format!(
            "SELECT email, first_name, last_name, avatar, properties, first_seen, last_seen \
             FROM profiles FINAL WHERE project_id = toUUID({pid}) AND profile_id = {prof} LIMIT 1"
        );
        let row = self
            .query_json_params::<ExistingChProfileRow>(&sql, &params)
            .await?
            .into_iter()
            .next();
        Ok(row.map(|r| ExistingChProfile {
            email: r.email,
            first_name: r.first_name,
            last_name: r.last_name,
            avatar: r.avatar,
            properties: r.properties,
            first_seen: val_i64(&r.first_seen),
            last_seen: val_i64(&r.last_seen),
        }))
    }
}

#[derive(Deserialize)]
struct ExistingChProfileRow {
    email: Option<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    avatar: Option<String>,
    properties: String,
    first_seen: Value,
    last_seen: Value,
}

struct ExistingChProfile {
    email: Option<String>,
    first_name: Option<String>,
    last_name: Option<String>,
    avatar: Option<String>,
    properties: String,
    first_seen: i64,
    last_seen: i64,
}

#[async_trait]
impl EventStore for ClickHouseStore {
    async fn has_events(&self) -> TrackdockResult<bool> {
        Ok(!self
            .query_json::<Value>("SELECT 1 FROM events LIMIT 1")
            .await?
            .is_empty())
    }

    async fn has_project_events(&self, project_id: Uuid) -> TrackdockResult<bool> {
        let mut params = ChParams::new();
        let pid = params.bind_str(project_id.to_string());
        let sql = format!("SELECT 1 FROM events WHERE project_id = toUUID({pid}) LIMIT 1");
        Ok(!self.query_json_params::<Value>(&sql, &params).await?.is_empty())
    }

    async fn insert_events(
        &self,
        batch: &[EnrichedEvent],
        _idempotent: bool,
    ) -> TrackdockResult<()> {
        let rows: Vec<Value> = batch
            .iter()
            .map(|e| {
                json!({
                    "project_id": e.project_id.to_string(),
                    "event_id": e.event_id.to_string(),
                    "name": e.name,
                    "source": e.source.as_str(),
                    "profile_id": e.profile_id,
                    "device_id": e.device_id,
                    "session_id": e.session_id,
                    "created_at": e.created_at_ms,
                    "path": e.path,
                    "origin": e.origin,
                    "referrer": e.referrer,
                    "channel": e.channel,
                    "ai_engine": e.ai_engine,
                    "utm_source": e.utm_source,
                    "utm_medium": e.utm_medium,
                    "utm_campaign": e.utm_campaign,
                    "country": e.country,
                    "region": e.region,
                    "city": e.city,
                    "asn": e.asn,
                    "network_provider": e.network_provider,
                    "device": e.device,
                    "browser": e.browser,
                    "os": e.os,
                    "revenue": e.revenue,
                    "currency": e.currency,
                    "properties": serde_json::to_string(&e.properties).unwrap_or_else(|_| "{}".into()),
                })
            })
            .collect();
        self.insert_json_each_row("events", &rows).await
    }

    async fn upsert_sessions(&self, batch: &[SessionDelta]) -> TrackdockResult<()> {
        let rows: Vec<Value> = batch
            .iter()
            .map(|s| {
                json!({
                    "project_id": s.project_id.to_string(),
                    "session_id": s.session_id,
                    "profile_id": s.profile_id,
                    "device_id": s.device_id,
                    "started_at": s.started_at_ms,
                    "ended_at": s.ended_at_ms,
                    "duration_ms": s.duration_ms,
                    "event_count": s.event_count,
                    "pageview_count": s.pageview_count,
                    "entry_path": s.entry_path,
                    "exit_path": s.exit_path,
                    "referrer": s.referrer,
                    "channel": s.channel,
                    "ai_engine": s.ai_engine,
                    "utm_source": s.utm_source,
                    "utm_medium": s.utm_medium,
                    "utm_campaign": s.utm_campaign,
                    "country": s.country,
                    "device": s.device,
                    "browser": s.browser,
                    "os": s.os,
                    "updated_at": s.updated_at_ms,
                })
            })
            .collect();
        self.insert_json_each_row("sessions", &rows).await
    }

    async fn apply_profile_mutations(&self, batch: &[ProfileMutation]) -> TrackdockResult<()> {
        let mut profiles = Vec::new();
        let mut counters = Vec::new();
        let mut aliases = Vec::new();

        for m in batch {
            match m {
                ProfileMutation::Identify {
                    project_id,
                    profile_id,
                    device_id,
                    email,
                    first_name,
                    last_name,
                    avatar,
                    properties,
                    seen_at_ms,
                } => {
                    // Preserve existing profile metadata and merge properties before inserting
                    // into ReplacingMergeTree so partial identify payloads never wipe prior fields.
                    let existing = self.fetch_existing_profile(*project_id, profile_id).await.ok().flatten();
                    let merged_email = email.clone().or_else(|| existing.as_ref().and_then(|e| e.email.clone()));
                    let merged_first = first_name.clone().or_else(|| existing.as_ref().and_then(|e| e.first_name.clone()));
                    let merged_last = last_name.clone().or_else(|| existing.as_ref().and_then(|e| e.last_name.clone()));
                    let merged_avatar = avatar.clone().or_else(|| existing.as_ref().and_then(|e| e.avatar.clone()));
                    let mut merged_props = existing
                        .as_ref()
                        .and_then(|e| serde_json::from_str::<Value>(&e.properties).ok())
                        .and_then(|v| v.as_object().cloned())
                        .unwrap_or_default();
                    if let Some(new_map) = properties.as_object() {
                        for (k, v) in new_map {
                            merged_props.insert(k.clone(), v.clone());
                        }
                    }
                    let first_seen = existing
                        .as_ref()
                        .map(|e| e.first_seen.min(*seen_at_ms))
                        .unwrap_or(*seen_at_ms);
                    let last_seen = existing
                        .as_ref()
                        .map(|e| e.last_seen.max(*seen_at_ms))
                        .unwrap_or(*seen_at_ms);

                    profiles.push(json!({
                        "project_id": project_id.to_string(),
                        "profile_id": profile_id,
                        "email": merged_email,
                        "first_name": merged_first,
                        "last_name": merged_last,
                        "avatar": merged_avatar,
                        "properties": serde_json::to_string(&Value::Object(merged_props)).unwrap_or_else(|_| "{}".into()),
                        "first_seen": first_seen,
                        "last_seen": last_seen,
                        "updated_at": seen_at_ms,
                    }));
                    if let Some(dev_id) = device_id.as_deref().filter(|s| !s.is_empty()) {
                        aliases.push(json!({
                            "project_id": project_id.to_string(),
                            "device_id": dev_id,
                            "profile_id": profile_id,
                            "created_at": seen_at_ms,
                            "updated_at": seen_at_ms,
                        }));
                    }
                }
                ProfileMutation::Increment {
                    operation_id,
                    project_id,
                    profile_id,
                    metric_key,
                    delta,
                    updated_at_ms,
                } => {
                    counters.push(json!({
                        "operation_id": operation_id.to_string(),
                        "project_id": project_id.to_string(),
                        "profile_id": profile_id,
                        "metric_key": metric_key,
                        "value": delta,
                        "updated_at": updated_at_ms,
                    }));
                }
                ProfileMutation::Alias {
                    project_id,
                    device_id,
                    profile_id,
                    updated_at_ms,
                } => {
                    aliases.push(json!({
                        "project_id": project_id.to_string(),
                        "device_id": device_id,
                        "profile_id": profile_id,
                        "created_at": updated_at_ms,
                        "updated_at": updated_at_ms,
                    }));
                }
            }
        }

        self.insert_json_each_row("profiles", &profiles).await?;
        self.insert_json_each_row("counter_operations", &counters)
            .await?;
        self.insert_json_each_row("identity_map", &aliases).await?;
        Ok(())
    }

    async fn insert_crawler_hits(&self, batch: &[AiCrawlerHit]) -> TrackdockResult<()> {
        let rows: Vec<Value> = batch
            .iter()
            .map(|h| {
                json!({
                    "hit_id": h.hit_id.to_string(),
                    "project_id": h.project_id.to_string(),
                    "bot_name": h.bot_name,
                    "bot_category": h.bot_category,
                    "verification": h.verification,
                    "network": h.network,
                    "method": h.method,
                    "path": h.path,
                    "status_code": h.status_code,
                    "latency_ms": h.latency_ms,
                    "response_bytes": h.response_bytes,
                    "user_agent": h.user_agent,
                    "created_at": h.created_at_ms,
                })
            })
            .collect();
        self.insert_json_each_row("ai_crawler_hits", &rows).await
    }

    async fn insert_replay_segment(&self, seg: &ReplaySegment) -> TrackdockResult<()> {
        let row = json!({
            "segment_id": seg.segment_id.to_string(),
            "project_id": seg.project_id.to_string(),
            "session_id": seg.session_id,
            "profile_id": seg.profile_id,
            "seq": seg.seq,
            "started_at": seg.started_at_ms,
            "ended_at": seg.ended_at_ms,
            "event_count": seg.event_count,
            "payload_json": serde_json::to_string(&seg.payload).unwrap_or_else(|_| "[]".into()),
            "created_at": seg.created_at_ms,
        });
        self.insert_json_each_row("replay_segments", &[row]).await
    }

    async fn query_metrics(&self, q: &MetricsQuery) -> TrackdockResult<MetricsResult> {
        q.range.validate()?;
        if q.compare_previous {
            let span = q.range.end_ms - q.range.start_ms;
            let prev_range = DateRange {
                start_ms: q.range.start_ms - span,
                end_ms: q.range.start_ms,
                timezone: q.range.timezone.clone(),
            };
            let (mut current, prev) = tokio::try_join!(
                self.query_metrics_window(q.project_id, &q.range, &q.filters),
                self.query_metrics_window(q.project_id, &prev_range, &q.filters),
            )?;
            current.previous = Some(Box::new(prev));
            Ok(current)
        } else {
            self.query_metrics_window(q.project_id, &q.range, &q.filters)
                .await
        }
    }

    async fn query_live_stats(
        &self,
        project_id: Uuid,
        now_ms: i64,
    ) -> TrackdockResult<LiveStatsResult> {
        let pid = escape_ch_str(&project_id.to_string());
        let online_since = now_ms - 5 * 60_000;
        let chart_since = now_ms - 30 * 60_000;

        #[derive(Deserialize)]
        struct LiveRow {
            online_visitors: Value,
            ai_online: Value,
            active_sessions: Value,
        }
        let im_join = format!(
            "LEFT JOIN (SELECT device_id, argMax(profile_id, updated_at) AS mapped_profile \
             FROM identity_map FINAL WHERE project_id = toUUID({pid}) GROUP BY device_id) AS im \
             ON events.device_id = im.device_id"
        );
        let resolved_prof = "if(events.profile_id = events.device_id AND im.mapped_profile != '', im.mapped_profile, events.profile_id)";
        let bot_prop =
            compiler::field_text_expr_mode(&FieldRef::Prop("__bot".into()), self.native_json)?;
        let online_sql = format!(
            "SELECT \
                uniqExact({resolved_prof}) AS online_visitors, \
                uniqExactIf({resolved_prof}, events.ai_engine != '') AS ai_online, \
                uniqExactIf(events.session_id, events.session_id != '') AS active_sessions \
             FROM events FINAL {im_join} \
             WHERE events.project_id = toUUID({pid}) AND events.created_at >= {online_since} AND events.created_at <= {now_ms} \
               AND {bot_prop} != '1'"
        );
        let online = self.query_json::<LiveRow>(&online_sql).await?.into_iter().next();

        #[derive(Deserialize)]
        struct BucketRow {
            minute_idx: Value,
            cnt: Value,
        }
        let bucket_sql = format!(
            "SELECT intDiv(created_at - {chart_since}, 60000) AS minute_idx, count() AS cnt \
             FROM events FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {chart_since} AND created_at < {now_ms} \
               AND {bot_prop} != '1' \
             GROUP BY minute_idx"
        );
        let mut per_minute = vec![0u64; 30];
        for r in self.query_json::<BucketRow>(&bucket_sql).await? {
            let idx = val_i64(&r.minute_idx);
            if (0..30).contains(&idx) {
                per_minute[idx as usize] = val_u64(&r.cnt);
            }
        }

        let (online_visitors, ai_online_visitors, active_sessions) = match online {
            Some(r) => (
                val_u64(&r.online_visitors),
                val_u64(&r.ai_online),
                val_u64(&r.active_sessions),
            ),
            None => (0, 0, 0),
        };
        Ok(LiveStatsResult {
            online_visitors,
            ai_online_visitors,
            active_sessions,
            per_minute,
        })
    }

    async fn query_trends(&self, q: &TrendQuery) -> TrackdockResult<TrendResult> {
        q.range.validate()?;
        if q.series.len() > 1 {
            let mut set = tokio::task::JoinSet::new();
            for (idx, series) in q.series.iter().cloned().enumerate() {
                let store = self.clone();
                let single_q = TrendQuery {
                    series: vec![series],
                    ..q.clone()
                };
                set.spawn(async move {
                    store
                        .query_trends(&single_q)
                        .await
                        .map(|r| (idx, r.series))
                });
            }
            let mut ordered = Vec::with_capacity(q.series.len());
            while let Some(joined) = set.join_next().await {
                let item = joined
                    .map_err(|e| TrackdockError::Internal(format!("ch trend task join: {e}")))??;
                ordered.push(item);
            }
            ordered.sort_by_key(|(idx, _)| *idx);
            return Ok(TrendResult {
                series: ordered.into_iter().flat_map(|(_, v)| v).collect(),
            });
        }
        for series in &q.series {
            trackdock_core::validate_revenue_aggregation(
                self,
                q.project_id,
                &q.range,
                series.agg,
                series.agg_field.as_ref(),
                q.breakdown.as_ref(),
                series.event_name.as_deref(),
                &series.filters,
            )
            .await?;
        }
        let pid = escape_ch_str(&q.project_id.to_string());
        let events_src = self.events_from();
        let use_approx = q.range.end_ms.saturating_sub(q.range.start_ms) > APPROX_UNIQ_SPAN_THRESHOLD_MS;
        let effective_bucket = q.range.effective_bucket(q.bucket);
        let bucket_ms = effective_bucket.duration_ms();
        let buckets = trackdock_core::TimeBuckets::new(&q.range, effective_bucket, q.range.end_ms)?;
        let hour = buckets.local_expr("hour_ts");
        let event = buckets.local_expr("events.created_at");
        let breakdown_expr = match &q.breakdown {
            Some(field) => Some(field_text_expr_mode(field, self.native_json)?),
            None => None,
        };

        #[derive(Deserialize)]
        struct TrendRow {
            bucket_ms: Value,
            bval: String,
            val: Value,
        }

        let (first_full_hour, last_full_hour) = full_hour_bounds(q.range.start_ms, q.range.end_ms);
        let im_join = format!(
            "LEFT JOIN (SELECT device_id, argMax(profile_id, updated_at) AS mapped_profile \
             FROM identity_map FINAL WHERE project_id = toUUID({pid}) GROUP BY device_id) AS im \
             ON events.device_id = im.device_id"
        );
        let resolved_prof = "if(events.profile_id = events.device_id AND im.mapped_profile != '', im.mapped_profile, events.profile_id)";

        let mut series_results = Vec::new();
        for s in &q.series {
            let rollup_merge = if !self.select_final && breakdown_expr.is_none()
                && s.filters.is_empty()
                && buckets.supports_hourly_rollup()
            {
                match (s.agg, &s.agg_field) {
                    (MetricAgg::Count, _) => Some("toFloat64(countMerge(count_state))"),
                    (MetricAgg::Sum, None)
                    | (MetricAgg::Sum, Some(FieldRef::Column(StandardColumn::Revenue))) => {
                        Some("sumMerge(revenue_state)")
                    }
                    _ => None,
                }
            } else {
                None
            };

            let mut grouped: HashMap<String, HashMap<i64, f64>> = HashMap::new();
            if let Some(merge_expr) = rollup_merge.filter(|_| first_full_hour < last_full_hour) {
                let mut map: HashMap<i64, f64> = HashMap::new();
                let mut r_params = ChParams::new();
                let r_name = match s.event_name.as_deref() {
                    Some(n) if !n.is_empty() && n != "$all" => {
                        format!(" AND name = {}", r_params.bind_str(n))
                    }
                    _ => String::new(),
                };
                // 1. Complete hours served directly from AggregatingMergeTree `events_hourly_rollup`.
                let r_sql = format!(
                    "SELECT (intDiv({hour}, {bucket_ms}) * {bucket_ms}) AS bucket_ms, '' AS bval, {merge_expr} AS val \
                     FROM events_hourly_rollup \
                     WHERE project_id = toUUID({pid}) AND hour_ts >= {first_full_hour} AND hour_ts < {last_full_hour}{r_name} \
                     GROUP BY bucket_ms ORDER BY bucket_ms ASC"
                );
                for r in self.query_json_params::<TrendRow>(&r_sql, &r_params).await? {
                    *map.entry(val_i64(&r.bucket_ms)).or_insert(0.0) += val_f64(&r.val);
                }

                // 2. Partial head/tail edges (< 1h each) merged from raw `events` without identity join.
                let agg_expr = agg_sql_expr_with_profile_ex(
                    s.agg,
                    s.agg_field.as_ref(),
                    "events.profile_id",
                    use_approx,
                    self.native_json,
                )?;
                for (edge_start, edge_end) in [
                    (q.range.start_ms, first_full_hour),
                    (last_full_hour, q.range.end_ms),
                ] {
                    if edge_start >= edge_end {
                        continue;
                    }
                    let mut e_params = ChParams::new();
                    let e_name = match s.event_name.as_deref() {
                        Some(n) if !n.is_empty() && n != "$all" => {
                            format!(" AND events.name = {}", e_params.bind_str(n))
                        }
                        _ => String::new(),
                    };
                    let e_sql = format!(
                        "SELECT (intDiv({event}, {bucket_ms}) * {bucket_ms}) AS bucket_ms, '' AS bval, {agg_expr} AS val \
                         FROM {events_src} \
                         WHERE events.project_id = toUUID({pid}) AND events.created_at >= {edge_start} AND events.created_at < {edge_end}{e_name} \
                         GROUP BY bucket_ms"
                    );
                    for r in self.query_json_params::<TrendRow>(&e_sql, &e_params).await? {
                        *map.entry(val_i64(&r.bucket_ms)).or_insert(0.0) += val_f64(&r.val);
                    }
                }
                grouped.insert(String::new(), map);
            } else {
                let mut params = ChParams::for_project(q.project_id);
                let use_join = needs_identity_join(s.agg, &s.filters, q.breakdown.as_ref());
                let (join_sql, prof_expr) = if use_join {
                    (im_join.as_str(), resolved_prof)
                } else {
                    ("", "events.profile_id")
                };
                let agg_expr = agg_sql_expr_with_profile_ex(
                    s.agg,
                    s.agg_field.as_ref(),
                    prof_expr,
                    use_approx,
                    self.native_json,
                )?;
                let filter_sql = compile_filters_param_mode(&s.filters, &mut params, self.native_json)?;
                let name_clause = match s.event_name.as_deref() {
                    Some(n) if !n.is_empty() && n != "$all" => {
                        format!(" AND events.name = {}", params.bind_str(n))
                    }
                    _ => String::new(),
                };
                let b_select = match &breakdown_expr {
                    Some(expr) => format!("if({expr} = '', '(none)', {expr}) AS bval"),
                    None => "'' AS bval".to_string(),
                };
                let sql = format!(
                    "SELECT (intDiv({event}, {bucket_ms}) * {bucket_ms}) AS bucket_ms, {b_select}, {agg_expr} AS val \
                     FROM {events_src} {join_sql} \
                     WHERE events.project_id = toUUID({pid}) AND events.created_at >= {} AND events.created_at < {}{name_clause}{filter_sql} \
                     GROUP BY bucket_ms, bval ORDER BY bucket_ms ASC",
                    q.range.start_ms, q.range.end_ms
                );
                let rows = self.query_json_params::<TrendRow>(&sql, &params).await?;
                for r in rows {
                    grouped
                        .entry(r.bval)
                        .or_default()
                        .insert(val_i64(&r.bucket_ms), val_f64(&r.val));
                }
            }
            if breakdown_expr.is_none() {
                let map = grouped.remove("").unwrap_or_default();
                series_results.push(TrendSeriesResult {
                    id: s.id.clone(),
                    breakdown_value: None,
                    points: buckets.points(&q.range, &map)?,
                });
            } else {
                let mut dims: Vec<(String, f64, HashMap<i64, f64>)> = grouped
                    .into_iter()
                    .map(|(k, m)| {
                        let total: f64 = m.values().sum();
                        (k, total, m)
                    })
                    .collect();
                dims.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
                for (bval, _, map) in dims.into_iter().take(q.breakdown_limit.clamp(1, 50) as usize) {
                    series_results.push(TrendSeriesResult {
                        id: s.id.clone(),
                        breakdown_value: Some(bval),
                        points: buckets.points(&q.range, &map)?,
                    });
                }
            }
        }
        Ok(TrendResult {
            series: series_results,
        })
    }

    async fn query_funnel(&self, q: &FunnelQuery) -> TrackdockResult<FunnelResult> {
        q.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let im_join = format!(
            "LEFT JOIN (SELECT device_id, argMax(profile_id, updated_at) AS mapped_profile \
             FROM identity_map FINAL WHERE project_id = toUUID({pid}) GROUP BY device_id) AS im \
             ON events.device_id = im.device_id"
        );
        let resolved_prof = "if(events.profile_id = events.device_id AND im.mapped_profile != '', im.mapped_profile, events.profile_id)";
        let step_count = q.steps.len();

        let reached: Vec<u64> = if matches!(q.order, FunnelOrder::Loose) {
            // Push loose multi-step funnel evaluation into ClickHouse's native `windowFunnel`
            // so long-range funnels return 1 summary row instead of streaming all raw events.
            let mut params = ChParams::for_project(q.project_id);
            let mut conds = Vec::with_capacity(step_count);
            for step in &q.steps {
                let mut c = format!("events.name = {}", params.bind_str(&step.event_name));
                for f in &step.filters {
                    c.push_str(" AND ");
                    c.push_str(&compile_single_filter_param_mode(f, &mut params, self.native_json)?);
                }
                conds.push(format!("({c})"));
            }
            let names = q
                .steps
                .iter()
                .map(|s| params.bind_str(&s.event_name))
                .collect::<Vec<_>>()
                .join(", ");
            let select_counts = (1..=step_count)
                .map(|k| format!("countIf(level >= {k}) AS s{k}"))
                .collect::<Vec<_>>()
                .join(", ");
            let events_src = self.events_from();
            // ClickHouse `windowFunnel` accepts UInt64/DateTime (not DateTime64); using millisecond
            // UInt64 timestamps with `window_ms` preserves exact ms-precision funnel windows.
            let window_ms = (q.window_seconds as u64).saturating_mul(1000);
            let sql = format!(
                "SELECT {select_counts} FROM ( \
                    SELECT {resolved_prof} AS uid, \
                           windowFunnel({window_ms})(toUInt64(greatest(events.created_at, 0)), {}) AS level \
                    FROM {events_src} {im_join} \
                    WHERE events.project_id = toUUID({pid}) \
                      AND events.created_at >= {} AND events.created_at < {} \
                      AND events.name IN ({names}) \
                    GROUP BY uid \
                 )",
                conds.join(", "),
                q.range.start_ms,
                q.range.end_ms
            );
            let rows = self
                .query_json_params::<HashMap<String, Value>>(&sql, &params)
                .await?;
            let row = rows.into_iter().next().unwrap_or_default();
            (1..=step_count)
                .map(|k| row.get(&format!("s{k}")).map(val_u64).unwrap_or(0))
                .collect()
        } else {
            let mut params = ChParams::for_project(q.project_id);
            let mut bitmask_parts = Vec::with_capacity(step_count);
            for (idx, step) in q.steps.iter().enumerate() {
                let bit: i64 = 1_i64 << idx;
                let mut c = format!("events.name = {}", params.bind_str(&step.event_name));
                for f in &step.filters {
                    c.push_str(" AND ");
                    c.push_str(&compile_single_filter_param_mode(f, &mut params, self.native_json)?);
                }
                bitmask_parts.push(format!("if({c}, {bit}, 0)"));
            }
            let events_src = self.events_from();
            let sql = format!(
                "SELECT {resolved_prof} AS uid, events.created_at AS created_at, ({}) AS step_mask \
                 FROM {events_src} {im_join} \
                 WHERE events.project_id = toUUID({pid}) AND events.created_at >= {} AND events.created_at < {} \
                 ORDER BY uid ASC, events.created_at ASC, events.event_id ASC",
                bitmask_parts.join(" + "),
                q.range.start_ms,
                q.range.end_ms
            );

            #[derive(Deserialize)]
            struct FunnelEventRow {
                uid: String,
                created_at: Value,
                step_mask: Value,
            }
            let rows = self.query_json_params::<FunnelEventRow>(&sql, &params).await?;
            let window_ms = (q.window_seconds as i64).saturating_mul(1000);
            let mut reached = vec![0u64; step_count];
            let mut current_uid: Option<String> = None;
            let mut user_events: Vec<(i64, i64)> = Vec::new();

            for r in rows {
                let ts = val_i64(&r.created_at);
                let mask = val_i64(&r.step_mask);
                if current_uid.as_deref() != Some(r.uid.as_str()) {
                    if !user_events.is_empty() {
                        let lvl = evaluate_user_funnel(&user_events, step_count, window_ms, q.order);
                        for slot in reached.iter_mut().take(lvl) {
                            *slot += 1;
                        }
                        user_events.clear();
                    }
                    current_uid = Some(r.uid);
                }
                user_events.push((ts, mask));
            }
            if !user_events.is_empty() {
                let lvl = evaluate_user_funnel(&user_events, step_count, window_ms, q.order);
                for slot in reached.iter_mut().take(lvl) {
                    *slot += 1;
                }
            }
            reached
        };
        let first = reached.first().copied().unwrap_or(0);
        let steps = q
            .steps
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let users = reached[i];
                FunnelStepResult {
                    label: s.label.clone(),
                    users,
                    conversion_rate: if first > 0 {
                        (users as f64 / first as f64) * 100.0
                    } else {
                        0.0
                    },
                }
            })
            .collect();
        Ok(FunnelResult { steps })
    }

    async fn query_retention(&self, q: &RetentionQuery) -> TrackdockResult<RetentionResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let period_ms = q.period.duration_ms();
        let periods = q.periods.clamp(1, 30) as usize;
        let scan_end = q.range.end_ms.saturating_add(periods as i64 * period_ms);
        let buckets = trackdock_core::TimeBuckets::new(&q.range, q.period, scan_end)?;
        let event = buckets.local_expr("events.created_at");
        let as_of_ms = buckets.local_ms(trackdock_core::retention_observation_cutoff_ms(
            q.range.end_ms, scan_end, Utc::now().timestamp_millis(),
        ));

        let mut params = ChParams::for_project(q.project_id);
        let start_name = if !q.start_event.event_name.is_empty() && q.start_event.event_name != "$all" {
            format!(" AND events.name = {}", params.bind_str(&q.start_event.event_name))
        } else {
            String::new()
        };
        let start_filters = compile_filters_param_mode(&q.start_event.filters, &mut params, self.native_json)?;

        let (ret_name, ret_filters) = match &q.return_event {
            Some(step) => {
                let nm = if !step.event_name.is_empty() && step.event_name != "$all" {
                    format!(" AND events.name = {}", params.bind_str(&step.event_name))
                } else {
                    String::new()
                };
                (nm, compile_filters_param_mode(&step.filters, &mut params, self.native_json)?)
            }
            None => (String::new(), String::new()),
        };

        let im_join = format!(
            "LEFT JOIN (SELECT device_id, argMax(profile_id, updated_at) AS mapped_profile \
             FROM identity_map FINAL WHERE project_id = toUUID({pid}) GROUP BY device_id) AS im \
             ON events.device_id = im.device_id"
        );
        let resolved_prof = "if(events.profile_id = events.device_id AND im.mapped_profile != '', im.mapped_profile, events.profile_id)";
        let events_src = self.events_from();
        let first = buckets.local_expr("min(events.created_at)");

        // Compute cohort assignment and retention counts entirely inside ClickHouse so long-range
        // retention queries transfer only O(cohorts * periods) summary rows instead of raw user events.
        let sql = format!(
            "WITH cohorts AS ( \
                SELECT {resolved_prof} AS uid, \
                       intDiv({first}, {period_ms}) * {period_ms} AS cohort_ms \
                FROM {events_src} {im_join} \
                WHERE events.project_id = toUUID({pid}) \
                  AND events.created_at >= {} AND events.created_at < {}{start_name}{start_filters} \
                GROUP BY uid \
             ), active AS ( \
                SELECT DISTINCT {resolved_prof} AS uid, \
                       intDiv({event}, {period_ms}) * {period_ms} AS bucket_ms \
                FROM {events_src} {im_join} \
                WHERE events.project_id = toUUID({pid}) \
                  AND events.created_at >= {} AND events.created_at < {scan_end}{ret_name}{ret_filters} \
             ) \
             SELECT cohort_ms, offset, uniqExact(uid) AS users FROM ( \
                SELECT cohort_ms, toInt64(0) AS offset, uid FROM cohorts \
                UNION ALL \
                SELECT c.cohort_ms AS cohort_ms, \
                       intDiv(a.bucket_ms - c.cohort_ms, {period_ms}) AS offset, \
                       c.uid AS uid \
                FROM cohorts AS c \
                INNER JOIN active AS a ON c.uid = a.uid \
                WHERE a.bucket_ms > c.cohort_ms \
                  AND intDiv(a.bucket_ms - c.cohort_ms, {period_ms}) >= 1 \
                  AND intDiv(a.bucket_ms - c.cohort_ms, {period_ms}) < {periods} \
             ) \
             GROUP BY cohort_ms, offset \
             ORDER BY cohort_ms ASC, offset ASC",
            q.range.start_ms, q.range.end_ms, q.range.start_ms
        );

        #[derive(Deserialize)]
        struct RetentionCell {
            cohort_ms: Value,
            offset: Value,
            users: Value,
        }
        let rows = self.query_json_params::<RetentionCell>(&sql, &params).await?;
        let mut matrix: BTreeMap<i64, Vec<u64>> = BTreeMap::new();
        for r in rows {
            let cohort_ms = val_i64(&r.cohort_ms);
            let offset = val_i64(&r.offset);
            if offset >= 0 && (offset as usize) < periods {
                let slots = matrix.entry(cohort_ms).or_insert_with(|| vec![0u64; periods]);
                slots[offset as usize] = val_u64(&r.users);
            }
        }

        Ok(RetentionResult {
            cohorts: matrix
                .into_iter()
                .map(|(cohort_ms, mut retained)| {
                    let mature =
                        trackdock_core::mature_retention_periods(cohort_ms, period_ms, periods, as_of_ms);
                    retained.truncate(mature);
                    Ok(RetentionCohortRow {
                        cohort_ms: buckets.utc_ms(cohort_ms)?,
                        cohort_size: retained.first().copied().unwrap_or(0),
                        retained,
                    })
                })
                .collect::<TrackdockResult<_>>()?,
        })
    }

    async fn query_breakdown(&self, q: &BreakdownQuery) -> TrackdockResult<BreakdownResult> {
        q.range.validate()?;
        trackdock_core::validate_revenue_aggregation(
            self,
            q.project_id,
            &q.range,
            q.agg,
            q.agg_field.as_ref(),
            Some(&q.dimension),
            q.event_name.as_deref(),
            &q.filters,
        )
        .await?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let events_src = self.events_from();
        let limit = q.limit.clamp(1, 200) as usize;
        if let FieldRef::Session(field) = q.dimension {
            if !matches!(q.agg, MetricAgg::Count) || q.event_name.as_deref() != Some("screen_view") {
                return Err(TrackdockError::InvalidInput("session attribution requires screen_view count".into()));
            }
            let key = field.entry_key();
            let attribution = compiler::session_attribution(q.project_id);
            let mut params = ChParams::for_project(q.project_id);
            let filters = compile_filters_param_mode(&q.filters, &mut params, self.native_json)?;
            let sql = format!(
                "SELECT entry.{key} AS k, sum(v.pv) AS views, count() AS visits
                 FROM (SELECT session_id, count() AS pv FROM {events_src}
                       WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {}
                       AND name = 'screen_view' AND session_id != ''{filters} GROUP BY session_id) AS v
                 INNER JOIN ({attribution}) AS entry ON v.session_id = entry.session_id
                 GROUP BY k ORDER BY views DESC, k LIMIT {limit}",
                q.range.start_ms, q.range.end_ms
            );
            #[derive(Deserialize)]
            struct Row { k: String, views: Value, visits: Value }
            let rows = self.query_json_params::<Row>(&sql, &params).await?;
            return Ok(BreakdownResult {
                rows: rows.into_iter().map(|row| BreakdownRow {
                    key: row.k,
                    value: val_f64(&row.views),
                    sessions: Some(val_u64(&row.visits)),
                }).collect(),
            });
        }
        let dim_expr = field_text_expr_mode(&q.dimension, self.native_json)?;

        #[derive(Deserialize)]
        struct BRow {
            k: String,
            val: Value,
        }

        // Fast-path: unfiltered all-event Count or Sum(Revenue) over standard Overview dimensions
        // reads pre-aggregated `events_daily_dim_rollup` (~10-30ms across 1 year) + exact <24h edges.
        let is_all_events = q
            .event_name
            .as_deref()
            .map(|n| n.is_empty() || n == "$all")
            .unwrap_or(true);
        let rollup_merge = if !self.select_final && is_all_events && q.filters.is_empty() {
            match (q.agg, &q.agg_field) {
                (MetricAgg::Count, _) => Some("toFloat64(countMerge(count_state))"),
                (MetricAgg::Sum, None)
                | (MetricAgg::Sum, Some(FieldRef::Column(StandardColumn::Revenue))) => {
                    Some("sumMerge(revenue_state)")
                }
                _ => None,
            }
        } else {
            None
        };
        let (first_full_day, last_full_day) = full_day_bounds(q.range.start_ms, q.range.end_ms);
        if let (Some(dim_key), Some(merge_expr)) = (
            daily_rollup_dim_key(&q.dimension),
            rollup_merge.filter(|_| first_full_day < last_full_day),
        ) {
            let mut totals: HashMap<String, f64> = HashMap::new();
            let mut r_params = ChParams::new();
            let dk = r_params.bind_str(dim_key);
            let r_sql = format!(
                "SELECT dim_val AS k, {merge_expr} AS val \
                 FROM events_daily_dim_rollup \
                 WHERE project_id = toUUID({pid}) AND dim_key = {dk} \
                   AND day_ts >= {first_full_day} AND day_ts < {last_full_day} \
                 GROUP BY k"
            );
            for r in self.query_json_params::<BRow>(&r_sql, &r_params).await? {
                *totals.entry(r.k).or_insert(0.0) += val_f64(&r.val);
            }

            let agg_expr = agg_sql_expr_with_profile_ex(
                q.agg,
                q.agg_field.as_ref(),
                "events.profile_id",
                false,
                self.native_json,
            )?;
            for (edge_start, edge_end) in [
                (q.range.start_ms, first_full_day),
                (last_full_day, q.range.end_ms),
            ] {
                if edge_start >= edge_end {
                    continue;
                }
                let e_sql = format!(
                    "SELECT {dim_expr} AS k, {agg_expr} AS val \
                     FROM {events_src} \
                     WHERE events.project_id = toUUID({pid}) \
                       AND events.created_at >= {edge_start} AND events.created_at < {edge_end} \
                       AND {dim_expr} != '' \
                     GROUP BY k"
                );
                for r in self.query_json::<BRow>(&e_sql).await? {
                    *totals.entry(r.k).or_insert(0.0) += val_f64(&r.val);
                }
            }
            let mut rows: Vec<BreakdownRow> = totals
                .into_iter()
                .map(|(key, value)| BreakdownRow { key, value, sessions: None })
                .collect();
            rows.sort_by(|a, b| b.value.total_cmp(&a.value).then_with(|| a.key.cmp(&b.key)));
            rows.truncate(limit);
            return Ok(BreakdownResult { rows });
        }

        let use_approx = q.range.end_ms.saturating_sub(q.range.start_ms) > APPROX_UNIQ_SPAN_THRESHOLD_MS;
        let use_join = needs_identity_join(q.agg, &q.filters, Some(&q.dimension));
        let im_join = format!(
            "LEFT JOIN (SELECT device_id, argMax(profile_id, updated_at) AS mapped_profile \
             FROM identity_map FINAL WHERE project_id = toUUID({pid}) GROUP BY device_id) AS im \
             ON events.device_id = im.device_id"
        );
        let (join_sql, prof_expr) = if use_join {
            (
                im_join.as_str(),
                "if(events.profile_id = events.device_id AND im.mapped_profile != '', im.mapped_profile, events.profile_id)",
            )
        } else {
            ("", "events.profile_id")
        };
        let mut params = ChParams::for_project(q.project_id);
        let agg_expr = agg_sql_expr_with_profile_ex(
            q.agg,
            q.agg_field.as_ref(),
            prof_expr,
            use_approx,
            self.native_json,
        )?;
        let filter_sql = compile_filters_param_mode(&q.filters, &mut params, self.native_json)?;
        let name_clause = match q.event_name.as_deref() {
            Some(n) if !n.is_empty() && n != "$all" => {
                format!(" AND events.name = {}", params.bind_str(n))
            }
            _ => String::new(),
        };
        let sql = format!(
            "SELECT if({dim_expr} = '', '(none)', {dim_expr}) AS k, {agg_expr} AS val \
             FROM {events_src} {join_sql} \
             WHERE events.project_id = toUUID({pid}) AND events.created_at >= {} AND events.created_at < {}{name_clause}{filter_sql} \
             GROUP BY k ORDER BY val DESC LIMIT {limit}",
            q.range.start_ms, q.range.end_ms
        );

        let rows = self.query_json_params::<BRow>(&sql, &params).await?;
        Ok(BreakdownResult {
            rows: rows
                .into_iter()
                .map(|r| BreakdownRow {
                    sessions: None,
                    key: r.k,
                    value: val_f64(&r.val),
                })
                .collect(),
        })
    }

    async fn query_pages(&self, q: &trackdock_core::PagesQuery) -> TrackdockResult<trackdock_core::PagesResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let events_src = self.events_from();
        let limit = q.limit.clamp(1, 200);
        let span_ms = q.range.end_ms - q.range.start_ms;
        let prev_start = q.range.start_ms.saturating_sub(span_ms);
        let prev_end = q.range.start_ms;
        let title_expr = field_text_expr_mode(&FieldRef::Prop("title".into()), self.native_json)?;
        let alt_title_expr = field_text_expr_mode(&FieldRef::Prop("__title".into()), self.native_json)?;
        let eff_title = format!("if({title_expr} != '', {title_expr}, {alt_title_expr})");

        let curr_sql = format!(
            "SELECT if(path = '', '/', path) AS p, \
                    toUInt64(count()) AS views, \
                    toUInt64(uniqExactIf(session_id, session_id != '')) AS sessions, \
                    argMaxIf({eff_title}, created_at, {eff_title} != '') AS title \
             FROM {events_src} \
             WHERE project_id = toUUID({pid}) AND name = 'screen_view' \
               AND created_at >= {} AND created_at < {} \
             GROUP BY p \
             ORDER BY sessions DESC, views DESC \
             LIMIT {limit}",
            q.range.start_ms, q.range.end_ms
        );
        let prev_sql = format!(
            "SELECT if(path = '', '/', path) AS p, toUInt64(uniqExactIf(session_id, session_id != '')) AS sessions \
             FROM {events_src} \
             WHERE project_id = toUUID({pid}) AND name = 'screen_view' \
               AND created_at >= {prev_start} AND created_at < {prev_end} \
             GROUP BY p"
        );
        let entry_sql = format!(
            "SELECT if(entry_path = '', '/', entry_path) AS p, \
                    toUInt64(count()) AS entries, \
                    toUInt64(countIf((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))) AS bounces, \
                    toFloat64(ifNull(if(isNaN(avgIf(duration_ms, duration_ms >= 1000)), 0.0, avgIf(duration_ms, duration_ms >= 1000)), 0.0)) AS avg_dur \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {} \
             GROUP BY p",
            q.range.start_ms, q.range.end_ms
        );
        let exit_sql = format!(
            "SELECT if(exit_path = '', '/', exit_path) AS p, toUInt64(count()) AS exits \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {} \
             GROUP BY p",
            q.range.start_ms, q.range.end_ms
        );

        #[derive(Deserialize)]
        struct CurrPageRow {
            p: String,
            views: Value,
            sessions: Value,
            title: String,
        }
        #[derive(Deserialize)]
        struct PrevPageRow {
            p: String,
            sessions: Value,
        }
        #[derive(Deserialize)]
        struct EntryPageRow {
            p: String,
            entries: Value,
            bounces: Value,
            avg_dur: Value,
        }
        #[derive(Deserialize)]
        struct ExitPageRow {
            p: String,
            exits: Value,
        }

        let (curr_rows, prev_rows, entry_rows, exit_rows) = tokio::try_join!(
            self.query_json::<CurrPageRow>(&curr_sql),
            self.query_json::<PrevPageRow>(&prev_sql),
            self.query_json::<EntryPageRow>(&entry_sql),
            self.query_json::<ExitPageRow>(&exit_sql),
        )?;

        let prev_map: HashMap<String, u64> = prev_rows
            .into_iter()
            .map(|r| (r.p, val_u64(&r.sessions)))
            .collect();
        let entry_map: HashMap<String, (u64, u64, f64)> = entry_rows
            .into_iter()
            .map(|r| (r.p, (val_u64(&r.entries), val_u64(&r.bounces), val_f64(&r.avg_dur).max(0.0))))
            .collect();
        let exit_map: HashMap<String, u64> = exit_rows
            .into_iter()
            .map(|r| (r.p, val_u64(&r.exits)))
            .collect();

        let pages = curr_rows
            .into_iter()
            .map(|r| {
                let views = val_u64(&r.views);
                let sessions = val_u64(&r.sessions);
                let trimmed = r.title.trim();
                let title = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                };
                let prev_sessions = prev_map.get(&r.p).copied().unwrap_or(0);
                let (entries, bounces, avg_duration_ms) =
                    entry_map.get(&r.p).copied().unwrap_or((0, 0, 0.0));
                let exits = exit_map.get(&r.p).copied().unwrap_or(0);
                let bounce_rate = if entries > 0 {
                    (bounces as f64 / entries as f64) * 100.0
                } else {
                    0.0
                };
                trackdock_core::PageStatRow {
                    path: r.p,
                    title,
                    views,
                    sessions,
                    prev_sessions,
                    entries,
                    exits,
                    bounce_rate,
                    avg_duration_ms,
                }
            })
            .collect();

        Ok(trackdock_core::PagesResult { pages })
    }

    async fn query_session_breakdown(
        &self,
        q: &SessionBreakdownQuery,
    ) -> TrackdockResult<BreakdownResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let col = match q.dimension {
            SessionDimension::EntryPath => "entry_path",
            SessionDimension::ExitPath => "exit_path",
            SessionDimension::Referrer => "referrer",
            SessionDimension::Channel => "channel",
            SessionDimension::AiEngine => "ai_engine",
            SessionDimension::Country => "country",
            SessionDimension::Device => "device",
            SessionDimension::Browser => "browser",
            SessionDimension::Os => "os",
        };
        let limit = q.limit.clamp(1, 200);
        let mut params = ChParams::for_project(q.project_id);
        let filter_clause = if q.filters.is_empty() {
            String::new()
        } else {
            let events_src = self.events_from();
            let filter_sql =
                compile_filters_param_mode(&q.filters, &mut params, self.native_json)?;
            format!(
                " AND session_id IN ( \
                    SELECT DISTINCT session_id FROM {events_src} \
                    WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {} \
                      AND session_id != ''{filter_sql} \
                 )",
                q.range.start_ms, q.range.end_ms
            )
        };
        let sql = format!(
            "SELECT if({col} = '', '(none)', {col}) AS k, toFloat64(count()) AS val \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {}{filter_clause} \
             GROUP BY k ORDER BY val DESC LIMIT {limit}",
            q.range.start_ms, q.range.end_ms
        );
        #[derive(Deserialize)]
        struct BRow {
            k: String,
            val: Value,
        }
        let rows = self.query_json_params::<BRow>(&sql, &params).await?;
        Ok(BreakdownResult {
            rows: rows
                .into_iter()
                .map(|r| BreakdownRow {
                    sessions: None,
                    key: r.k,
                    value: val_f64(&r.val),
                })
                .collect(),
        })
    }

    async fn query_sessions(&self, q: &SessionListQuery) -> TrackdockResult<SessionListPage> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let limit = q.limit.clamp(1, 200);
        let offset = q.offset;

        let mut params = ChParams::new();
        let mut where_sql = format!(
            "WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {}",
            q.range.start_ms, q.range.end_ms
        );
        if let Some(bounce) = q.bounce {
            if bounce {
                where_sql.push_str(
                    " AND ((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))",
                );
            } else {
                where_sql.push_str(
                    " AND ((pageview_count > 1) OR (pageview_count = 0 AND event_count > 1))",
                );
            }
        }
        if let Some(c) = q.country.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = params.bind_str(c);
            where_sql.push_str(&format!(" AND lowerUTF8(country) = lowerUTF8({p})"));
        }
        if let Some(ch) = q.channel.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = params.bind_str(ch);
            where_sql.push_str(&format!(" AND lowerUTF8(channel) = lowerUTF8({p})"));
        }
        if let Some(os) = q.os.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = params.bind_str(os);
            where_sql.push_str(&format!(" AND lowerUTF8(os) = lowerUTF8({p})"));
        }
        if let Some(br) = q.browser.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = params.bind_str(br);
            where_sql.push_str(&format!(" AND lowerUTF8(browser) = lowerUTF8({p})"));
        }
        if let Some(search) = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = params.bind_str(search);
            where_sql.push_str(&format!(
                " AND (positionCaseInsensitiveUTF8(session_id, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(profile_id, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(entry_path, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(exit_path, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(referrer, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(ai_engine, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(country, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(os, {p}) > 0 \
                 OR positionCaseInsensitiveUTF8(browser, {p}) > 0)"
            ));
        }

        let count_sql = format!("SELECT toUInt64(count()) AS cnt FROM sessions FINAL {where_sql}");
        let list_sql = format!(
            "SELECT session_id, profile_id, device_id, started_at, ended_at, duration_ms, \
             event_count, pageview_count, entry_path, exit_path, referrer, channel, ai_engine, \
             utm_source, country, device, browser, os \
             FROM sessions FINAL {where_sql} \
             ORDER BY started_at DESC, session_id DESC LIMIT {limit} OFFSET {offset}"
        );

        #[derive(Deserialize)]
        struct CountRow {
            cnt: Value,
        }
        #[derive(Deserialize)]
        struct RawSessionRow {
            session_id: String,
            profile_id: String,
            device_id: String,
            started_at: Value,
            ended_at: Value,
            duration_ms: Value,
            event_count: Value,
            pageview_count: Value,
            entry_path: String,
            exit_path: String,
            referrer: String,
            channel: String,
            ai_engine: String,
            utm_source: String,
            country: String,
            device: String,
            browser: String,
            os: String,
        }

        let (count_rows, raw_rows) = tokio::try_join!(
            self.query_json_params::<CountRow>(&count_sql, &params),
            self.query_json_params::<RawSessionRow>(&list_sql, &params),
        )?;
        let total = count_rows.first().map(|r| val_u64(&r.cnt)).unwrap_or(0);
        let sessions = raw_rows
            .into_iter()
            .map(|r| {
                let event_count = val_u64(&r.event_count) as u32;
                let pageview_count = val_u64(&r.pageview_count) as u32;
                SessionListRow {
                    session_id: r.session_id,
                    profile_id: r.profile_id,
                    device_id: r.device_id,
                    started_at_ms: val_i64(&r.started_at),
                    ended_at_ms: val_i64(&r.ended_at),
                    duration_ms: val_u64(&r.duration_ms),
                    event_count,
                    pageview_count,
                    is_bounce: trackdock_core::is_bounced_session(pageview_count, event_count),
                    entry_path: r.entry_path,
                    exit_path: r.exit_path,
                    referrer: r.referrer,
                    channel: r.channel,
                    ai_engine: r.ai_engine,
                    utm_source: r.utm_source,
                    country: r.country,
                    device: r.device,
                    browser: r.browser,
                    os: r.os,
                }
            })
            .collect();
        Ok(SessionListPage { sessions, total })
    }

    async fn query_events(&self, q: &EventListQuery) -> TrackdockResult<EventPage> {
        q.range.validate()?;
        let mut params = ChParams::for_project(q.project_id);
        let pid = escape_ch_str(&q.project_id.to_string());
        let limit = q.limit.clamp(1, 200);
        let filter_sql = compile_filters_param_mode(&q.filters, &mut params, self.native_json)?;
        let mut extra = String::new();
        if let Some(ref ev) = q.event_name {
            if !ev.is_empty() && ev != "$all" {
                extra.push_str(&format!(" AND name = {}", params.bind_str(ev)));
            }
        }
        if let Some(ref prof) = q.profile_id {
            if !prof.is_empty() {
                extra.push_str(&format!(" AND profile_id = {}", params.bind_str(prof)));
            }
        }
        if let Some((cursor_ts, cursor_id)) = q.cursor {
            let cid = escape_ch_str(&cursor_id.to_string());
            extra.push_str(&format!(
                " AND (created_at < {cursor_ts} OR (created_at = {cursor_ts} AND event_id < toUUID({cid})))"
            ));
        }

        let sql = format!(
            "SELECT event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
             FROM events FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {}{extra}{filter_sql} \
             ORDER BY created_at DESC, event_id DESC LIMIT {}",
            q.range.start_ms,
            q.range.end_ms,
            limit + 1
        );
        let rows = self.query_json_params::<ChEventRow>(&sql, &params).await?;
        let has_more = rows.len() as u32 > limit;
        let events: Vec<EnrichedEvent> = rows
            .into_iter()
            .take(limit as usize)
            .filter_map(|r| r.into_event().ok())
            .collect();
        let next_cursor = if has_more {
            events.last().map(|e| (e.created_at_ms, e.event_id))
        } else {
            None
        };
        Ok(EventPage {
            events,
            next_cursor,
        })
    }

    async fn query_profiles(&self, q: &ProfileListQuery) -> TrackdockResult<ProfileListPage> {
        let mut params = ChParams::new();
        let pid = escape_ch_str(&q.project_id.to_string());
        let limit = q.limit.clamp(1, 200);
        let search_clause = match q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => {
                let ph = params.bind_str(s);
                format!(
                    " AND (positionCaseInsensitive(profile_id, {ph}) > 0 OR positionCaseInsensitive(ifNull(email, ''), {ph}) > 0)"
                )
            }
            None => String::new(),
        };

        #[derive(Deserialize)]
        struct CountRow {
            cnt: Value,
        }
        let total = self
            .query_json_params::<CountRow>(
                &format!(
                    "SELECT count() AS cnt FROM profiles FINAL WHERE project_id = toUUID({pid}){search_clause}"
                ),
                &params,
            )
            .await?
            .into_iter()
            .next()
            .map(|r| val_u64(&r.cnt))
            .unwrap_or(0);

        #[derive(Deserialize)]
        struct ProfRow {
            profile_id: String,
            email: Option<String>,
            first_name: Option<String>,
            last_name: Option<String>,
            avatar: Option<String>,
            properties: String,
            first_seen: Value,
            last_seen: Value,
        }
        let rows = self
            .query_json_params::<ProfRow>(
                &format!(
                    "SELECT profile_id, email, first_name, last_name, avatar, properties, first_seen, last_seen \
                     FROM profiles FINAL WHERE project_id = toUUID({pid}){search_clause} \
                     ORDER BY last_seen DESC LIMIT {limit} OFFSET {}",
                    q.offset
                ),
                &params,
            )
            .await?;

        #[derive(Deserialize)]
        struct StatsRow {
            cnt: Value,
            rev: Value,
            unit: String,
            purchases: Value,
        }
        #[derive(Deserialize)]
        struct CounterRow {
            metric_key: String,
            val: Value,
        }

        let mut profiles = Vec::with_capacity(rows.len());
        for r in rows {
            let mut p_params = ChParams::new();
            let prof_ph = p_params.bind_str(&r.profile_id);
            let stats = self
                .query_json_params::<StatsRow>(
                    &format!(
                        "SELECT count() AS cnt,ifNull(nullIf(currency,''),'XXX') AS unit,count(revenue) AS purchases,sum(ifNull(revenue, 0.0)) AS rev FROM events FINAL \
                         WHERE project_id = toUUID({pid}) AND ( \
                             profile_id = {prof_ph} OR profile_id = device_id AND device_id IN ( \
                                 SELECT device_id FROM identity_map FINAL \
                                 WHERE project_id = toUUID({pid}) AND profile_id = {prof_ph} \
                             ) \
                         ) GROUP BY unit"
                    ),
                    &p_params,
                )
                .await?;
            let counter_rows = self
                .query_json_params::<CounterRow>(
                    &format!(
                        "SELECT metric_key, sum(value) AS val FROM (SELECT project_id, profile_id, metric_key, value FROM profile_counters UNION ALL SELECT project_id, profile_id, metric_key, value FROM counter_operations FINAL) \
                         WHERE project_id = toUUID({pid}) AND profile_id = {prof_ph} \
                         GROUP BY metric_key ORDER BY metric_key ASC"
                    ),
                    &p_params,
                )
                .await?;
            let revenue_by_currency = stats
                .iter()
                .filter(|r| val_u64(&r.purchases) > 0)
                .map(|r| (r.unit.clone(), val_f64(&r.rev)))
                .collect::<std::collections::BTreeMap<_, _>>();
            profiles.push(ProfileSummary {
                profile_id: r.profile_id,
                email: r.email,
                first_name: r.first_name,
                last_name: r.last_name,
                avatar: r.avatar,
                properties: serde_json::from_str(&r.properties)
                    .unwrap_or(Value::Object(Default::default())),
                first_seen_ms: val_i64(&r.first_seen),
                last_seen_ms: val_i64(&r.last_seen),
                event_count: stats.iter().map(|s| val_u64(&s.cnt)).sum(),
                total_revenue: if revenue_by_currency.len() == 1 {
                    revenue_by_currency.values().sum()
                } else {
                    0.0
                },
                revenue_by_currency,
                counters: counter_rows
                    .into_iter()
                    .map(|c| (c.metric_key, val_f64(&c.val)))
                    .collect(),
            });
        }

        Ok(ProfileListPage { profiles, total })
    }

    async fn query_profile_timeline(
        &self,
        q: &ProfileTimelineQuery,
    ) -> TrackdockResult<TimelinePage> {
        let mut params = ChParams::new();
        let pid = escape_ch_str(&q.project_id.to_string());
        let prof = params.bind_str(&q.profile_id);
        let limit = q.limit.clamp(1, 200);
        let identity_clause = if q.include_anonymous_history {
            format!(
                "(profile_id = {prof} OR profile_id = device_id AND device_id IN ( \
                    SELECT device_id FROM identity_map FINAL \
                    WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                 ))"
            )
        } else {
            format!("profile_id = {prof}")
        };
        let cursor_clause = if let Some((cursor_ts, cursor_id)) = q.cursor {
            let cid_ph = params.bind_str(cursor_id.to_string());
            format!(
                " AND (created_at < {cursor_ts} OR (created_at = {cursor_ts} AND toString(event_id) < {cid_ph}))"
            )
        } else {
            String::new()
        };
        let sql = format!(
            "SELECT event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
             FROM events FINAL WHERE project_id = toUUID({pid}) AND {identity_clause}{cursor_clause} \
             ORDER BY created_at DESC, event_id DESC LIMIT {}",
            limit + 1
        );
        let rows = self.query_json_params::<ChEventRow>(&sql, &params).await?;
        let has_more = rows.len() as u32 > limit;
        let events: Vec<EnrichedEvent> = rows
            .into_iter()
            .take(limit as usize)
            .filter_map(|r| r.into_event().ok())
            .collect();
        let next_cursor = if has_more {
            events.last().map(|e| (e.created_at_ms, e.event_id))
        } else {
            None
        };

        #[derive(Deserialize)]
        struct CounterRow {
            metric_key: String,
            val: Value,
        }
        let counter_rows = self
            .query_json_params::<CounterRow>(
                &format!(
                    "SELECT metric_key, sum(value) AS val FROM (SELECT project_id, profile_id, metric_key, value FROM profile_counters UNION ALL SELECT project_id, profile_id, metric_key, value FROM counter_operations FINAL) \
                     WHERE project_id = toUUID({pid}) AND profile_id = {prof} GROUP BY metric_key ORDER BY metric_key ASC"
                ),
                &params,
            )
            .await?;

        Ok(TimelinePage {
            events,
            counters: counter_rows
                .into_iter()
                .map(|r| (r.metric_key, val_f64(&r.val)))
                .collect(),
            next_cursor,
        })
    }

    async fn lookup_last_attribution(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<Option<trackdock_core::AttributionContext>> {
        let mut params = ChParams::new();
        let pid = escape_ch_str(&project_id.to_string());
        let prof = params.bind_str(profile_id);

        #[derive(Deserialize)]
        struct AttrRow {
            referrer: String,
            channel: String,
            ai_engine: String,
            utm_source: String,
            utm_medium: String,
            utm_campaign: String,
            country: String,
            device: String,
            browser: String,
            os: String,
        }

        let rows = self
            .query_json_params::<AttrRow>(
                &format!(
                    "SELECT referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                            country, device, browser, os \
                     FROM events FINAL \
                     WHERE project_id = toUUID({pid}) \
                       AND source != 'webhook' \
                       AND ( \
                         profile_id = {prof} OR profile_id = device_id AND device_id IN ( \
                           SELECT device_id FROM identity_map FINAL \
                           WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                         ) \
                       ) \
                     ORDER BY \
                       if(ai_engine != '' OR utm_source != '' OR referrer != '' OR (channel != '' AND channel != 'direct'), 0, 1) ASC, \
                       created_at DESC \
                     LIMIT 1"
                ),
                &params,
            )
            .await?;

        Ok(rows
            .into_iter()
            .next()
            .map(|r| trackdock_core::AttributionContext {
                referrer: r.referrer,
                channel: r.channel,
                ai_engine: r.ai_engine,
                utm_source: r.utm_source,
                utm_medium: r.utm_medium,
                utm_campaign: r.utm_campaign,
                country: r.country,
                device: r.device,
                browser: r.browser,
                os: r.os,
            }))
    }

    async fn query_crawler_hits(
        &self,
        project_id: Uuid,
        range: &DateRange,
        cursor: Option<(i64, Uuid)>,
        limit: u32,
    ) -> TrackdockResult<(Vec<AiCrawlerHit>, Option<(i64, Uuid)>)> {
        range.validate()?;
        let limit = limit.clamp(1, 500);
        let pid = escape_ch_str(&project_id.to_string());
        let cursor_sql = match cursor {
            Some((ts, cid)) => {
                let cid_esc = escape_ch_str(&cid.to_string());
                format!(
                    " AND (created_at < {ts} OR (created_at = {ts} AND hit_id < toUUID({cid_esc})))"
                )
            }
            None => String::new(),
        };

        #[derive(Deserialize)]
        struct ChCrawlerRow {
            hit_id: String,
            project_id: String,
            bot_name: String,
            bot_category: String,
            verification: trackdock_core::CrawlerVerification,
            network: String,
            method: String,
            path: String,
            status_code: Value,
            latency_ms: Value,
            response_bytes: Value,
            user_agent: String,
            created_at: Value,
        }

        let rows = self
            .query_json::<ChCrawlerRow>(&format!(
                "SELECT hit_id, project_id, bot_name, bot_category, verification, network, method, path, \
                        status_code, latency_ms, response_bytes, user_agent, created_at \
                 FROM ai_crawler_hits FINAL \
                 WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {}{cursor_sql} \
                 ORDER BY created_at DESC, hit_id DESC LIMIT {}",
                range.start_ms,
                range.end_ms,
                limit + 1
            ))
            .await?;

        let has_more = rows.len() as u32 > limit;
        let hits: Vec<AiCrawlerHit> = rows
            .into_iter()
            .take(limit as usize)
            .map(|r| AiCrawlerHit {
                hit_id: Uuid::parse_str(&r.hit_id).unwrap_or_else(|_| Uuid::now_v7()),
                project_id: Uuid::parse_str(&r.project_id).unwrap_or(project_id),
                bot_name: r.bot_name,
                bot_category: r.bot_category,
                verification: r.verification,
                network: r.network,
                method: r.method,
                path: r.path,
                status_code: val_u64(&r.status_code).min(u16::MAX as u64) as u16,
                latency_ms: val_u64(&r.latency_ms).min(u32::MAX as u64) as u32,
                response_bytes: val_u64(&r.response_bytes).min(u32::MAX as u64) as u32,
                user_agent: r.user_agent,
                created_at_ms: val_i64(&r.created_at),
            })
            .collect();

        let next_cursor = if has_more {
            hits.last().map(|h| (h.created_at_ms, h.hit_id))
        } else {
            None
        };
        Ok((hits, next_cursor))
    }

    async fn query_crawler_summary(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<CrawlerSummaryResult> {
        range.validate()?;
        let pid = escape_ch_str(&project_id.to_string());

        #[derive(Deserialize)]
        struct BotRow {
            bot_name: String,
            bot_category: String,
            verification: trackdock_core::CrawlerVerification,
            network: String,
            hits: Value,
            errs: Value,
        }
        let bot_rows = self
            .query_json::<BotRow>(&format!(
                "SELECT bot_name, bot_category, verification, network, count() AS hits, countIf(status_code >= 400) AS errs \
                 FROM ai_crawler_hits FINAL \
                 WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {} \
                 GROUP BY bot_name, bot_category, verification, network ORDER BY hits DESC",
                range.start_ms, range.end_ms
            ))
            .await?;

        let by_source = bot_rows
            .into_iter()
            .map(|r| CrawlerSourceStat {
                bot_name: r.bot_name,
                bot_category: r.bot_category,
                verification: r.verification,
                network: r.network,
                hits: val_u64(&r.hits),
                error_hits: val_u64(&r.errs),
            })
            .collect();

        #[derive(Deserialize)]
        struct PathRow {
            path: String,
            hits: Value,
        }
        let top_paths = self
            .query_json::<PathRow>(&format!(
                "SELECT path, count() AS hits FROM ai_crawler_hits FINAL \
                 WHERE project_id = toUUID({pid}) AND created_at >= {} AND created_at < {} \
                 GROUP BY path ORDER BY hits DESC LIMIT 20",
                range.start_ms, range.end_ms
            ))
            .await?
            .into_iter()
            .map(|r| (r.path, val_u64(&r.hits)))
            .collect();

        Ok(CrawlerSummaryResult::from_sources(by_source, top_paths))
    }

    async fn query_geo_pages(
        &self,
        q: &trackdock_core::GeoPagesQuery,
    ) -> TrackdockResult<trackdock_core::GeoPagesResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let events_e = self.events_from_alias("e");
        let start = q.range.start_ms;
        let end = q.range.end_ms;

        #[derive(Deserialize)]
        struct CrawlRow {
            p: String,
            hits: Value,
            si_hits: Value,
            lf_hits: Value,
            tr_hits: Value,
            err_hits: Value,
            avg_lat: Value,
        }
        #[derive(Deserialize)]
        struct BotRow {
            p: String,
            bot_name: String,
            hits: Value,
        }
        #[derive(Deserialize)]
        struct SessRow {
            p: String,
            sessions: Value,
            visitors: Value,
            bounces: Value,
            avg_dur: Value,
        }
        #[derive(Deserialize)]
        struct EngRow {
            p: String,
            ai_engine: String,
            sessions: Value,
        }
        #[derive(Deserialize)]
        struct RevRow {
            p: String,
            cur: String,
            ev_cnt: Value,
            rev_sum: Value,
        }

        let crawl_sql = format!(
            "SELECT if(path = '', '/', path) AS p, \
                    toUInt64(count()) AS hits, \
                    toUInt64(countIf(bot_category = 'search_index')) AS si_hits, \
                    toUInt64(countIf(bot_category = 'live_fetch')) AS lf_hits, \
                    toUInt64(countIf(bot_category = 'training')) AS tr_hits, \
                    toUInt64(countIf(status_code >= 400)) AS err_hits, \
                    toFloat64(ifNull(if(isNaN(avg(latency_ms)), 0.0, avg(latency_ms)), 0.0)) AS avg_lat \
             FROM ai_crawler_hits FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {start} AND created_at < {end} \
             GROUP BY p"
        );
        let bot_sql = format!(
            "SELECT if(path = '', '/', path) AS p, bot_name, toUInt64(count()) AS hits \
             FROM ai_crawler_hits FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {start} AND created_at < {end} \
             GROUP BY p, bot_name"
        );
        let sess_sql = format!(
            "SELECT if(entry_path = '', '/', entry_path) AS p, \
                    toUInt64(count()) AS sessions, \
                    toUInt64(uniqExactIf(if(profile_id != '', profile_id, device_id), if(profile_id != '', profile_id, device_id) != '')) AS visitors, \
                    toUInt64(countIf((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))) AS bounces, \
                    toFloat64(ifNull(if(isNaN(avgIf(duration_ms, duration_ms >= 1000)), 0.0, avgIf(duration_ms, duration_ms >= 1000)), 0.0)) AS avg_dur \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND ai_engine != '' AND started_at >= {start} AND started_at < {end} \
             GROUP BY p"
        );
        let eng_sql = format!(
            "SELECT if(entry_path = '', '/', entry_path) AS p, ai_engine, toUInt64(count()) AS sessions \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND ai_engine != '' AND started_at >= {start} AND started_at < {end} \
             GROUP BY p, ai_engine"
        );
        let rev_sql = format!(
            "SELECT s.p AS p, \
                    if(trimBoth(ifNull(e.currency, '')) = '', 'XXX', upper(trimBoth(ifNull(e.currency, '')))) AS cur, \
                    toUInt64(count()) AS ev_cnt, \
                    toFloat64(sum(ifNull(e.revenue, 0.0))) AS rev_sum \
             FROM {events_e} \
             INNER JOIN ( \
                 SELECT session_id, if(entry_path = '', '/', entry_path) AS p \
                 FROM sessions FINAL \
                 WHERE project_id = toUUID({pid}) AND ai_engine != '' AND started_at >= {start} AND started_at < {end} \
             ) AS s ON e.session_id = s.session_id \
             WHERE e.project_id = toUUID({pid}) AND e.session_id != '' \
               AND e.created_at >= {start} AND e.created_at < {end} \
               AND e.revenue IS NOT NULL AND e.revenue > 0 \
             GROUP BY p, cur"
        );

        let (crawl_rows, bot_rows, sess_rows, eng_rows, rev_rows) = tokio::try_join!(
            self.query_json::<CrawlRow>(&crawl_sql),
            self.query_json::<BotRow>(&bot_sql),
            self.query_json::<SessRow>(&sess_sql),
            self.query_json::<EngRow>(&eng_sql),
            self.query_json::<RevRow>(&rev_sql),
        )?;

        let mut asm = trackdock_core::GeoPagesAssembler::new();
        for r in crawl_rows {
            asm.record_crawl(
                &r.p,
                val_u64(&r.hits),
                val_u64(&r.si_hits),
                val_u64(&r.lf_hits),
                val_u64(&r.tr_hits),
                val_u64(&r.err_hits),
                val_f64(&r.avg_lat),
            );
        }
        for r in bot_rows {
            asm.record_top_bot(&r.p, &r.bot_name, val_u64(&r.hits));
        }
        for r in sess_rows {
            asm.record_ai_sessions(
                &r.p,
                val_u64(&r.sessions),
                val_u64(&r.visitors),
                val_u64(&r.bounces),
                val_f64(&r.avg_dur),
            );
        }
        for r in eng_rows {
            asm.record_top_engine(&r.p, &r.ai_engine, val_u64(&r.sessions));
        }
        for r in rev_rows {
            asm.record_revenue(&r.p, &r.cur, val_f64(&r.rev_sum), val_u64(&r.ev_cnt));
        }
        Ok(asm.finish(q.limit))
    }

    async fn query_geo_trends(
        &self,
        q: &trackdock_core::GeoTrendsQuery,
    ) -> TrackdockResult<trackdock_core::GeoTrendsResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let start = q.range.start_ms;
        let end = q.range.end_ms;
        let effective_bucket = q.range.effective_bucket(q.bucket);
        let bucket_ms = effective_bucket.duration_ms();
        let buckets = trackdock_core::TimeBuckets::new(&q.range, effective_bucket, q.range.end_ms)?;
        let crawl_ts = buckets.local_expr("created_at");
        let sess_ts = buckets.local_expr("started_at");

        #[derive(Deserialize)]
        struct CrawlBucketRow {
            bucket_ms: Value,
            si_hits: Value,
            lf_hits: Value,
            tr_hits: Value,
            err_hits: Value,
        }
        #[derive(Deserialize)]
        struct SessBucketRow {
            bucket_ms: Value,
            ai_sessions: Value,
        }

        let crawl_sql = format!(
            "SELECT (intDiv({crawl_ts}, {bucket_ms}) * {bucket_ms}) AS bucket_ms, \
                    toUInt64(countIf(bot_category = 'search_index')) AS si_hits, \
                    toUInt64(countIf(bot_category = 'live_fetch')) AS lf_hits, \
                    toUInt64(countIf(bot_category = 'training')) AS tr_hits, \
                    toUInt64(countIf(status_code >= 400)) AS err_hits \
             FROM ai_crawler_hits FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {start} AND created_at < {end} \
             GROUP BY bucket_ms"
        );
        let sess_sql = format!(
            "SELECT (intDiv({sess_ts}, {bucket_ms}) * {bucket_ms}) AS bucket_ms, \
                    toUInt64(count()) AS ai_sessions \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND ai_engine != '' AND started_at >= {start} AND started_at < {end} \
             GROUP BY bucket_ms"
        );

        let (crawl_rows, sess_rows) = tokio::try_join!(
            self.query_json::<CrawlBucketRow>(&crawl_sql),
            self.query_json::<SessBucketRow>(&sess_sql),
        )?;

        let mut si_map = HashMap::new();
        let mut lf_map = HashMap::new();
        let mut tr_map = HashMap::new();
        let mut err_map = HashMap::new();
        for r in crawl_rows {
            let b = val_i64(&r.bucket_ms);
            si_map.insert(b, val_u64(&r.si_hits) as f64);
            lf_map.insert(b, val_u64(&r.lf_hits) as f64);
            tr_map.insert(b, val_u64(&r.tr_hits) as f64);
            err_map.insert(b, val_u64(&r.err_hits) as f64);
        }
        let mut ai_map = HashMap::new();
        for r in sess_rows {
            let b = val_i64(&r.bucket_ms);
            ai_map.insert(b, val_u64(&r.ai_sessions) as f64);
        }

        Ok(trackdock_core::GeoTrendsResult {
            search_index_hits: buckets.points(&q.range, &si_map)?,
            live_fetch_hits: buckets.points(&q.range, &lf_map)?,
            training_hits: buckets.points(&q.range, &tr_map)?,
            crawler_error_hits: buckets.points(&q.range, &err_map)?,
            ai_sessions: buckets.points(&q.range, &ai_map)?,
        })
    }

    async fn query_geo_path_detail(
        &self,
        q: &trackdock_core::GeoPathDetailQuery,
    ) -> TrackdockResult<trackdock_core::GeoPathDetailResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let events_e = self.events_from_alias("e");
        let start = q.range.start_ms;
        let end = q.range.end_ms;
        let target_path = trackdock_core::normalize_geo_path(&q.path);

        let mut params = ChParams::new();
        let path_param = params.bind_str(&target_path);

        #[derive(Deserialize)]
        struct BotRow {
            bot_name: String,
            bot_category: String,
            verification: trackdock_core::CrawlerVerification,
            network: String,
            hits: Value,
            errs: Value,
        }
        #[derive(Deserialize)]
        struct CodeRow {
            status_code: Value,
            hits: Value,
        }
        #[derive(Deserialize)]
        struct EngRow {
            ai_engine: String,
            sessions: Value,
            visitors: Value,
            bounces: Value,
            avg_dur: Value,
        }
        #[derive(Deserialize)]
        struct EvRow {
            event_name: String,
            cnt: Value,
            uniq_users: Value,
        }

        let bot_sql = format!(
            "SELECT bot_name, bot_category, verification, network, \
                    toUInt64(count()) AS hits, toUInt64(countIf(status_code >= 400)) AS errs \
             FROM ai_crawler_hits FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {start} AND created_at < {end} \
               AND if(path = '', '/', path) = {path_param} \
             GROUP BY bot_name, bot_category, verification, network \
             ORDER BY hits DESC, bot_name ASC"
        );
        let code_sql = format!(
            "SELECT status_code, toUInt64(count()) AS hits \
             FROM ai_crawler_hits FINAL \
             WHERE project_id = toUUID({pid}) AND created_at >= {start} AND created_at < {end} \
               AND if(path = '', '/', path) = {path_param} \
             GROUP BY status_code ORDER BY hits DESC, status_code ASC"
        );
        let eng_sql = format!(
            "SELECT ai_engine, toUInt64(count()) AS sessions, \
                    toUInt64(uniqExactIf(if(profile_id != '', profile_id, device_id), if(profile_id != '', profile_id, device_id) != '')) AS visitors, \
                    toUInt64(countIf((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))) AS bounces, \
                    toFloat64(ifNull(if(isNaN(avgIf(duration_ms, duration_ms >= 1000)), 0.0, avgIf(duration_ms, duration_ms >= 1000)), 0.0)) AS avg_dur \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND ai_engine != '' \
               AND started_at >= {start} AND started_at < {end} \
               AND if(entry_path = '', '/', entry_path) = {path_param} \
             GROUP BY ai_engine ORDER BY sessions DESC, ai_engine ASC"
        );
        let ev_sql = format!(
            "SELECT e.name AS event_name, toUInt64(count()) AS cnt, \
                    toUInt64(uniqExactIf(if(e.profile_id != '', e.profile_id, e.device_id), if(e.profile_id != '', e.profile_id, e.device_id) != '')) AS uniq_users \
             FROM {events_e} \
             INNER JOIN ( \
                 SELECT session_id \
                 FROM sessions FINAL \
                 WHERE project_id = toUUID({pid}) AND ai_engine != '' \
                   AND started_at >= {start} AND started_at < {end} \
                   AND if(entry_path = '', '/', entry_path) = {path_param} \
             ) AS s ON e.session_id = s.session_id \
             WHERE e.project_id = toUUID({pid}) AND e.session_id != '' \
               AND e.created_at >= {start} AND e.created_at < {end} \
               AND e.name != 'screen_view' \
             GROUP BY event_name ORDER BY cnt DESC, event_name ASC LIMIT 20"
        );

        let (bot_rows, code_rows, eng_rows, ev_rows) = tokio::try_join!(
            self.query_json_params::<BotRow>(&bot_sql, &params),
            self.query_json_params::<CodeRow>(&code_sql, &params),
            self.query_json_params::<EngRow>(&eng_sql, &params),
            self.query_json_params::<EvRow>(&ev_sql, &params),
        )?;

        let bots = bot_rows
            .into_iter()
            .map(|r| CrawlerSourceStat {
                bot_name: r.bot_name,
                bot_category: r.bot_category,
                verification: r.verification,
                network: r.network,
                hits: val_u64(&r.hits),
                error_hits: val_u64(&r.errs),
            })
            .collect();

        let status_codes = code_rows
            .into_iter()
            .map(|r| trackdock_core::GeoStatusCodeStat {
                status_code: val_u64(&r.status_code).min(u16::MAX as u64) as u16,
                hits: val_u64(&r.hits),
            })
            .collect();

        let engines = eng_rows
            .into_iter()
            .map(|r| {
                let sessions = val_u64(&r.sessions);
                let bounces = val_u64(&r.bounces);
                trackdock_core::GeoEngineStat {
                    ai_engine: r.ai_engine,
                    sessions,
                    visitors: val_u64(&r.visitors),
                    bounce_rate: if sessions > 0 {
                        (bounces as f64 / sessions as f64) * 100.0
                    } else {
                        0.0
                    },
                    avg_duration_ms: val_f64(&r.avg_dur).max(0.0),
                }
            })
            .collect();

        let events = ev_rows
            .into_iter()
            .map(|r| trackdock_core::GeoPathEventStat {
                event_name: r.event_name,
                count: val_u64(&r.cnt),
                unique_users: val_u64(&r.uniq_users),
            })
            .collect();

        Ok(trackdock_core::GeoPathDetailResult {
            path: target_path,
            bots,
            status_codes,
            engines,
            events,
        })
    }

    async fn query_search_engines(
        &self,
        q: &trackdock_core::SearchEnginesQuery,
    ) -> TrackdockResult<trackdock_core::SearchEnginesResult> {
        q.range.validate()?;
        let pid = escape_ch_str(&q.project_id.to_string());
        let events_e = self.events_from_alias("e");
        let start = q.range.start_ms;
        let end = q.range.end_ms;

        #[derive(Deserialize)]
        struct SessRow {
            ai_engine: String,
            referrer: String,
            utm_source: String,
            channel: String,
            sessions: Value,
            visitors: Value,
            bounces: Value,
            dur_sum: Value,
            dur_cnt: Value,
        }
        #[derive(Deserialize)]
        struct RevRow {
            ai_engine: String,
            referrer: String,
            utm_source: String,
            channel: String,
            cur: String,
            ev_cnt: Value,
            rev_sum: Value,
        }

        let sess_sql = format!(
            "SELECT ai_engine, referrer, utm_source, channel, \
                    toUInt64(count()) AS sessions, \
                    toUInt64(uniqExactIf(if(profile_id != '', profile_id, device_id), if(profile_id != '', profile_id, device_id) != '')) AS visitors, \
                    toUInt64(countIf((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))) AS bounces, \
                    toFloat64(sumIf(duration_ms, duration_ms >= 1000)) AS dur_sum, \
                    toUInt64(countIf(duration_ms >= 1000)) AS dur_cnt \
             FROM sessions FINAL \
             WHERE project_id = toUUID({pid}) AND started_at >= {start} AND started_at < {end} \
               AND (ai_engine != '' OR channel = 'organic_search' OR referrer != '' OR utm_source != '') \
             GROUP BY ai_engine, referrer, utm_source, channel"
        );
        let rev_sql = format!(
            "SELECT s.ai_engine AS ai_engine, s.referrer AS referrer, s.utm_source AS utm_source, s.channel AS channel, \
                    if(trimBoth(ifNull(e.currency, '')) = '', 'XXX', upper(trimBoth(ifNull(e.currency, '')))) AS cur, \
                    toUInt64(count()) AS ev_cnt, \
                    toFloat64(sum(ifNull(e.revenue, 0.0))) AS rev_sum \
             FROM {events_e} \
             INNER JOIN ( \
                 SELECT session_id, ai_engine, referrer, utm_source, channel \
                 FROM sessions FINAL \
                 WHERE project_id = toUUID({pid}) AND started_at >= {start} AND started_at < {end} \
                   AND (ai_engine != '' OR channel = 'organic_search' OR referrer != '' OR utm_source != '') \
             ) AS s ON e.session_id = s.session_id \
             WHERE e.project_id = toUUID({pid}) AND e.session_id != '' \
               AND e.created_at >= {start} AND e.created_at < {end} \
               AND e.revenue IS NOT NULL AND e.revenue > 0 \
             GROUP BY ai_engine, referrer, utm_source, channel, cur"
        );

        let (sess_rows, rev_rows) = tokio::try_join!(
            self.query_json::<SessRow>(&sess_sql),
            self.query_json::<RevRow>(&rev_sql),
        )?;

        let mut asm = trackdock_core::SearchEnginesAssembler::new();
        for r in sess_rows {
            asm.record_sessions(
                &r.ai_engine,
                &r.referrer,
                &r.utm_source,
                &r.channel,
                val_u64(&r.sessions),
                val_u64(&r.visitors),
                val_u64(&r.bounces),
                val_f64(&r.dur_sum),
                val_u64(&r.dur_cnt),
            );
        }
        for r in rev_rows {
            asm.record_revenue(
                &r.ai_engine,
                &r.referrer,
                &r.utm_source,
                &r.channel,
                &r.cur,
                val_f64(&r.rev_sum),
                val_u64(&r.ev_cnt),
            );
        }
        Ok(asm.finish(q.limit))
    }

    async fn list_replay_sessions(
        &self,
        project_id: Uuid,
        range: &DateRange,
        limit: u32,
    ) -> TrackdockResult<Vec<ReplaySessionSummary>> {
        range.validate()?;
        let pid = escape_ch_str(&project_id.to_string());
        #[derive(Deserialize)]
        struct RRow {
            session_id: String,
            profile_id: String,
            min_started_at: Value,
            max_ended_at: Value,
            segment_count: Value,
            event_count: Value,
        }
        // ClickHouse resolves SELECT aliases inside WHERE before table columns; aliasing
        // `min(started_at) AS started_at` triggers Code 184 (ILLEGAL_AGGREGATION) on `WHERE started_at >= ...`.
        let rows = self
            .query_json::<RRow>(&format!(
                "SELECT session_id, any(profile_id) AS profile_id, min(started_at) AS min_started_at, \
                        max(ended_at) AS max_ended_at, count() AS segment_count, sum(event_count) AS event_count \
                 FROM replay_segments FINAL \
                 WHERE project_id = toUUID({pid}) AND started_at >= {} AND started_at < {} \
                 GROUP BY session_id ORDER BY max_ended_at DESC LIMIT {}",
                range.start_ms,
                range.end_ms,
                limit.clamp(1, 100)
            ))
            .await?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let s = val_i64(&r.min_started_at);
                let e = val_i64(&r.max_ended_at);
                ReplaySessionSummary {
                    session_id: r.session_id,
                    profile_id: r.profile_id,
                    started_at_ms: s,
                    ended_at_ms: e,
                    duration_ms: e.saturating_sub(s).max(0) as u64,
                    segment_count: val_u64(&r.segment_count),
                    event_count: val_u64(&r.event_count),
                }
            })
            .collect())
    }

    async fn query_replay_segments(
        &self,
        project_id: Uuid,
        session_id: &str,
    ) -> TrackdockResult<Vec<ReplaySegment>> {
        let mut params = ChParams::new();
        let pid = escape_ch_str(&project_id.to_string());
        let sid = params.bind_str(session_id);
        #[derive(Deserialize)]
        struct SegRow {
            segment_id: String,
            project_id: String,
            session_id: String,
            profile_id: String,
            seq: Value,
            started_at: Value,
            ended_at: Value,
            event_count: Value,
            payload_json: String,
            created_at: Value,
        }
        let rows = self
            .query_json_params::<SegRow>(
                &format!(
                    "SELECT segment_id, project_id, session_id, profile_id, seq, started_at, ended_at, \
                            event_count, payload_json, created_at \
                     FROM replay_segments FINAL \
                     WHERE project_id = toUUID({pid}) AND session_id = {sid} ORDER BY seq ASC, started_at ASC"
                ),
                &params,
            )
            .await?;

        Ok(rows
            .into_iter()
            .filter_map(|r| {
                Some(ReplaySegment {
                    segment_id: Uuid::parse_str(&r.segment_id).ok()?,
                    project_id: Uuid::parse_str(&r.project_id).ok()?,
                    session_id: r.session_id,
                    profile_id: r.profile_id,
                    seq: val_u64(&r.seq) as u32,
                    started_at_ms: val_i64(&r.started_at),
                    ended_at_ms: val_i64(&r.ended_at),
                    event_count: val_u64(&r.event_count) as u32,
                    payload: serde_json::from_str(&r.payload_json).unwrap_or(Value::Array(vec![])),
                    created_at_ms: val_i64(&r.created_at),
                })
            })
            .collect())
    }

    async fn query_ai_observability(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<AiObservabilityResult> {
        range.validate()?;
        let pid = escape_ch_str(&project_id.to_string());
        #[derive(Deserialize)]
        struct ModelRow {
            model: String,
            provider: String,
            calls: Value,
            in_tok: Value,
            out_tok: Value,
            cost: Value,
            avg_lat: Value,
            p95_lat: Value,
            err_rate: Value,
        }
        let rows = self
            .query_json::<ModelRow>(&format!(
                "SELECT \
                    if(JSONExtractString(properties, 'model') = '', 'unknown', JSONExtractString(properties, 'model')) AS model, \
                    if(JSONExtractString(properties, 'provider') = '', 'unknown', JSONExtractString(properties, 'provider')) AS provider, \
                    count() AS calls, \
                    sum(toUInt64OrZero(toString(JSONExtractInt(properties, 'input_tokens')))) AS in_tok, \
                    sum(toUInt64OrZero(toString(JSONExtractInt(properties, 'output_tokens')))) AS out_tok, \
                    sum(JSONExtractFloat(properties, 'cost_usd')) AS cost, \
                    avg(JSONExtractFloat(properties, 'latency_ms')) AS avg_lat, \
                    quantileExact(0.95)(JSONExtractFloat(properties, 'latency_ms')) AS p95_lat, \
                    (countIf(JSONExtractString(properties, 'status') = 'error') / count()) * 100.0 AS err_rate \
                 FROM events FINAL \
                 WHERE project_id = toUUID({pid}) AND name = '$ai_generation' \
                   AND created_at >= {} AND created_at < {} \
                 GROUP BY model, provider ORDER BY calls DESC",
                range.start_ms, range.end_ms
            ))
            .await?;

        let mut total_calls = 0u64;
        let mut total_in = 0u64;
        let mut total_out = 0u64;
        let mut total_cost = 0.0f64;
        let mut weighted_lat = 0.0f64;
        let by_model = rows
            .into_iter()
            .map(|r| {
                let calls = val_u64(&r.calls);
                let avg_lat = val_f64(&r.avg_lat);
                total_calls += calls;
                total_in += val_u64(&r.in_tok);
                total_out += val_u64(&r.out_tok);
                total_cost += val_f64(&r.cost);
                weighted_lat += avg_lat * calls as f64;
                AiModelStat {
                    model: r.model,
                    provider: r.provider,
                    calls,
                    input_tokens: val_u64(&r.in_tok),
                    output_tokens: val_u64(&r.out_tok),
                    total_cost_usd: val_f64(&r.cost),
                    avg_latency_ms: avg_lat,
                    p95_latency_ms: val_f64(&r.p95_lat),
                    error_rate: val_f64(&r.err_rate),
                }
            })
            .collect();

        Ok(AiObservabilityResult {
            total_calls,
            total_input_tokens: total_in,
            total_output_tokens: total_out,
            total_cost_usd: total_cost,
            avg_latency_ms: if total_calls > 0 {
                weighted_lat / total_calls as f64
            } else {
                0.0
            },
            by_model,
        })
    }

    async fn delete_profile_data(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<u64> {
        let mut params = ChParams::new();
        let pid = escape_ch_str(&project_id.to_string());
        let prof = params.bind_str(profile_id);

        #[derive(Deserialize)]
        struct CntRow {
            cnt: Value,
        }
        let deleted_events = self
            .query_json_params::<CntRow>(
                &format!(
                    "SELECT count() AS cnt FROM events FINAL \
                     WHERE project_id = toUUID({pid}) AND ( \
                         profile_id = {prof} OR profile_id = device_id AND device_id IN ( \
                             SELECT device_id FROM identity_map FINAL \
                             WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                         ) \
                     )"
                ),
                &params,
            )
            .await?
            .into_iter()
            .next()
            .map(|r| val_u64(&r.cnt))
            .unwrap_or(0);

        #[derive(Deserialize)]
        struct HourRow {
            hour_ts: Value,
        }
        let affected_hours: Vec<i64> = if deleted_events > 0 {
            self.query_json_params::<HourRow>(
                &format!(
                    "SELECT DISTINCT intDiv(created_at, 3600000) * 3600000 AS hour_ts \
                     FROM events FINAL \
                     WHERE project_id = toUUID({pid}) AND ( \
                         profile_id = {prof} OR profile_id = device_id AND device_id IN ( \
                             SELECT device_id FROM identity_map FINAL \
                             WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                         ) \
                     )"
                ),
                &params,
            )
            .await?
            .into_iter()
            .map(|r| val_i64(&r.hour_ts))
            .collect()
        } else {
            Vec::new()
        };

        let _ = self
            .exec_raw_params(
                &format!(
                    "ALTER TABLE replay_segments DELETE WHERE project_id = toUUID({pid}) AND ( \
                        profile_id = {prof} OR profile_id IN ( \
                            SELECT device_id FROM identity_map FINAL \
                            WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                        ) OR profile_id = '' AND session_id IN ( \
                            SELECT session_id FROM sessions FINAL \
                            WHERE project_id = toUUID({pid}) AND ( \
                                profile_id = {prof} OR profile_id = device_id AND device_id IN ( \
                                    SELECT device_id FROM identity_map FINAL \
                                    WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                                ) \
                            ) \
                        ) \
                     ) SETTINGS mutations_sync = 1"
                ),
                Some(&self.database),
                &params,
                &[],
            )
            .await?;

        for table in ["events", "sessions"] {
            let sql = format!(
                "ALTER TABLE {table} DELETE WHERE project_id = toUUID({pid}) AND ( \
                    profile_id = {prof} OR profile_id = device_id AND device_id IN ( \
                        SELECT device_id FROM identity_map FINAL \
                        WHERE project_id = toUUID({pid}) AND profile_id = {prof} \
                    ) \
                 ) SETTINGS mutations_sync = 1"
            );
            let _ = self
                .exec_raw_params(&sql, Some(&self.database), &params, &[])
                .await?;
        }
        // Keep hourly, overview, and daily dimension rollups consistent for touched slices.
        if !affected_hours.is_empty() {
            let hour_list = affected_hours
                .iter()
                .map(|h| h.to_string())
                .collect::<Vec<_>>()
                .join(", ");
            for table in ["events_hourly_rollup", "events_overview_hourly_rollup"] {
                let _ = self
                    .exec_raw(
                        &format!(
                            "ALTER TABLE {table} DELETE \
                             WHERE project_id = toUUID({pid}) AND hour_ts IN ({hour_list}) \
                             SETTINGS mutations_sync = 1"
                        ),
                        Some(&self.database),
                    )
                    .await?;
            }
            let _ = self
                .exec_raw(
                    &format!(
                        "INSERT INTO events_hourly_rollup \
                         SELECT project_id, intDiv(created_at, 3600000) * 3600000 AS hour_ts, name, \
                                countState(toUInt64(1)), sumState(ifNull(revenue, 0.0)) \
                         FROM events FINAL \
                         WHERE project_id = toUUID({pid}) \
                           AND (intDiv(created_at, 3600000) * 3600000) IN ({hour_list}) \
                         GROUP BY project_id, hour_ts, name"
                    ),
                    Some(&self.database),
                )
                .await?;
            let _ = self
                .exec_raw(
                    &format!(
                        "INSERT INTO events_overview_hourly_rollup \
                         SELECT project_id, intDiv(created_at, 3600000) * 3600000 AS hour_ts, \
                                countState(toUInt64(1)), uniqState(profile_id), \
                                uniqIfState(session_id, toUInt8(session_id != '')), \
                                countIfState(toUInt8(name = 'screen_view')), \
                                sumState(ifNull(revenue, 0.0)) \
                         FROM events FINAL \
                         WHERE project_id = toUUID({pid}) \
                           AND (intDiv(created_at, 3600000) * 3600000) IN ({hour_list}) \
                         GROUP BY project_id, hour_ts"
                    ),
                    Some(&self.database),
                )
                .await?;
            let mut days: Vec<i64> = affected_hours
                .iter()
                .map(|h| (h / 86_400_000) * 86_400_000)
                .collect();
            days.sort_unstable();
            days.dedup();
            let day_list = days
                .iter()
                .map(|d| d.to_string())
                .collect::<Vec<_>>()
                .join(", ");
            let _ = self
                .exec_raw(
                    &format!(
                        "ALTER TABLE events_daily_dim_rollup DELETE \
                         WHERE project_id = toUUID({pid}) AND day_ts IN ({day_list}) \
                         SETTINGS mutations_sync = 1"
                    ),
                    Some(&self.database),
                )
                .await?;
            let _ = self
                .exec_raw(
                    &format!(
                        "INSERT INTO events_daily_dim_rollup \
                         SELECT project_id, intDiv(created_at, 86400000) * 86400000 AS day_ts, \
                                dim.1 AS dim_key, dim.2 AS dim_val, \
                                countState(toUInt64(1)), sumState(ifNull(revenue, 0.0)) \
                         FROM events FINAL \
                         ARRAY JOIN [ \
                            ('path', path), ('referrer', referrer), ('channel', channel), \
                            ('ai_engine', ai_engine), ('country', country), ('browser', browser), \
                            ('os', os), ('device', device) \
                         ] AS dim \
                         WHERE project_id = toUUID({pid}) \
                           AND (intDiv(created_at, 86400000) * 86400000) IN ({day_list}) \
                           AND dim.2 != '' \
                         GROUP BY project_id, day_ts, dim_key, dim_val"
                    ),
                    Some(&self.database),
                )
                .await?;
        }
        for table in [
            "profiles",
            "profile_counters",
            "counter_operations",
            "identity_map",
        ] {
            let sql = format!(
                "ALTER TABLE {table} DELETE WHERE project_id = toUUID({pid}) AND profile_id = {prof} SETTINGS mutations_sync = 1"
            );
            let _ = self
                .exec_raw_params(&sql, Some(&self.database), &params, &[])
                .await?;
        }
        Ok(deleted_events)
    }

    async fn delete_project_data(&self, project_id: Uuid) -> TrackdockResult<u64> {
        let pid = escape_ch_str(&project_id.to_string());
        for table in [
            "events",
            "events_hourly_rollup",
            "events_overview_hourly_rollup",
            "events_daily_dim_rollup",
            "sessions",
            "profiles",
            "profile_counters",
            "counter_operations",
            "identity_map",
            "ai_crawler_hits",
            "replay_segments",
        ] {
            let sql = format!(
                "ALTER TABLE {table} DELETE WHERE project_id = toUUID({pid}) SETTINGS mutations_sync = 1"
            );
            let _ = self.exec_raw(&sql, Some(&self.database)).await?;
        }
        Ok(0)
    }

    async fn run_maintenance(&self, days: u32) -> TrackdockResult<MaintenanceStats> {
        self.maintain(None, days).await
    }

    async fn run_project_maintenance(
        &self,
        project: Uuid,
        days: u32,
    ) -> TrackdockResult<MaintenanceStats> {
        self.maintain(Some(project), days).await
    }

    async fn alias_page(
        &self,
        project_id: Uuid,
        after: &str,
        profile: Option<&str>,
    ) -> TrackdockResult<Vec<ProfileMutation>> {
        let mut params = ChParams::new();
        let cursor = params.bind_str(after);
        let filter = profile.map(|id| format!(" AND profile_id = {}", params.bind_str(id))).unwrap_or_default();
        #[derive(Deserialize)]
        struct AliasRow {
            device_id: String,
            profile_id: String,
            updated_at: Value,
        }
        let rows=self.query_json_params::<AliasRow>(&format!("SELECT device_id,profile_id,updated_at FROM identity_map FINAL WHERE project_id=toUUID('{project_id}') AND device_id>{cursor}{filter} ORDER BY device_id LIMIT 200"), &params).await?;
        Ok(rows
            .into_iter()
            .map(|r| ProfileMutation::Alias {
                project_id,
                device_id: r.device_id,
                profile_id: r.profile_id,
                updated_at_ms: val_i64(&r.updated_at),
            })
            .collect())
    }

    async fn session_page(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<SessionDelta>> {
        range.validate()?;
        let mut params = ChParams::new();
        let cursor = params.bind_str(after);
        self.query_json_params(
            &format!(
                "SELECT project_id, session_id, profile_id, device_id, started_at AS started_at_ms, ended_at AS ended_at_ms, \
                    duration_ms, event_count, pageview_count, entry_path, exit_path, referrer, channel, \
                    ai_engine, utm_source, utm_medium, utm_campaign, country, device, browser, os, updated_at AS updated_at_ms \
                 FROM sessions FINAL WHERE project_id = toUUID('{project}') AND started_at >= {} \
                 AND started_at < {} AND session_id > {cursor} ORDER BY session_id LIMIT 200 \
                 SETTINGS output_format_json_quote_64bit_integers = 0",
                range.start_ms, range.end_ms
            ),
            &params,
        )
        .await
    }

    async fn replay_session_ids(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<String>> {
        range.validate()?;
        let mut params = ChParams::new();
        let cursor = params.bind_str(after);
        #[derive(Deserialize)]
        struct Session {
            session_id: String,
        }
        let rows = self.query_json_params::<Session>(&format!(
            "SELECT DISTINCT session_id FROM replay_segments FINAL WHERE project_id = toUUID('{project}') AND started_at >= {} AND started_at < {} AND session_id > {cursor} ORDER BY session_id LIMIT 100",
            range.start_ms, range.end_ms), &params).await?;
        Ok(rows.into_iter().map(|r| r.session_id).collect())
    }

    fn engine_name(&self) -> &'static str {
        "clickhouse"
    }
}

#[derive(Deserialize)]
struct ChEventRow {
    event_id: String,
    project_id: String,
    name: String,
    source: String,
    profile_id: String,
    device_id: String,
    session_id: String,
    created_at: Value,
    path: String,
    origin: String,
    referrer: String,
    channel: String,
    ai_engine: String,
    utm_source: String,
    utm_medium: String,
    utm_campaign: String,
    country: String,
    region: String,
    city: String,
    #[serde(default)]
    asn: String,
    #[serde(default)]
    network_provider: String,
    device: String,
    browser: String,
    os: String,
    revenue: Option<f64>,
    currency: Option<String>,
    properties: String,
}

impl ChEventRow {
    fn into_event(self) -> TrackdockResult<EnrichedEvent> {
        let source = match self.source.as_str() {
            "mobile" => EventSource::Mobile,
            "desktop" => EventSource::Desktop,
            "server" => EventSource::Server,
            "webhook" => EventSource::Webhook,
            _ => EventSource::Web,
        };
        Ok(EnrichedEvent {
            event_id: Uuid::parse_str(&self.event_id)
                .map_err(|e| TrackdockError::Storage(format!("bad event_id: {e}")))?,
            project_id: Uuid::parse_str(&self.project_id)
                .map_err(|e| TrackdockError::Storage(format!("bad project_id: {e}")))?,
            name: self.name,
            source,
            profile_id: self.profile_id,
            device_id: self.device_id,
            session_id: self.session_id,
            created_at_ms: val_i64(&self.created_at),
            path: self.path,
            origin: self.origin,
            referrer: self.referrer,
            channel: self.channel,
            ai_engine: self.ai_engine,
            utm_source: self.utm_source,
            utm_medium: self.utm_medium,
            utm_campaign: self.utm_campaign,
            country: self.country,
            region: self.region,
            city: self.city,
            asn: self.asn,
            network_provider: self.network_provider,
            device: self.device,
            browser: self.browser,
            os: self.os,
            revenue: self.revenue,
            currency: self.currency,
            properties: serde_json::from_str(&self.properties)
                .unwrap_or(Value::Object(Default::default())),
        })
    }
}

fn val_i64(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
        .or_else(|| v.as_f64().map(|f| f as i64))
        .unwrap_or(0)
}

fn val_u64(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        .or_else(|| v.as_i64().map(|i| i.max(0) as u64))
        .unwrap_or(0)
}

fn val_f64(v: &Value) -> f64 {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
        .unwrap_or(0.0)
}

fn percent_decode_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex_pair = &input[i + 1..i + 3];
            if let Ok(b) = u8::from_str_radix(hex_pair, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn evaluate_user_funnel(
    events: &[(i64, i64)],
    step_count: usize,
    window_ms: i64,
    order: FunnelOrder,
) -> usize {
    let mut best_level = 0usize;
    match order {
        FunnelOrder::Loose => {
            let mut latest_start: Vec<Option<i64>> = vec![None; step_count];
            for &(ts, mask) in events {
                for k in (1..step_count).rev() {
                    if (mask & (1_i64 << k)) != 0 {
                        if let Some(start_ts) = latest_start[k - 1] {
                            if ts - start_ts <= window_ms {
                                let prev = latest_start[k].unwrap_or(i64::MIN);
                                if start_ts > prev {
                                    latest_start[k] = Some(start_ts);
                                }
                                best_level = best_level.max(k + 1);
                            }
                        }
                    }
                }
                if (mask & 1) != 0 {
                    latest_start[0] = Some(ts);
                    best_level = best_level.max(1);
                }
            }
        }
        FunnelOrder::Strict => {
            let mut active_step: Option<(usize, i64)> = None;
            for &(ts, mask) in events {
                if let Some((prev_k, start_ts)) = active_step {
                    let next_k = prev_k + 1;
                    if next_k < step_count
                        && (mask & (1_i64 << next_k)) != 0
                        && ts - start_ts <= window_ms
                    {
                        active_step = Some((next_k, start_ts));
                        best_level = best_level.max(next_k + 1);
                        continue;
                    }
                }
                if (mask & 1) != 0 {
                    active_step = Some((0, ts));
                    best_level = best_level.max(1);
                } else {
                    active_step = None;
                }
            }
        }
    }
    best_level
}

fn full_day_bounds(start_ms: i64, end_ms: i64) -> (i64, i64) {
    const DAY_MS: i64 = 86_400_000;
    let first_full = if start_ms >= 0 {
        ((start_ms + DAY_MS - 1) / DAY_MS) * DAY_MS
    } else {
        (start_ms / DAY_MS) * DAY_MS
    };
    let last_full = (end_ms / DAY_MS) * DAY_MS;
    (first_full, last_full)
}

fn daily_rollup_dim_key(field: &FieldRef) -> Option<&'static str> {
    match field {
        FieldRef::Column(StandardColumn::Path) => Some("path"),
        FieldRef::Column(StandardColumn::Referrer) => Some("referrer"),
        FieldRef::Column(StandardColumn::Channel) => Some("channel"),
        FieldRef::Column(StandardColumn::AiEngine) => Some("ai_engine"),
        FieldRef::Column(StandardColumn::Country) => Some("country"),
        FieldRef::Column(StandardColumn::Browser) => Some("browser"),
        FieldRef::Column(StandardColumn::Os) => Some("os"),
        FieldRef::Column(StandardColumn::Device) => Some("device"),
        _ => None,
    }
}

fn full_hour_bounds(start_ms: i64, end_ms: i64) -> (i64, i64) {
    const HOUR_MS: i64 = 3_600_000;
    let first_full = if start_ms >= 0 {
        ((start_ms + HOUR_MS - 1) / HOUR_MS) * HOUR_MS
    } else {
        (start_ms / HOUR_MS) * HOUR_MS
    };
    let last_full = (end_ms / HOUR_MS) * HOUR_MS;
    (first_full, last_full)
}

/// Returns true only when the query needs resolved `profile_id` stitching via `identity_map`.
/// Pruning this join on Count/Sum/Avg/Min/Max/P95/UniqueSessions eliminates an expensive
/// cross-table join on every long-range trend and breakdown query.
fn needs_identity_join(
    agg: MetricAgg,
    filters: &[FilterRule],
    breakdown: Option<&FieldRef>,
) -> bool {
    if matches!(agg, MetricAgg::UniqueUsers | MetricAgg::EventsPerUser) {
        return true;
    }
    if matches!(breakdown, Some(FieldRef::Column(StandardColumn::ProfileId))) {
        return true;
    }
    filters
        .iter()
        .any(|f| matches!(f.field, FieldRef::Column(StandardColumn::ProfileId)))
}

#[cfg(test)]
mod tests {
    use trackdock_core::TimeBucket;
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut buf = Vec::new();
        loop {
            assert!(socket.read_buf(&mut buf).await.unwrap() > 0 && buf.len() <= 65536);
            if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
                let size: usize = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .unwrap()
                    .trim()
                    .parse()
                    .unwrap();
                if buf.len() >= end + 4 + size {
                    return String::from_utf8(buf).unwrap();
                }
            }
        }
    }

    use trackdock_core::{FunnelStep, SeriesSpec};

    async fn spawn_mock_ch(response_body: &'static str) -> (std::net::SocketAddr, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_request(&mut sock).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                response_body.len(),
                response_body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            req
        });
        (addr, handle)
    }

    #[test]
    fn prunes_identity_join_when_profile_id_not_referenced() {
        assert!(!needs_identity_join(MetricAgg::Count, &[], None));
        assert!(!needs_identity_join(
            MetricAgg::Sum,
            &[],
            Some(&FieldRef::Column(StandardColumn::Country))
        ));
        assert!(needs_identity_join(MetricAgg::UniqueUsers, &[], None));
        assert!(needs_identity_join(MetricAgg::EventsPerUser, &[], None));
        assert!(needs_identity_join(
            MetricAgg::Count,
            &[],
            Some(&FieldRef::Column(StandardColumn::ProfileId))
        ));
    }

    #[tokio::test]
    async fn trend_query_uses_hourly_rollup_and_read_guardrails() {
        let (addr, mock) = spawn_mock_ch(
            r#"{"data":[{"bucket_ms":"1760054400000","bval":"","val":120}]}"#,
        )
        .await;
        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock"))
            .unwrap()
            .with_select_final(false);
        let start = 1_760_054_400_000_i64; // exact day/hour boundary
        let end = start + 90 * 86_400_000; // 90d span -> auto-coarsens Hour to Day
        let res = store
            .query_trends(&TrendQuery {
                project_id: Uuid::now_v7(),
                range: DateRange {
                    start_ms: start,
                    end_ms: end,
                    timezone: "UTC".into(),
                },
                bucket: TimeBucket::Hour,
                series: vec![SeriesSpec {
                    id: "s1".into(),
                    event_name: Some("screen_view".into()),
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![],
                }],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await
            .unwrap();

        let req = mock.await.unwrap();
        assert!(req.contains("events_hourly_rollup"), "expected rollup fast-path SQL: {req}");
        assert!(req.contains("countMerge(count_state)"), "expected AggregatingMergeTree merge: {req}");
        assert!(!req.contains("identity_map"), "must prune identity_map join on Count trend");
        assert!(req.contains("max_execution_time="), "missing max_execution_time guardrail");
        assert!(req.contains("max_memory_usage="), "missing max_memory_usage guardrail");
        assert!(
            req.contains("do_not_merge_across_partitions_select_final=1"),
            "missing parallel-FINAL guardrail"
        );
        assert_eq!(res.series[0].points.len(), 90, "90d Hour query must coarsen to 90 daily buckets");
        assert_eq!(res.series[0].points[0].value, 120.0);
    }

    #[tokio::test]
    async fn loose_funnel_pushes_down_to_clickhouse_window_funnel() {
        let (addr, mock) = spawn_mock_ch(r#"{"data":[{"s1":"50","s2":"20","s3":"10"}]}"#).await;
        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock")).unwrap();
        let res = store
            .query_funnel(&FunnelQuery {
                project_id: Uuid::now_v7(),
                range: DateRange {
                    start_ms: 1_760_000_000_000,
                    end_ms: 1_765_000_000_000,
                    timezone: "UTC".into(),
                },
                steps: vec![
                    FunnelStep {
                        label: "View".into(),
                        event_name: "screen_view".into(),
                        filters: vec![],
                    },
                    FunnelStep {
                        label: "Signup".into(),
                        event_name: "signup".into(),
                        filters: vec![],
                    },
                    FunnelStep {
                        label: "Paid".into(),
                        event_name: "purchase".into(),
                        filters: vec![],
                    },
                ],
                window_seconds: 3600,
                order: FunnelOrder::Loose,
                breakdown: None,
            })
            .await
            .unwrap();

        let req = mock.await.unwrap();
        assert!(req.contains("windowFunnel(3600000)"), "expected native ms windowFunnel SQL: {req}");
        assert!(req.contains("toUInt64(greatest(events.created_at, 0))"), "must pass UInt64 timestamp to windowFunnel");
        assert!(req.contains("countIf(level >= 3)"), "expected aggregated funnel counts in DB");
        assert_eq!(res.steps.len(), 3);
        assert_eq!(res.steps[0].users, 50);
        assert_eq!(res.steps[1].users, 20);
        assert_eq!(res.steps[2].users, 10);
        assert!((res.steps[2].conversion_rate - 20.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn retention_pushes_down_cohort_matrix_aggregation_to_clickhouse() {
        let day0 = 1_760_054_400_000_i64;
        let (addr, mock) = spawn_mock_ch(
            r#"{"data":[{"cohort_ms":"1760054400000","offset":"0","users":"40"},{"cohort_ms":"1760054400000","offset":"1","users":"15"}]}"#,
        )
        .await;
        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock")).unwrap();
        let res = store
            .query_retention(&RetentionQuery {
                project_id: Uuid::now_v7(),
                range: DateRange {
                    start_ms: day0,
                    end_ms: day0 + 7 * 86_400_000,
                    timezone: "UTC".into(),
                },
                start_event: FunnelStep {
                    label: "Signup".into(),
                    event_name: "signup".into(),
                    filters: vec![],
                },
                return_event: None,
                period: TimeBucket::Day,
                periods: 4,
            })
            .await
            .unwrap();

        let req = mock.await.unwrap();
        assert!(req.contains("WITH cohorts AS"), "expected in-DB retention CTE: {req}");
        assert!(req.contains("GROUP BY cohort_ms, offset"), "expected in-DB cohort matrix aggregation");
        assert_eq!(res.cohorts.len(), 1);
        assert_eq!(res.cohorts[0].cohort_size, 40);
        assert_eq!(res.cohorts[0].retained, vec![40, 15, 0, 0]);
    }

    #[test]
    fn parses_clickhouse_scheme_and_database() {
        let store = ClickHouseStore::from_url("clickhouse://admin:s%40cr%3At%2F1@127.0.0.1:8123/analytics").unwrap();
        assert_eq!(store.endpoint, "http://127.0.0.1:8123");
        assert_eq!(store.database, "analytics");
        assert_eq!(store.username.as_deref(), Some("admin"));
        assert_eq!(store.password.as_deref(), Some("s@cr:t/1"));
    }

    #[tokio::test]
    async fn sends_json_each_row_insert_over_http_wire_protocol() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let mock = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let req = read_request(&mut sock).await;
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
            req
        });

        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock")).unwrap();
        store
            .insert_events(
                &[EnrichedEvent {
                    event_id: Uuid::now_v7(),
                    project_id: Uuid::now_v7(),
                    name: "signup_completed".into(),
                    source: EventSource::Web,
                    profile_id: "synth_p1".into(),
                    device_id: "synth_d1".into(),
                    session_id: "sess_1".into(),
                    created_at_ms: 1_766_200_000_000,
                    path: "/signup".into(),
                    origin: String::new(),
                    referrer: String::new(),
                    channel: "ai_search".into(),
                    ai_engine: "chatgpt".into(),
                    utm_source: String::new(),
                    utm_medium: String::new(),
                    utm_campaign: String::new(),
                    country: "US".into(),
                    region: String::new(),
                    city: String::new(),
                    asn: String::new(),
                    network_provider: String::new(),
                    device: "desktop".into(),
                    browser: "Chrome".into(),
                    os: "macOS".into(),
                    revenue: Some(49.0),
                    currency: Some("USD".into()),
                    properties: json!({ "plan": "pro" }),
                }],
                true,
            )
            .await
            .unwrap();

        let received = mock.await.unwrap();
        assert!(received.contains("INSERT+INTO+events+FORMAT+JSONEachRow") || received.contains("INSERT%20INTO%20events%20FORMAT%20JSONEachRow"));
        assert!(received.contains("signup_completed"));
    }

    #[tokio::test]
    async fn long_range_overview_uses_overview_mv_and_breakdown_uses_daily_dim_rollup() {
        // Spawn a 2-request mock ClickHouse server for parallel events + sessions Overview queries.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock = tokio::spawn(async move {
            let mut reqs = Vec::new();
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_request(&mut sock).await;
                let body = if req.contains("events_overview_hourly_rollup") {
                    r#"{"data":[{"total_events":"1000","unique_visitors":"250","total_sessions":"300","pageviews":"600","revenue_by_currency":[["USD",1234.5]]}]}"#
                } else {
                    r#"{"data":[{"sess_cnt":"300","avg_dur":45000.0,"bounced":"90"}]}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                reqs.push(req);
            }
            reqs
        });

        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock"))
            .unwrap()
            .with_select_final(false);
        let start = 1_760_054_400_000_i64; // exact hour/day boundary
        let end = start + 90 * 86_400_000;
        let metrics = store
            .query_metrics(&MetricsQuery {
                project_id: Uuid::now_v7(),
                range: DateRange {
                    start_ms: start,
                    end_ms: end,
                    timezone: "UTC".into(),
                },
                filters: vec![],
                compare_previous: false,
            })
            .await
            .unwrap();
        let reqs = mock.await.unwrap();
        assert!(
            reqs.iter().any(|r| r.contains("events_overview_hourly_rollup") && r.contains("uniqMerge(uv_state)")),
            "90d unfiltered Overview must read events_overview_hourly_rollup: {reqs:?}"
        );
        assert_eq!(metrics.total_events, 1000);
        assert_eq!(metrics.unique_visitors, 250);
        assert_eq!(metrics.pageviews, 600);
        assert!((metrics.bounce_rate - 30.0).abs() < 1e-6);

        // Now verify daily dimension rollup fast-path for Country breakdown
        let (addr2, mock2) =
            spawn_mock_ch(r#"{"data":[{"k":"US","val":800},{"k":"JP","val":200}]}"#).await;
        let store2 = ClickHouseStore::from_url(&format!("http://{addr2}/trackdock"))
            .unwrap()
            .with_select_final(false)
            .with_native_json(true);
        let bd = store2
            .query_breakdown(&BreakdownQuery {
                project_id: Uuid::now_v7(),
                range: DateRange {
                    start_ms: start,
                    end_ms: end,
                    timezone: "UTC".into(),
                },
                event_name: None,
                dimension: FieldRef::Column(StandardColumn::Country),
                agg: MetricAgg::Count,
                agg_field: None,
                filters: vec![],
                limit: 10,
            })
            .await
            .unwrap();
        let req2 = mock2.await.unwrap();
        assert!(req2.contains("events_daily_dim_rollup"), "expected daily dim rollup SQL: {req2}");
        assert!(req2.contains("countMerge(count_state)"));
        assert_eq!(bd.rows[0].key, "US");
        assert_eq!(bd.rows[0].value, 800.0);

        // Verify `with_select_final(false)` + `with_native_json(true)` on custom prop breakdown
        let (addr3, mock3) = spawn_mock_ch(r#"{"data":[{"k":"pro","val":42}]}"#).await;
        let store3 = ClickHouseStore::from_url(&format!("http://{addr3}/trackdock"))
            .unwrap()
            .with_select_final(false)
            .with_native_json(true);
        let bd_prop = store3
            .query_breakdown(&BreakdownQuery {
                project_id: Uuid::now_v7(),
                range: DateRange {
                    start_ms: start,
                    end_ms: end,
                    timezone: "UTC".into(),
                },
                event_name: Some("purchase".into()),
                dimension: FieldRef::Prop("billing-tier.plan".into()),
                agg: MetricAgg::UniqueUsers,
                agg_field: None,
                filters: vec![],
                limit: 10,
            })
            .await
            .unwrap();
        let req3 = mock3.await.unwrap();
        assert!(!req3.contains("FROM events FINAL"), "select_final=false must omit FINAL: {req3}");
        assert!(req3.contains("properties.`billing-tier`.`plan`"), "native_json=true must use subcolumn: {req3}");
        assert!(req3.contains("toFloat64(uniq("), ">30d span must use HyperLogLog++ uniq(): {req3}");
        assert_eq!(bd_prop.rows[0].key, "pro");
    }

    #[tokio::test]
    async fn geo_pages_path_detail_and_search_engines_place_alias_before_final() {
        // query_geo_pages (5 queries) + query_geo_path_detail (4 queries) + query_search_engines (2 queries) = 11 queries.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock = tokio::spawn(async move {
            let mut reqs = Vec::new();
            for _ in 0..11 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_request(&mut sock).await;
                let body = r#"{"data":[]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                reqs.push(req);
            }
            reqs
        });

        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock"))
            .unwrap()
            .with_select_final(true);
        let project_id = Uuid::now_v7();
        let range = DateRange {
            start_ms: 1_766_000_000_000,
            end_ms: 1_766_086_400_000,
            timezone: "UTC".into(),
        };

        store
            .query_geo_pages(&trackdock_core::GeoPagesQuery {
                project_id,
                range: range.clone(),
                limit: 20,
            })
            .await
            .unwrap();
        store
            .query_geo_path_detail(&trackdock_core::GeoPathDetailQuery {
                project_id,
                range: range.clone(),
                path: "/pricing".into(),
            })
            .await
            .unwrap();
        store
            .query_search_engines(&trackdock_core::SearchEnginesQuery {
                project_id,
                range,
                limit: 20,
            })
            .await
            .unwrap();

        let reqs = mock.await.unwrap();
        let joined_reqs: Vec<&String> = reqs.iter().filter(|r| r.contains("INNER JOIN")).collect();
        assert_eq!(joined_reqs.len(), 3, "expected 3 JOIN queries across GEO endpoints");
        for sql in joined_reqs {
            assert!(
                !sql.contains("FROM events FINAL AS e"),
                "ClickHouse rejects `FROM events FINAL AS e`: {sql}"
            );
            assert!(
                sql.contains("FROM events AS e FINAL"),
                "ClickHouse requires alias before FINAL (`FROM events AS e FINAL`): {sql}"
            );
        }
    }

    #[tokio::test]
    async fn has_project_events_uses_parameterized_project_uuid_filter() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock = tokio::spawn(async move {
            let mut reqs = Vec::new();
            for body in [r#"{"data":[]}"#, r#"{"data":[{"1":1}]}"#] {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_request(&mut sock).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                reqs.push(req);
            }
            reqs
        });

        let store = ClickHouseStore::from_url(&format!("http://{addr}/trackdock")).unwrap();
        let project_id = Uuid::now_v7();
        assert!(!store.has_project_events(project_id).await.unwrap());
        assert!(store.has_project_events(project_id).await.unwrap());

        let reqs = mock.await.unwrap();
        for req in reqs {
            assert!(
                req.contains("WHERE project_id = toUUID({p0:String}) LIMIT 1"),
                "expected parameterized UUID filter: {req}"
            );
            assert!(
                req.contains(&format!("param_p0={project_id}")),
                "expected project_id query param: {req}"
            );
        }
    }
}
