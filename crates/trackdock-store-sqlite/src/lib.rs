mod compiler;
mod meta;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};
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
use trackdock_meta_orm::SeaOrmMetadataStore;
use uuid::Uuid;

use crate::compiler::{
    agg_sql_expr, field_num_expr, field_text_expr, push_filters, push_single_filter,
    RESOLVED_PROFILE_EXPR,
};

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("../../migrations/sqlite");

/// L0 zero-dependency SQLite store implementing both `MetadataStore` and `EventStore`.
/// Uses a dedicated single-writer pool (`max_connections = 1`) paired with a multi-reader pool
/// under WAL mode to prevent `SQLITE_BUSY` lock contention.
#[derive(Clone)]
pub struct SqliteStore {
    pub(crate) write_pool: SqlitePool,
    pub(crate) read_pool: SqlitePool,
    pub(crate) meta_orm: SeaOrmMetadataStore,
}

impl SqliteStore {
    async fn maintain(
        &self,
        project: Option<Uuid>,
        retention_days: u32,
    ) -> TrackdockResult<MaintenanceStats> {
        let project = project.map(|id| id.to_string());
        let cutoff = Utc::now().timestamp_millis() - (retention_days as i64) * 86_400_000;
        let mut deleted_events = 0;
        // Bound individual SQLite write locks while draining the entire expired backlog.
        for (index, statement) in [
            "DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE (?2 IS NULL OR project_id = ?2) AND created_at < ?1 LIMIT 10000)",
            "DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE (?2 IS NULL OR project_id = ?2) AND ended_at < ?1 LIMIT 10000)",
            "DELETE FROM ai_crawler_hits WHERE rowid IN (SELECT rowid FROM ai_crawler_hits WHERE (?2 IS NULL OR project_id = ?2) AND created_at < ?1 LIMIT 10000)",
            "DELETE FROM replay_segments WHERE rowid IN (SELECT rowid FROM replay_segments WHERE (?2 IS NULL OR project_id = ?2) AND started_at < ?1 LIMIT 10000)"
        ].iter().enumerate() {
            loop {
                let affected = sqlx::query(statement)
                    .bind(cutoff)
                    .bind(&project)
                    .execute(&self.write_pool)
                    .await
                    .map_err(map_sqlx)?
                    .rows_affected();
                if index == 0 {
                    deleted_events += affected;
                }
                if affected < 10000 {
                    break;
                }
            }
        }
        let _ = sqlx::query("DELETE FROM events_hourly_rollup WHERE (?2 IS NULL OR project_id = ?2) AND hour_ts < ?1")
            .bind((cutoff / 3_600_000) * 3_600_000)
            .bind(&project)
            .execute(&self.write_pool)
            .await.map_err(map_sqlx)?;
        let _ = sqlx::query("DELETE FROM events_daily_dim_rollup WHERE (?2 IS NULL OR project_id = ?2) AND day_ts < ?1")
            .bind((cutoff / 86_400_000) * 86_400_000)
            .bind(&project)
            .execute(&self.write_pool)
            .await.map_err(map_sqlx)?;

        let _ = sqlx::query("PRAGMA incremental_vacuum(1000)")
            .execute(&self.write_pool)
            .await
            .map_err(map_sqlx)?;

        Ok(MaintenanceStats {
            deleted_events,
            dropped_partitions: 0,
        })
    }

    pub async fn open_file(path: &Path) -> TrackdockResult<Self> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| TrackdockError::Storage(format!("create sqlite dir: {e}")))?;
            }
        }

        let write_opts = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_millis(5000))
            .foreign_keys(true)
            .pragma("temp_store", "MEMORY")
            .pragma("cache_size", "-64000")
            .pragma("auto_vacuum", "INCREMENTAL");

        let write_pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(write_opts)
            .await
            .map_err(map_sqlx)?;

        MIGRATOR.run(&write_pool).await.map_err(map_migrate)?;
        backfill_sqlite_hourly_rollup_if_empty(&write_pool).await?;
        backfill_sqlite_daily_dim_rollup_if_empty(&write_pool).await?;

        // Do not apply header-mutating pragmas (journal_mode, auto_vacuum, create_if_missing)
        // on read-only connections, otherwise SQLite fails with SQLITE_READONLY (code 8).
        let read_opts = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .busy_timeout(Duration::from_millis(5000))
            .pragma("temp_store", "MEMORY")
            .pragma("cache_size", "-64000")
            .pragma("query_only", "ON");

        let read_pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(read_opts)
            .await
            .map_err(map_sqlx)?;

        info!(path = %path.display(), "initialized L0 SQLite store (WAL + separated write/read pools + SeaORM metadata)");
        let meta_orm = SeaOrmMetadataStore::from_sqlite_pools(write_pool.clone(), read_pool.clone());
        Ok(Self {
            write_pool,
            read_pool,
            meta_orm,
        })
    }

    pub async fn open_in_memory() -> TrackdockResult<Self> {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")
            .map_err(map_sqlx)?
            .foreign_keys(true);

        // In-memory SQLite databases are connection-scoped, so share a single pool in tests.
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .map_err(map_sqlx)?;

        MIGRATOR.run(&pool).await.map_err(map_migrate)?;
        backfill_sqlite_hourly_rollup_if_empty(&pool).await?;
        backfill_sqlite_daily_dim_rollup_if_empty(&pool).await?;
        let meta_orm = SeaOrmMetadataStore::from_sqlite_pools(pool.clone(), pool.clone());
        Ok(Self {
            write_pool: pool.clone(),
            read_pool: pool,
            meta_orm,
        })
    }

    /// Creates a consistent online backup snapshot using SQLite `VACUUM INTO`.
    pub async fn backup_to(&self, dest: &Path) -> TrackdockResult<()> {
        let dest_str = dest
            .to_str()
            .ok_or_else(|| TrackdockError::InvalidInput("non-UTF-8 backup destination path".into()))?;
        sqlx::query("VACUUM INTO ?1")
            .bind(dest_str)
            .execute(&self.write_pool)
            .await
            .map_err(map_sqlx)?;
        Ok(())
    }

    async fn query_metrics_window(
        &self,
        project_id: Uuid,
        range: &DateRange,
        filters: &[FilterRule],
    ) -> TrackdockResult<MetricsResult> {
        let pid = project_id.to_string();

        let mut qb = QueryBuilder::<Sqlite>::new(format!(
            "SELECT \
                COUNT(*) AS total_events, \
                COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) AS unique_visitors, \
                COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions, \
                SUM(CASE WHEN name = 'screen_view' THEN 1 ELSE 0 END) AS pageviews \
             FROM events WHERE project_id = "
        ));
        qb.push_bind(&pid);
        qb.push(" AND created_at >= ");
        qb.push_bind(range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(range.end_ms);
        push_filters(&mut qb, filters)?;

        let mut revenue_qb=QueryBuilder::<Sqlite>::new(
            "SELECT COALESCE(NULLIF(currency,''),'XXX') AS unit, SUM(revenue) AS amount FROM events WHERE project_id = ");
        revenue_qb
            .push_bind(&pid)
            .push(" AND created_at >= ")
            .push_bind(range.start_ms)
            .push(" AND created_at < ")
            .push_bind(range.end_ms)
            .push(" AND revenue IS NOT NULL");
        push_filters(&mut revenue_qb, filters)?;
        revenue_qb.push(" GROUP BY COALESCE(NULLIF(currency,''),'XXX')");

        let mut sess_qb = QueryBuilder::<Sqlite>::new(
            "SELECT \
                COUNT(*) AS sess_cnt, \
                COALESCE(AVG(CASE WHEN duration_ms >= 1000 THEN duration_ms END), 0.0) AS avg_dur, \
                COALESCE(SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END), 0) AS bounced \
             FROM sessions WHERE project_id = ",
        );
        sess_qb.push_bind(&pid);
        sess_qb.push(" AND started_at >= ");
        sess_qb.push_bind(range.start_ms);
        sess_qb.push(" AND started_at < ");
        sess_qb.push_bind(range.end_ms);

        if !filters.is_empty() {
            sess_qb.push(
                " AND session_id IN (SELECT DISTINCT session_id FROM events WHERE project_id = ",
            );
            sess_qb.push_bind(&pid);
            sess_qb.push(" AND created_at >= ");
            sess_qb.push_bind(range.start_ms);
            sess_qb.push(" AND created_at < ");
            sess_qb.push_bind(range.end_ms);
            sess_qb.push(" AND session_id != ''");
            push_filters(&mut sess_qb, filters)?;
            sess_qb.push(")");
        }

        let (revenue_rows, row, session_row) = tokio::try_join!(
            async {
                revenue_qb
                    .build()
                    .fetch_all(&self.read_pool)
                    .await
                    .map_err(map_sqlx)
            },
            async {
                qb.build()
                    .fetch_one(&self.read_pool)
                    .await
                    .map_err(map_sqlx)
            },
            async {
                sess_qb
                    .build()
                    .fetch_one(&self.read_pool)
                    .await
                    .map_err(map_sqlx)
            }
        )?;

        let sess_cnt = session_row.get::<i64, _>("sess_cnt");
        let bounced = session_row.get::<i64, _>("bounced");
        let bounce_rate = if sess_cnt > 0 {
            (bounced as f64 / sess_cnt as f64) * 100.0
        } else {
            0.0
        };

        let revenue_by_currency: std::collections::BTreeMap<String, f64> = revenue_rows
            .into_iter()
            .map(|r| (r.get("unit"), r.get("amount")))
            .collect();
        Ok(MetricsResult {
            total_events: row.get::<i64, _>("total_events") as u64,
            unique_visitors: row.get::<i64, _>("unique_visitors") as u64,
            total_sessions: row.get::<i64, _>("total_sessions") as u64,
            pageviews: row.get::<Option<i64>, _>("pageviews").unwrap_or(0) as u64,
            bounce_rate,
            avg_session_duration_ms: session_row.get::<f64, _>("avg_dur"),
            total_revenue: if revenue_by_currency.len() == 1 {
                revenue_by_currency.values().sum()
            } else {
                0.0
            },
            revenue_by_currency,
            previous: None,
        })
    }
}

#[async_trait]
impl EventStore for SqliteStore {
    async fn has_events(&self) -> TrackdockResult<bool> {
        Ok(sqlx::query("SELECT 1 FROM events LIMIT 1")
            .fetch_optional(&self.read_pool)
            .await
            .map_err(map_sqlx)?
            .is_some())
    }

    async fn has_project_events(&self, project_id: Uuid) -> TrackdockResult<bool> {
        Ok(
            sqlx::query("SELECT 1 FROM events WHERE project_id = ?1 LIMIT 1")
                .bind(project_id.to_string())
                .fetch_optional(&self.read_pool)
                .await
                .map_err(map_sqlx)?
                .is_some(),
        )
    }

    async fn insert_events(
        &self,
        batch: &[EnrichedEvent],
        idempotent: bool,
    ) -> TrackdockResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let sql = if idempotent {
            "INSERT OR IGNORE INTO events ( \
                event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27)"
        } else {
            "INSERT INTO events ( \
                event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27)"
        };

        let mut tx = self.write_pool.begin().await.map_err(map_sqlx)?;
        // Aggregate newly inserted rows per (project_id, hour_ts, name) and per daily dimension
        // before upserting so duplicate idempotent replays never double-count rollups.
        let mut rollup_deltas: HashMap<(String, i64, String), (i64, f64)> = HashMap::new();
        let mut dim_deltas: HashMap<(String, i64, &'static str, String), (i64, f64)> =
            HashMap::new();
        for e in batch {
            let props = serde_json::to_string(&e.properties).unwrap_or_else(|_| "{}".into());
            let pid = e.project_id.to_string();
            let res = sqlx::query(sql)
                .bind(e.event_id.to_string())
                .bind(&pid)
                .bind(&e.name)
                .bind(e.source.as_str())
                .bind(&e.profile_id)
                .bind(&e.device_id)
                .bind(&e.session_id)
                .bind(e.created_at_ms)
                .bind(&e.path)
                .bind(&e.origin)
                .bind(&e.referrer)
                .bind(&e.channel)
                .bind(&e.ai_engine)
                .bind(&e.utm_source)
                .bind(&e.utm_medium)
                .bind(&e.utm_campaign)
                .bind(&e.country)
                .bind(&e.region)
                .bind(&e.city)
                .bind(&e.asn)
                .bind(&e.network_provider)
                .bind(&e.device)
                .bind(&e.browser)
                .bind(&e.os)
                .bind(e.revenue)
                .bind(&e.currency)
                .bind(props)
                .execute(&mut *tx)
                .await
                .map_err(map_sqlx)?;
            if res.rows_affected() > 0 {
                let rev = e.revenue.unwrap_or(0.0);
                let hour_ts = (e.created_at_ms / 3_600_000) * 3_600_000;
                let entry = rollup_deltas
                    .entry((pid.clone(), hour_ts, e.name.clone()))
                    .or_insert((0, 0.0));
                entry.0 += 1;
                entry.1 += rev;

                let day_ts = (e.created_at_ms / 86_400_000) * 86_400_000;
                for (dim_key, dim_val) in [
                    ("path", e.path.as_str()),
                    ("referrer", e.referrer.as_str()),
                    ("channel", e.channel.as_str()),
                    ("ai_engine", e.ai_engine.as_str()),
                    ("country", e.country.as_str()),
                    ("browser", e.browser.as_str()),
                    ("os", e.os.as_str()),
                    ("device", e.device.as_str()),
                ] {
                    if !dim_val.is_empty() {
                        let d_entry = dim_deltas
                            .entry((pid.clone(), day_ts, dim_key, dim_val.to_string()))
                            .or_insert((0, 0.0));
                        d_entry.0 += 1;
                        d_entry.1 += rev;
                    }
                }
            }
        }
        let now_ms = Utc::now().timestamp_millis();
        for ((pid, hour_ts, name), (cnt, rev)) in rollup_deltas {
            sqlx::query(
                "INSERT INTO events_hourly_rollup (project_id, hour_ts, name, event_count, revenue_sum, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
                 ON CONFLICT(project_id, hour_ts, name) DO UPDATE SET \
                    event_count = events_hourly_rollup.event_count + excluded.event_count, \
                    revenue_sum = events_hourly_rollup.revenue_sum + excluded.revenue_sum, \
                    updated_at = excluded.updated_at",
            )
            .bind(pid)
            .bind(hour_ts)
            .bind(name)
            .bind(cnt)
            .bind(rev)
            .bind(now_ms)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }
        for ((pid, day_ts, dim_key, dim_val), (cnt, rev)) in dim_deltas {
            sqlx::query(
                "INSERT INTO events_daily_dim_rollup (project_id, day_ts, dim_key, dim_val, event_count, revenue_sum, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(project_id, day_ts, dim_key, dim_val) DO UPDATE SET \
                    event_count = events_daily_dim_rollup.event_count + excluded.event_count, \
                    revenue_sum = events_daily_dim_rollup.revenue_sum + excluded.revenue_sum, \
                    updated_at = excluded.updated_at",
            )
            .bind(pid)
            .bind(day_ts)
            .bind(dim_key)
            .bind(dim_val)
            .bind(cnt)
            .bind(rev)
            .bind(now_ms)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }
        tx.commit().await.map_err(map_sqlx)?;
        Ok(())
    }

    async fn upsert_sessions(&self, batch: &[SessionDelta]) -> TrackdockResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let mut tx = self.write_pool.begin().await.map_err(map_sqlx)?;
        for s in batch {
            sqlx::query(
                "INSERT INTO sessions ( \
                    project_id, session_id, profile_id, device_id, started_at, ended_at, \
                    duration_ms, event_count, pageview_count, entry_path, exit_path, referrer, \
                    channel, ai_engine, utm_source, utm_medium, utm_campaign, country, device, \
                    browser, os, updated_at \
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22) \
                ON CONFLICT(project_id, session_id) DO UPDATE SET \
                    profile_id = excluded.profile_id, \
                    started_at = MIN(sessions.started_at, excluded.started_at), \
                    ended_at = MAX(sessions.ended_at, excluded.ended_at), \
                    duration_ms = MAX(sessions.ended_at, excluded.ended_at) - MIN(sessions.started_at, excluded.started_at), \
                    event_count = MAX(sessions.event_count, excluded.event_count), \
                    pageview_count = MAX(sessions.pageview_count, excluded.pageview_count), \
                    referrer = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.referrer ELSE sessions.referrer END, \
                    channel = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.channel ELSE sessions.channel END, \
                    ai_engine = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.ai_engine ELSE sessions.ai_engine END, \
                    utm_source = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.utm_source ELSE sessions.utm_source END, \
                    utm_medium = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.utm_medium ELSE sessions.utm_medium END, \
                    utm_campaign = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.utm_campaign ELSE sessions.utm_campaign END, \
                    entry_path = CASE \
                        WHEN excluded.started_at < sessions.started_at AND excluded.entry_path != '' THEN excluded.entry_path \
                        WHEN sessions.entry_path = '' THEN excluded.entry_path \
                        ELSE sessions.entry_path \
                    END, \
                    exit_path = CASE \
                        WHEN excluded.ended_at >= sessions.ended_at AND excluded.exit_path != '' THEN excluded.exit_path \
                        ELSE sessions.exit_path \
                    END, \
                    updated_at = MAX(sessions.updated_at, excluded.updated_at)",
            )
            .bind(s.project_id.to_string())
            .bind(&s.session_id)
            .bind(&s.profile_id)
            .bind(&s.device_id)
            .bind(s.started_at_ms)
            .bind(s.ended_at_ms)
            .bind(s.duration_ms as i64)
            .bind(s.event_count as i64)
            .bind(s.pageview_count as i64)
            .bind(&s.entry_path)
            .bind(&s.exit_path)
            .bind(&s.referrer)
            .bind(&s.channel)
            .bind(&s.ai_engine)
            .bind(&s.utm_source)
            .bind(&s.utm_medium)
            .bind(&s.utm_campaign)
            .bind(&s.country)
            .bind(&s.device)
            .bind(&s.browser)
            .bind(&s.os)
            .bind(s.updated_at_ms)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }
        tx.commit().await.map_err(map_sqlx)?;
        Ok(())
    }

    async fn apply_profile_mutations(&self, batch: &[ProfileMutation]) -> TrackdockResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let mut tx = self.write_pool.begin().await.map_err(map_sqlx)?;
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
                    let props = serde_json::to_string(properties).unwrap_or_else(|_| "{}".into());
                    sqlx::query(
                        "INSERT INTO profiles (project_id, profile_id, email, first_name, last_name, avatar, properties, first_seen, last_seen, updated_at) \
                         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8,?8) \
                         ON CONFLICT(project_id, profile_id) DO UPDATE SET \
                            email = COALESCE(excluded.email, profiles.email), \
                            first_name = COALESCE(excluded.first_name, profiles.first_name), \
                            last_name = COALESCE(excluded.last_name, profiles.last_name), \
                            avatar = COALESCE(excluded.avatar, profiles.avatar), \
                            properties = json_patch(COALESCE(profiles.properties, '{}'), COALESCE(excluded.properties, '{}')), \
                            first_seen = MIN(profiles.first_seen, excluded.first_seen), \
                            last_seen = MAX(profiles.last_seen, excluded.last_seen), \
                            updated_at = excluded.updated_at",
                    )
                    .bind(project_id.to_string())
                    .bind(profile_id)
                    .bind(email)
                    .bind(first_name)
                    .bind(last_name)
                    .bind(avatar)
                    .bind(props)
                    .bind(*seen_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx)?;

                    if let Some(dev_id) = device_id {
                        sqlx::query(
                            "INSERT INTO identity_map (project_id, device_id, profile_id, created_at, updated_at) \
                             VALUES (?1, ?2, ?3, ?4, ?4) \
                             ON CONFLICT(project_id, device_id) DO UPDATE SET profile_id = excluded.profile_id, updated_at = excluded.updated_at",
                        )
                        .bind(project_id.to_string())
                        .bind(dev_id)
                        .bind(profile_id)
                        .bind(*seen_at_ms)
                        .execute(&mut *tx)
                        .await
                        .map_err(map_sqlx)?;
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
                    let claim = sqlx::query("INSERT INTO counter_operations (project_id, profile_id, operation_id) VALUES (?1,?2,?3) ON CONFLICT DO NOTHING")
                        .bind(project_id.to_string()).bind(profile_id).bind(operation_id.to_string())
                        .execute(&mut *tx).await.map_err(map_sqlx)?;
                    if claim.rows_affected() == 0 {
                        continue;
                    }
                    sqlx::query(
                        "INSERT INTO profile_counters (project_id, profile_id, metric_key, value, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5) \
                         ON CONFLICT(project_id, profile_id, metric_key) DO UPDATE SET \
                            value = profile_counters.value + excluded.value, \
                            updated_at = excluded.updated_at",
                    )
                    .bind(project_id.to_string())
                    .bind(profile_id)
                    .bind(metric_key)
                    .bind(*delta)
                    .bind(*updated_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx)?;
                }
                ProfileMutation::Alias {
                    project_id,
                    device_id,
                    profile_id,
                    updated_at_ms,
                } => {
                    sqlx::query(
                        "INSERT INTO identity_map (project_id, device_id, profile_id, created_at, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?4) \
                         ON CONFLICT(project_id, device_id) DO UPDATE SET profile_id = excluded.profile_id, updated_at = excluded.updated_at",
                    )
                    .bind(project_id.to_string())
                    .bind(device_id)
                    .bind(profile_id)
                    .bind(*updated_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx)?;
                }
            }
        }
        tx.commit().await.map_err(map_sqlx)?;
        Ok(())
    }

    async fn insert_crawler_hits(&self, batch: &[AiCrawlerHit]) -> TrackdockResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let mut tx = self.write_pool.begin().await.map_err(map_sqlx)?;
        for h in batch {
            sqlx::query(
                "INSERT OR IGNORE INTO ai_crawler_hits \
                 (hit_id, project_id, bot_name, bot_category, verification, network, method, path, status_code, latency_ms, response_bytes, user_agent, created_at) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            )
            .bind(h.hit_id.to_string())
            .bind(h.project_id.to_string())
            .bind(&h.bot_name)
            .bind(&h.bot_category)
            .bind(h.verification.as_str())
            .bind(&h.network)
            .bind(&h.method)
            .bind(&h.path)
            .bind(h.status_code as i64)
            .bind(h.latency_ms as i64)
            .bind(h.response_bytes as i64)
            .bind(&h.user_agent)
            .bind(h.created_at_ms)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }
        tx.commit().await.map_err(map_sqlx)?;
        Ok(())
    }

    async fn insert_replay_segment(&self, seg: &ReplaySegment) -> TrackdockResult<()> {
        let payload_json = serde_json::to_string(&seg.payload)
            .map_err(|e| TrackdockError::InvalidInput(format!("serialize replay payload: {e}")))?;
        sqlx::query(
            "INSERT OR REPLACE INTO replay_segments \
             (segment_id, project_id, session_id, profile_id, seq, started_at, ended_at, event_count, payload_json, created_at) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        )
        .bind(seg.segment_id.to_string())
        .bind(seg.project_id.to_string())
        .bind(&seg.session_id)
        .bind(&seg.profile_id)
        .bind(seg.seq as i64)
        .bind(seg.started_at_ms)
        .bind(seg.ended_at_ms)
        .bind(seg.event_count as i64)
        .bind(payload_json)
        .bind(seg.created_at_ms)
        .execute(&self.write_pool)
        .await
        .map_err(map_sqlx)?;
        Ok(())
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
        let pid = project_id.to_string();
        let five_min_ago = now_ms - 5 * 60_000;
        let thirty_min_ago = now_ms - 30 * 60_000;

        let live_row = sqlx::query(&format!(
            "SELECT \
                COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) AS online_visitors, \
                COUNT(DISTINCT CASE WHEN channel = 'ai_search' THEN {RESOLVED_PROFILE_EXPR} END) AS ai_online, \
                COUNT(DISTINCT NULLIF(session_id, '')) AS active_sessions \
             FROM events WHERE project_id = ?1 AND created_at >= ?2 AND created_at <= ?3 \
               AND COALESCE(json_extract(properties, '$.__bot'), '') != '1'"
        ))
        .bind(&pid)
        .bind(five_min_ago)
        .bind(now_ms)
        .fetch_one(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let bucket_rows = sqlx::query(
            "SELECT ((created_at / 60000) * 60000) AS b_ms, COUNT(*) AS cnt \
             FROM events WHERE project_id = ?1 AND created_at >= ?2 AND created_at <= ?3 \
               AND COALESCE(json_extract(properties, '$.__bot'), '') != '1' \
             GROUP BY b_ms ORDER BY b_ms ASC",
        )
        .bind(&pid)
        .bind(thirty_min_ago)
        .bind(now_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let mut counts_by_min: HashMap<i64, u64> = HashMap::new();
        for r in bucket_rows {
            counts_by_min.insert(r.get::<i64, _>("b_ms"), r.get::<i64, _>("cnt").max(0) as u64);
        }

        let end_bucket = (now_ms / 60_000) * 60_000;
        let mut per_minute = Vec::with_capacity(30);
        for i in (0..30).rev() {
            let b = end_bucket - i * 60_000;
            per_minute.push(*counts_by_min.get(&b).unwrap_or(&0));
        }

        Ok(LiveStatsResult {
            online_visitors: live_row.get::<i64, _>("online_visitors").max(0) as u64,
            ai_online_visitors: live_row.get::<i64, _>("ai_online").max(0) as u64,
            active_sessions: live_row.get::<i64, _>("active_sessions").max(0) as u64,
            per_minute,
        })
    }

    async fn query_trends(&self, q: &TrendQuery) -> TrackdockResult<TrendResult> {
        q.range.validate()?;
        if q.series.is_empty() || q.series.len() > 10 {
            return Err(TrackdockError::InvalidInput(
                "trends query requires 1..=10 series".into(),
            ));
        }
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
                    .map_err(|e| TrackdockError::Internal(format!("trend task join: {e}")))??;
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

        let effective_bucket = q.range.effective_bucket(q.bucket);
        let bucket_ms = effective_bucket.duration_ms();
        let buckets = trackdock_core::TimeBuckets::new(&q.range, effective_bucket, q.range.end_ms)?;
        let hour = buckets.local_expr("hour_ts");
        let event = buckets.local_expr("created_at");
        let pid = q.project_id.to_string();

        let breakdown_expr = match &q.breakdown {
            Some(f) => Some(field_text_expr(f)?),
            None => None,
        };

        let mut results = Vec::new();
        for s in &q.series {
            let mut grouped: HashMap<String, HashMap<i64, f64>> = HashMap::new();
            let rollup_col = if breakdown_expr.is_none()
                && s.filters.is_empty()
                && buckets.supports_hourly_rollup()
            {
                match (s.agg, &s.agg_field) {
                    (MetricAgg::Count, _) => Some("event_count"),
                    (MetricAgg::Sum, None)
                    | (MetricAgg::Sum, Some(FieldRef::Column(StandardColumn::Revenue))) => {
                        Some("revenue_sum")
                    }
                    _ => None,
                }
            } else {
                None
            };
            let (first_full_hour, last_full_hour) = full_hour_bounds(q.range.start_ms, q.range.end_ms);

            if let Some(col) = rollup_col.filter(|_| first_full_hour < last_full_hour) {
                let mut map: HashMap<i64, f64> = HashMap::new();
                let ev_filter = s
                    .event_name
                    .as_deref()
                    .filter(|n| !n.is_empty() && *n != "$all");

                // 1. Middle complete hours served from O(hours) `events_hourly_rollup`.
                let mut rqb = QueryBuilder::<Sqlite>::new(format!("SELECT ({hour} / {bucket_ms}) * {bucket_ms}"));
                rqb.push(format!(
                    " AS bucket_ts, CAST(COALESCE(SUM({col}), 0.0) AS REAL) AS metric_val \
                     FROM events_hourly_rollup WHERE project_id = "
                ));
                rqb.push_bind(&pid);
                rqb.push(" AND hour_ts >= ");
                rqb.push_bind(first_full_hour);
                rqb.push(" AND hour_ts < ");
                rqb.push_bind(last_full_hour);
                if let Some(ev_name) = ev_filter {
                    rqb.push(" AND name = ");
                    rqb.push_bind(ev_name);
                }
                rqb.push(" GROUP BY bucket_ts");
                for row in rqb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx)? {
                    let b_ts: i64 = row.get("bucket_ts");
                    let val: f64 = row.get("metric_val");
                    *map.entry(b_ts).or_insert(0.0) += val;
                }

                // 2. Partial head/tail edges (< 1h each) merged from raw `events` for ms-exactness.
                let agg_expr = agg_sql_expr(s.agg, s.agg_field.as_ref())?;
                for (edge_start, edge_end) in [
                    (q.range.start_ms, first_full_hour),
                    (last_full_hour, q.range.end_ms),
                ] {
                    if edge_start >= edge_end {
                        continue;
                    }
                    let mut eqb = QueryBuilder::<Sqlite>::new(format!("SELECT ({event} / {bucket_ms}) * {bucket_ms}"));
                    eqb.push(" AS bucket_ts, ");
                    eqb.push(agg_expr.clone());
                    eqb.push(" AS metric_val FROM events WHERE project_id = ");
                    eqb.push_bind(&pid);
                    eqb.push(" AND created_at >= ");
                    eqb.push_bind(edge_start);
                    eqb.push(" AND created_at < ");
                    eqb.push_bind(edge_end);
                    if let Some(ev_name) = ev_filter {
                        eqb.push(" AND name = ");
                        eqb.push_bind(ev_name);
                    }
                    eqb.push(" GROUP BY bucket_ts");
                    for row in eqb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx)? {
                        let b_ts: i64 = row.get("bucket_ts");
                        let val: f64 = row.get("metric_val");
                        *map.entry(b_ts).or_insert(0.0) += val;
                    }
                }
                grouped.insert(String::new(), map);
            } else if matches!(s.agg, MetricAgg::P95) {
                let num_expr = match s.agg_field.as_ref() {
                    Some(f) => field_num_expr(f)?,
                    None => "revenue".to_string(),
                };
                let mut qb = QueryBuilder::<Sqlite>::new(format!("SELECT ({event} / {bucket_ms}) * {bucket_ms}"));
                qb.push(" AS bucket_ts, ");
                if let Some(dim) = &breakdown_expr {
                    qb.push("COALESCE(");
                    qb.push(dim);
                    qb.push(", '') AS dim_key, ");
                } else {
                    qb.push("'' AS dim_key, ");
                }
                qb.push(num_expr.clone());
                qb.push(" AS metric_val FROM events WHERE project_id = ");
                qb.push_bind(&pid);
                qb.push(" AND created_at >= ");
                qb.push_bind(q.range.start_ms);
                qb.push(" AND created_at < ");
                qb.push_bind(q.range.end_ms);
                qb.push(" AND ");
                qb.push(num_expr);
                qb.push(" IS NOT NULL");
                if let Some(ev_name) = s
                    .event_name
                    .as_deref()
                    .filter(|n| !n.is_empty() && *n != "$all")
                {
                    qb.push(" AND name = ");
                    qb.push_bind(ev_name);
                }
                push_filters(&mut qb, &s.filters)?;
                let rows = qb
                    .build()
                    .fetch_all(&self.read_pool)
                    .await
                    .map_err(map_sqlx)?;
                let mut samples: HashMap<(String, i64), Vec<f64>> = HashMap::new();
                for row in rows {
                    let dim_key: String = row.get("dim_key");
                    if breakdown_expr.is_some() && dim_key.is_empty() {
                        continue;
                    }
                    let b_ts: i64 = row.get("bucket_ts");
                    let val: f64 = row.get("metric_val");
                    samples.entry((dim_key, b_ts)).or_default().push(val);
                }
                for ((dim_key, b_ts), mut vals) in samples {
                    let p95 = compute_p95(&mut vals);
                    grouped.entry(dim_key).or_default().insert(b_ts, p95);
                }
            } else {
                let agg_expr = agg_sql_expr(s.agg, s.agg_field.as_ref())?;

                let mut qb = QueryBuilder::<Sqlite>::new(format!("SELECT ({event} / {bucket_ms}) * {bucket_ms}"));
                qb.push(" AS bucket_ts, ");
                if let Some(dim) = &breakdown_expr {
                    qb.push("COALESCE(");
                    qb.push(dim);
                    qb.push(", '') AS dim_key, ");
                } else {
                    qb.push("'' AS dim_key, ");
                }
                qb.push(agg_expr);
                qb.push(" AS metric_val FROM events WHERE project_id = ");
                qb.push_bind(&pid);
                qb.push(" AND created_at >= ");
                qb.push_bind(q.range.start_ms);
                qb.push(" AND created_at < ");
                qb.push_bind(q.range.end_ms);
                if let Some(ev_name) = s
                    .event_name
                    .as_deref()
                    .filter(|n| !n.is_empty() && *n != "$all")
                {
                    qb.push(" AND name = ");
                    qb.push_bind(ev_name);
                }
                push_filters(&mut qb, &s.filters)?;
                qb.push(" GROUP BY bucket_ts, dim_key ORDER BY bucket_ts ASC");

                let rows = qb
                    .build()
                    .fetch_all(&self.read_pool)
                    .await
                    .map_err(map_sqlx)?;

                for row in rows {
                    let dim_key: String = row.get("dim_key");
                    if breakdown_expr.is_some() && dim_key.is_empty() {
                        continue;
                    }
                    let b_ts: i64 = row.get("bucket_ts");
                    let val: f64 = row.get("metric_val");
                    grouped.entry(dim_key).or_default().insert(b_ts, val);
                }
            }

            if breakdown_expr.is_none() {
                let map = grouped.remove("").unwrap_or_default();
                results.push(TrendSeriesResult {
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
                dims.sort_by(|a, b| b.1.total_cmp(&a.1));
                for (dim_val, _, map) in dims.into_iter().take(q.breakdown_limit.clamp(1, 50) as usize) {
                    results.push(TrendSeriesResult {
                        id: s.id.clone(),
                        breakdown_value: Some(dim_val),
                        points: buckets.points(&q.range, &map)?,
                    });
                }
            }
        }

        Ok(TrendResult { series: results })
    }

    async fn query_funnel(&self, q: &FunnelQuery) -> TrackdockResult<FunnelResult> {
        q.validate()?;
        let pid = q.project_id.to_string();
        let step_count = q.steps.len();
        let window_ms = (q.window_seconds as i64).saturating_mul(1000);

        // Compute a bitmask per row indicating which funnel step(s) the event satisfies.
        // Resolve anonymous device_ids through identity_map via a PK scalar subquery so
        // pre-signup anonymous steps stitch cleanly to post-identify steps without aliasing `events`.
        // In Loose mode, pre-filter by Step 1 candidate users via a CTE so long-range funnels with
        // a selective entry step skip transferring 80-95% of irrelevant rows into Rust memory.
        let mut qb = QueryBuilder::<Sqlite>::new("");
        if matches!(q.order, FunnelOrder::Loose) {
            let first_step = &q.steps[0];
            qb.push(format!(
                "WITH step1_users AS (SELECT DISTINCT {RESOLVED_PROFILE_EXPR} AS uid \
                 FROM events WHERE project_id = "
            ));
            qb.push_bind(&pid);
            qb.push(" AND created_at >= ");
            qb.push_bind(q.range.start_ms);
            qb.push(" AND created_at < ");
            qb.push_bind(q.range.end_ms);
            qb.push(" AND name = ");
            qb.push_bind(&first_step.event_name);
            for rule in &first_step.filters {
                qb.push(" AND ");
                push_single_filter(&mut qb, rule)?;
            }
            qb.push(") ");
        }
        qb.push(format!(
            "SELECT {RESOLVED_PROFILE_EXPR} AS resolved_profile_id, created_at, (0"
        ));
        for (idx, step) in q.steps.iter().enumerate() {
            let bit: i64 = 1_i64 << idx;
            qb.push(" + CASE WHEN name = ");
            qb.push_bind(&step.event_name);
            for rule in &step.filters {
                qb.push(" AND ");
                push_single_filter(&mut qb, rule)?;
            }
            qb.push(" THEN ");
            qb.push_bind(bit);
            qb.push(" ELSE 0 END");
        }
        qb.push(") AS step_mask FROM events WHERE project_id = ");
        qb.push_bind(&pid);
        qb.push(" AND created_at >= ");
        qb.push_bind(q.range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(q.range.end_ms);

        if matches!(q.order, FunnelOrder::Loose) {
            qb.push(" AND name IN (");
            let mut sep = qb.separated(", ");
            for step in &q.steps {
                sep.push_bind(&step.event_name);
            }
            qb.push(format!(
                ") AND {RESOLVED_PROFILE_EXPR} IN (SELECT uid FROM step1_users)"
            ));
        }
        qb.push(" ORDER BY resolved_profile_id ASC, created_at ASC, event_id ASC");

        let rows = qb
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let mut reached_counts = vec![0_u64; step_count];
        let mut current_profile: Option<String> = None;
        let mut user_events: Vec<(i64, i64)> = Vec::new();

        for row in rows {
            let profile_id: String = row.get("resolved_profile_id");
            let ts: i64 = row.get("created_at");
            let mask: i64 = row.get("step_mask");

            if current_profile.as_deref() != Some(profile_id.as_str()) {
                if !user_events.is_empty() {
                    let level = evaluate_user_funnel(&user_events, step_count, window_ms, q.order);
                    for count in reached_counts.iter_mut().take(level) {
                        *count += 1;
                    }
                    user_events.clear();
                }
                current_profile = Some(profile_id);
            }
            user_events.push((ts, mask));
        }

        if !user_events.is_empty() {
            let level = evaluate_user_funnel(&user_events, step_count, window_ms, q.order);
            for count in reached_counts.iter_mut().take(level) {
                *count += 1;
            }
        }

        let first_users = reached_counts.first().copied().unwrap_or(0);
        let steps = q
            .steps
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let users = reached_counts[i];
                let conversion_rate = if first_users > 0 {
                    (users as f64 / first_users as f64) * 100.0
                } else {
                    0.0
                };
                FunnelStepResult {
                    label: s.label.clone(),
                    users,
                    conversion_rate,
                }
            })
            .collect();

        Ok(FunnelResult { steps })
    }

    async fn query_retention(&self, q: &RetentionQuery) -> TrackdockResult<RetentionResult> {
        q.range.validate()?;
        let periods = q.periods.clamp(1, 30) as usize;
        let period_ms = q.period.duration_ms();
        let pid = q.project_id.to_string();
        let scan_end = q.range.end_ms.saturating_add(periods as i64 * period_ms);
        let buckets = trackdock_core::TimeBuckets::new(&q.range, q.period, scan_end)?;
        let event = buckets.local_expr("created_at");
        let as_of_ms = buckets.local_ms(trackdock_core::retention_observation_cutoff_ms(
            q.range.end_ms, scan_end, Utc::now().timestamp_millis(),
        ));

        // 1. Identify each user's first start_event bucket (cohort), stitching anonymous
        // device_ids to their canonical identified profile_id via identity_map.
        let mut qb_start = QueryBuilder::<Sqlite>::new(format!(
            "SELECT {RESOLVED_PROFILE_EXPR} AS resolved_profile_id, MIN(created_at) AS cohort_ts FROM events WHERE project_id = "
        ));
        qb_start.push_bind(&pid);
        qb_start.push(" AND created_at >= ");
        qb_start.push_bind(q.range.start_ms);
        qb_start.push(" AND created_at < ");
        qb_start.push_bind(q.range.end_ms);
        if !q.start_event.event_name.is_empty() && q.start_event.event_name != "$all" {
            qb_start.push(" AND name = ");
            qb_start.push_bind(&q.start_event.event_name);
        }
        push_filters(&mut qb_start, &q.start_event.filters)?;
        qb_start.push(" GROUP BY resolved_profile_id");

        let start_rows = qb_start
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let mut user_cohort: HashMap<String, i64> = HashMap::with_capacity(start_rows.len());
        let mut cohort_sizes: BTreeMap<i64, u64> = BTreeMap::new();
        for row in start_rows {
            let profile: String = row.get("resolved_profile_id");
            let cohort_ts = buckets.local_ms(row.get("cohort_ts")) / period_ms * period_ms;
            user_cohort.insert(profile, cohort_ts);
            *cohort_sizes.entry(cohort_ts).or_insert(0) += 1;
        }

        if user_cohort.is_empty() {
            return Ok(RetentionResult { cohorts: vec![] });
        }

        // 2. Collect distinct active buckets for return_event (or any event if omitted).
        let mut qb_ret = QueryBuilder::<Sqlite>::new(format!(
            "SELECT DISTINCT {RESOLVED_PROFILE_EXPR} AS resolved_profile_id, ({event} / {period_ms}) * {period_ms} AS active_ts FROM events WHERE project_id = "
        ));
        qb_ret.push_bind(&pid);
        qb_ret.push(" AND created_at >= ");
        qb_ret.push_bind(q.range.start_ms);
        qb_ret.push(" AND created_at < ");
        qb_ret.push_bind(scan_end);
        if let Some(ret_ev) = &q.return_event {
            if !ret_ev.event_name.is_empty() && ret_ev.event_name != "$all" {
                qb_ret.push(" AND name = ");
                qb_ret.push_bind(&ret_ev.event_name);
            }
            push_filters(&mut qb_ret, &ret_ev.filters)?;
        }

        let ret_rows = qb_ret
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let mut matrix: BTreeMap<i64, Vec<HashSet<String>>> = BTreeMap::new();
        for (&cohort_ts, _) in &cohort_sizes {
            matrix.insert(cohort_ts, vec![HashSet::new(); periods]);
        }

        for row in ret_rows {
            let profile: String = row.get("resolved_profile_id");
            let active_ts: i64 = row.get("active_ts");
            if let Some(&cohort_ts) = user_cohort.get(&profile) {
                if active_ts >= cohort_ts {
                    let offset = ((active_ts - cohort_ts) / period_ms) as usize;
                    if offset > 0 && offset < periods {
                        if let Some(buckets) = matrix.get_mut(&cohort_ts) {
                            buckets[offset].insert(profile);
                        }
                    }
                }
            }
        }

        let cohorts = cohort_sizes
            .into_iter()
            .map(|(cohort_ms, cohort_size)| {
                let mature =
                    trackdock_core::mature_retention_periods(cohort_ms, period_ms, periods, as_of_ms);
                let sets = matrix.remove(&cohort_ms).unwrap_or_default();
                let mut retained = Vec::with_capacity(mature);
                retained.push(cohort_size);
                for set in sets.into_iter().skip(1).take(mature.saturating_sub(1)) {
                    retained.push(set.len() as u64);
                }
                Ok(RetentionCohortRow {
                    cohort_ms: buckets.utc_ms(cohort_ms)?,
                    cohort_size,
                    retained,
                })
            })
            .collect::<TrackdockResult<_>>()?;

        Ok(RetentionResult { cohorts })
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
        if let FieldRef::Session(field) = q.dimension {
            if !matches!(q.agg, MetricAgg::Count) || q.event_name.as_deref() != Some("screen_view") {
                return Err(TrackdockError::InvalidInput("session attribution requires screen_view count".into()));
            }
            let key = field.entry_key();
            let attribution = compiler::session_attribution();
            let mut qb = QueryBuilder::<Sqlite>::new(format!(
                "SELECT entry.{key} AS k, CAST(SUM(v.pv) AS BIGINT) AS views, COUNT(*) AS visits
                 FROM (SELECT session_id, COUNT(*) AS pv FROM events WHERE project_id = "
            ));
            qb.push_bind(q.project_id.to_string())
                .push(" AND created_at >= ").push_bind(q.range.start_ms)
                .push(" AND created_at < ").push_bind(q.range.end_ms)
                .push(" AND name = 'screen_view' AND session_id != ''");
            push_filters(&mut qb, &q.filters)?;
            qb.push(" GROUP BY session_id) AS v JOIN (").push(attribution)
                .push(") AS entry ON v.session_id = entry.session_id WHERE entry.project_id = ")
                .push_bind(q.project_id.to_string())
                .push(" GROUP BY k ORDER BY views DESC, k LIMIT ").push_bind(q.limit.clamp(1, 100) as i64);
            let rows = qb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx)?;
            return Ok(BreakdownResult {
                rows: rows.into_iter().map(|row| BreakdownRow {
                    key: row.get("k"),
                    value: row.get::<i64, _>("views") as f64,
                    sessions: Some(row.get::<i64, _>("visits") as u64),
                }).collect(),
            });
        }
        let dim_expr = field_text_expr(&q.dimension)?;
        let limit = q.limit.clamp(1, 100) as usize;
        let pid = q.project_id.to_string();

        // Fast-path: unfiltered all-event Count or Sum(Revenue) over standard Overview dimensions
        // uses O(days * unique_dims) `events_daily_dim_rollup` + exact <24h head/tail edge merge.
        let is_all_events = q
            .event_name
            .as_deref()
            .map(|n| n.is_empty() || n == "$all")
            .unwrap_or(true);
        let rollup_col = if is_all_events && q.filters.is_empty() {
            match (q.agg, &q.agg_field) {
                (MetricAgg::Count, _) => Some("event_count"),
                (MetricAgg::Sum, None)
                | (MetricAgg::Sum, Some(FieldRef::Column(StandardColumn::Revenue))) => {
                    Some("revenue_sum")
                }
                _ => None,
            }
        } else {
            None
        };
        let (first_full_day, last_full_day) = full_day_bounds(q.range.start_ms, q.range.end_ms);
        if let (Some(dim_key), Some(col)) = (
            daily_rollup_dim_key(&q.dimension),
            rollup_col.filter(|_| first_full_day < last_full_day),
        ) {
            let mut totals: HashMap<String, f64> = HashMap::new();
            let r_rows = sqlx::query(&format!(
                "SELECT dim_val, CAST(COALESCE(SUM({col}), 0.0) AS REAL) AS metric_val \
                 FROM events_daily_dim_rollup \
                 WHERE project_id = ?1 AND dim_key = ?2 AND day_ts >= ?3 AND day_ts < ?4 \
                 GROUP BY dim_val"
            ))
            .bind(&pid)
            .bind(dim_key)
            .bind(first_full_day)
            .bind(last_full_day)
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;
            for r in r_rows {
                let k: String = r.get("dim_val");
                let v: f64 = r.get("metric_val");
                *totals.entry(k).or_insert(0.0) += v;
            }

            let agg_expr = agg_sql_expr(q.agg, q.agg_field.as_ref())?;
            for (edge_start, edge_end) in [
                (q.range.start_ms, first_full_day),
                (last_full_day, q.range.end_ms),
            ] {
                if edge_start >= edge_end {
                    continue;
                }
                let mut eqb = QueryBuilder::<Sqlite>::new("SELECT COALESCE(");
                eqb.push(&dim_expr);
                eqb.push(", '') AS dim_key, ");
                eqb.push(agg_expr.clone());
                eqb.push(" AS metric_val FROM events WHERE project_id = ");
                eqb.push_bind(&pid);
                eqb.push(" AND created_at >= ");
                eqb.push_bind(edge_start);
                eqb.push(" AND created_at < ");
                eqb.push_bind(edge_end);
                eqb.push(" AND COALESCE(");
                eqb.push(&dim_expr);
                eqb.push(", '') != '' GROUP BY dim_key");
                for r in eqb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx)? {
                    let k: String = r.get("dim_key");
                    let v: f64 = r.get("metric_val");
                    *totals.entry(k).or_insert(0.0) += v;
                }
            }
            let mut out: Vec<BreakdownRow> = totals
                .into_iter()
                .map(|(key, value)| BreakdownRow { key, value, sessions: None })
                .collect();
            out.sort_by(|a, b| b.value.total_cmp(&a.value).then_with(|| a.key.cmp(&b.key)));
            out.truncate(limit);
            return Ok(BreakdownResult { rows: out });
        }

        if matches!(q.agg, MetricAgg::P95) {
            let num_expr = match q.agg_field.as_ref() {
                Some(f) => field_num_expr(f)?,
                None => "revenue".to_string(),
            };
            let mut qb = QueryBuilder::<Sqlite>::new("SELECT COALESCE(");
            qb.push(&dim_expr);
            qb.push(", '') AS dim_key, ");
            qb.push(num_expr.clone());
            qb.push(" AS metric_val FROM events WHERE project_id = ");
            qb.push_bind(&pid);
            qb.push(" AND created_at >= ");
            qb.push_bind(q.range.start_ms);
            qb.push(" AND created_at < ");
            qb.push_bind(q.range.end_ms);
            qb.push(" AND ");
            qb.push(num_expr);
            qb.push(" IS NOT NULL");
            if let Some(ev_name) = q
                .event_name
                .as_deref()
                .filter(|n| !n.is_empty() && *n != "$all")
            {
                qb.push(" AND name = ");
                qb.push_bind(ev_name);
            }
            push_filters(&mut qb, &q.filters)?;
            qb.push(" AND COALESCE(");
            qb.push(&dim_expr);
            qb.push(", '') != ''");
            let rows = qb
                .build()
                .fetch_all(&self.read_pool)
                .await
                .map_err(map_sqlx)?;
            let mut by_key: HashMap<String, Vec<f64>> = HashMap::new();
            for r in rows {
                by_key
                    .entry(r.get::<String, _>("dim_key"))
                    .or_default()
                    .push(r.get::<f64, _>("metric_val"));
            }
            let mut out: Vec<BreakdownRow> = by_key
                .into_iter()
                .map(|(key, mut vals)| BreakdownRow {
                    sessions: None,
                    key,
                    value: compute_p95(&mut vals),
                })
                .collect();
            out.sort_by(|a, b| b.value.total_cmp(&a.value).then_with(|| a.key.cmp(&b.key)));
            out.truncate(limit);
            return Ok(BreakdownResult { rows: out });
        }

        let agg_expr = agg_sql_expr(q.agg, q.agg_field.as_ref())?;
        let mut qb = QueryBuilder::<Sqlite>::new("SELECT COALESCE(");
        qb.push(&dim_expr);
        qb.push(", '') AS dim_key, ");
        qb.push(agg_expr);
        qb.push(" AS metric_val FROM events WHERE project_id = ");
        qb.push_bind(&pid);
        qb.push(" AND created_at >= ");
        qb.push_bind(q.range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(q.range.end_ms);
        if let Some(ev_name) = q
            .event_name
            .as_deref()
            .filter(|n| !n.is_empty() && *n != "$all")
        {
            qb.push(" AND name = ");
            qb.push_bind(ev_name);
        }
        push_filters(&mut qb, &q.filters)?;
        qb.push(" AND COALESCE(");
        qb.push(&dim_expr);
        qb.push(", '') != '' GROUP BY dim_key ORDER BY metric_val DESC, dim_key ASC LIMIT ");
        qb.push_bind(limit as i64);

        let rows = qb
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let out = rows
            .into_iter()
            .map(|r| BreakdownRow {
                sessions: None,
                key: r.get::<String, _>("dim_key"),
                value: r.get::<f64, _>("metric_val"),
            })
            .collect();

        Ok(BreakdownResult { rows: out })
    }

    async fn query_events(&self, q: &EventListQuery) -> TrackdockResult<EventPage> {
        q.range.validate()?;
        let limit = q.limit.clamp(1, 200) as i64;
        let fetch_limit = limit + 1;
        let pid = q.project_id.to_string();

        let mut qb = QueryBuilder::<Sqlite>::new(
            "SELECT event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
             FROM events WHERE project_id = ",
        );
        qb.push_bind(&pid);
        qb.push(" AND created_at >= ");
        qb.push_bind(q.range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(q.range.end_ms);
        if let Some(ev_name) = q
            .event_name
            .as_deref()
            .filter(|n| !n.is_empty() && *n != "$all")
        {
            qb.push(" AND name = ");
            qb.push_bind(ev_name);
        }
        if let Some(profile) = &q.profile_id {
            qb.push(" AND profile_id = ");
            qb.push_bind(profile);
        }
        if let Some((cursor_ts, cursor_id)) = q.cursor {
            qb.push(" AND (created_at < ");
            qb.push_bind(cursor_ts);
            qb.push(" OR (created_at = ");
            qb.push_bind(cursor_ts);
            qb.push(" AND event_id < ");
            qb.push_bind(cursor_id.to_string());
            qb.push("))");
        }
        push_filters(&mut qb, &q.filters)?;
        qb.push(" ORDER BY created_at DESC, event_id DESC LIMIT ");
        qb.push_bind(fetch_limit);

        let rows = qb
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let has_more = rows.len() as i64 > limit;
        let mut events = Vec::with_capacity(rows.len().min(limit as usize));
        for row in rows.into_iter().take(limit as usize) {
            events.push(parse_event_row(row)?);
        }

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

    async fn query_profile_timeline(
        &self,
        q: &ProfileTimelineQuery,
    ) -> TrackdockResult<TimelinePage> {
        let limit = q.limit.clamp(1, 200) as i64;
        let fetch_limit = limit + 1;
        let pid = q.project_id.to_string();
        let mut qb = QueryBuilder::<Sqlite>::new(
            "SELECT event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
             FROM events WHERE project_id = ",
        );
        qb.push_bind(&pid);
        if q.include_anonymous_history {
            qb.push(" AND (profile_id = ");
            qb.push_bind(&q.profile_id);
            qb.push(" OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = ");
            qb.push_bind(&pid);
            qb.push(" AND profile_id = ");
            qb.push_bind(&q.profile_id);
            qb.push("))");
        } else {
            qb.push(" AND profile_id = ");
            qb.push_bind(&q.profile_id);
        }
        if let Some((cursor_ts, cursor_id)) = q.cursor {
            qb.push(" AND (created_at < ");
            qb.push_bind(cursor_ts);
            qb.push(" OR (created_at = ");
            qb.push_bind(cursor_ts);
            qb.push(" AND event_id < ");
            qb.push_bind(cursor_id.to_string());
            qb.push("))");
        }
        qb.push(" ORDER BY created_at DESC, event_id DESC LIMIT ");
        qb.push_bind(fetch_limit);

        let rows = qb
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let has_more = rows.len() as i64 > limit;
        let mut events = Vec::with_capacity(rows.len().min(limit as usize));
        for row in rows.into_iter().take(limit as usize) {
            events.push(parse_event_row(row)?);
        }
        let next_cursor = if has_more {
            events.last().map(|e| (e.created_at_ms, e.event_id))
        } else {
            None
        };

        let counter_rows = sqlx::query(
            "SELECT metric_key, value FROM profile_counters \
             WHERE project_id = ?1 AND profile_id = ?2 ORDER BY metric_key ASC",
        )
        .bind(&pid)
        .bind(&q.profile_id)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let counters = counter_rows
            .into_iter()
            .map(|r| (r.get::<String, _>("metric_key"), r.get::<f64, _>("value")))
            .collect();

        Ok(TimelinePage {
            events,
            counters,
            next_cursor,
        })
    }

    async fn lookup_last_attribution(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<Option<trackdock_core::AttributionContext>> {
        let pid = project_id.to_string();
        let row = sqlx::query(
            "SELECT referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, device, browser, os \
             FROM events \
             WHERE project_id = ?1 \
               AND source != 'webhook' \
               AND ( \
                 profile_id = ?2 OR profile_id = device_id AND device_id IN ( \
                   SELECT device_id FROM identity_map WHERE project_id = ?1 AND profile_id = ?2 \
                 ) \
               ) \
             ORDER BY \
               CASE WHEN ai_engine != '' OR utm_source != '' OR referrer != '' OR (channel != '' AND channel != 'direct') THEN 0 ELSE 1 END ASC, \
               created_at DESC \
             LIMIT 1",
        )
        .bind(&pid)
        .bind(profile_id)
        .fetch_optional(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        Ok(row.map(|r| trackdock_core::AttributionContext {
            referrer: r.get("referrer"),
            channel: r.get("channel"),
            ai_engine: r.get("ai_engine"),
            utm_source: r.get("utm_source"),
            utm_medium: r.get("utm_medium"),
            utm_campaign: r.get("utm_campaign"),
            country: r.get("country"),
            device: r.get("device"),
            browser: r.get("browser"),
            os: r.get("os"),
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
        let limit = limit.clamp(1, 500) as i64;
        let mut qb = QueryBuilder::<Sqlite>::new(
            "SELECT hit_id, project_id, bot_name, bot_category, verification, network, method, path, \
                    status_code, latency_ms, response_bytes, user_agent, created_at \
             FROM ai_crawler_hits WHERE project_id = ",
        );
        qb.push_bind(project_id.to_string());
        qb.push(" AND created_at >= ");
        qb.push_bind(range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(range.end_ms);
        if let Some((cursor_ts, cursor_id)) = cursor {
            qb.push(" AND (created_at < ");
            qb.push_bind(cursor_ts);
            qb.push(" OR (created_at = ");
            qb.push_bind(cursor_ts);
            qb.push(" AND hit_id < ");
            qb.push_bind(cursor_id.to_string());
            qb.push("))");
        }
        qb.push(" ORDER BY created_at DESC, hit_id DESC LIMIT ");
        qb.push_bind(limit + 1);

        let rows = qb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx)?;
        let has_more = rows.len() as i64 > limit;
        let mut hits = Vec::with_capacity(rows.len().min(limit as usize));
        for r in rows.into_iter().take(limit as usize) {
            let hit_id = Uuid::parse_str(r.get::<String, _>("hit_id").as_str())
                .unwrap_or_else(|_| Uuid::now_v7());
            let pid = Uuid::parse_str(r.get::<String, _>("project_id").as_str())
                .unwrap_or(project_id);
            hits.push(AiCrawlerHit {
                hit_id,
                project_id: pid,
                bot_name: r.get("bot_name"),
                bot_category: r.get("bot_category"),
                verification: r.get::<&str, _>("verification").into(),
                network: r.get("network"),
                method: r.get("method"),
                path: r.get("path"),
                status_code: r.get::<i64, _>("status_code").clamp(0, u16::MAX as i64) as u16,
                latency_ms: r.get::<i64, _>("latency_ms").max(0) as u32,
                response_bytes: r.get::<i64, _>("response_bytes").max(0) as u32,
                user_agent: r.get("user_agent"),
                created_at_ms: r.get("created_at"),
            });
        }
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
        let pid = project_id.to_string();

        let bot_rows = sqlx::query(
            "SELECT bot_name, bot_category, verification, network, COUNT(*) AS hits, \
                    SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS error_hits \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY bot_name, bot_category, verification, network \
             ORDER BY hits DESC",
        )
        .bind(&pid)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let by_source = bot_rows
            .into_iter()
            .map(|r| CrawlerSourceStat {
                bot_name: r.get("bot_name"),
                bot_category: r.get("bot_category"),
                verification: r.get::<&str, _>("verification").into(),
                network: r.get("network"),
                hits: r.get::<i64, _>("hits").max(0) as u64,
                error_hits: r.get::<Option<i64>, _>("error_hits").unwrap_or(0) as u64,
            })
            .collect();

        let path_rows = sqlx::query(
            "SELECT path, COUNT(*) AS hits \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY path ORDER BY hits DESC LIMIT 10",
        )
        .bind(&pid)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let top_paths = path_rows
            .into_iter()
            .map(|r| (r.get::<String, _>("path"), r.get::<i64, _>("hits") as u64))
            .collect();

        Ok(CrawlerSummaryResult::from_sources(by_source, top_paths))
    }

    async fn query_geo_pages(
        &self,
        q: &trackdock_core::GeoPagesQuery,
    ) -> TrackdockResult<trackdock_core::GeoPagesResult> {
        q.range.validate()?;
        let pid = q.project_id.to_string();
        let mut asm = trackdock_core::GeoPagesAssembler::new();

        let crawl_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, \
                    COUNT(*) AS hits, \
                    SUM(CASE WHEN bot_category = 'search_index' THEN 1 ELSE 0 END) AS si_hits, \
                    SUM(CASE WHEN bot_category = 'live_fetch' THEN 1 ELSE 0 END) AS lf_hits, \
                    SUM(CASE WHEN bot_category = 'training' THEN 1 ELSE 0 END) AS tr_hits, \
                    SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS err_hits, \
                    COALESCE(AVG(CAST(latency_ms AS REAL)), 0.0) AS avg_lat \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY p",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in crawl_rows {
            asm.record_crawl(
                &r.get::<String, _>("p"),
                r.get::<i64, _>("hits").max(0) as u64,
                r.get::<Option<i64>, _>("si_hits").unwrap_or(0).max(0) as u64,
                r.get::<Option<i64>, _>("lf_hits").unwrap_or(0).max(0) as u64,
                r.get::<Option<i64>, _>("tr_hits").unwrap_or(0).max(0) as u64,
                r.get::<Option<i64>, _>("err_hits").unwrap_or(0).max(0) as u64,
                r.get::<f64, _>("avg_lat"),
            );
        }

        let bot_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, bot_name, COUNT(*) AS hits \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY p, bot_name",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in bot_rows {
            asm.record_top_bot(
                &r.get::<String, _>("p"),
                &r.get::<String, _>("bot_name"),
                r.get::<i64, _>("hits").max(0) as u64,
            );
        }

        let sess_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(entry_path, ''), '/') AS p, \
                    COUNT(*) AS sessions, \
                    COUNT(DISTINCT COALESCE(NULLIF(profile_id, ''), device_id)) AS visitors, \
                    SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END) AS bounces, \
                    COALESCE(AVG(CASE WHEN duration_ms >= 1000 THEN CAST(duration_ms AS REAL) END), 0.0) AS avg_dur \
             FROM sessions \
             WHERE project_id = ?1 AND ai_engine != '' AND started_at >= ?2 AND started_at < ?3 \
             GROUP BY p",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in sess_rows {
            asm.record_ai_sessions(
                &r.get::<String, _>("p"),
                r.get::<i64, _>("sessions").max(0) as u64,
                r.get::<i64, _>("visitors").max(0) as u64,
                r.get::<Option<i64>, _>("bounces").unwrap_or(0).max(0) as u64,
                r.get::<f64, _>("avg_dur"),
            );
        }

        let eng_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(entry_path, ''), '/') AS p, ai_engine, COUNT(*) AS sessions \
             FROM sessions \
             WHERE project_id = ?1 AND ai_engine != '' AND started_at >= ?2 AND started_at < ?3 \
             GROUP BY p, ai_engine",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in eng_rows {
            asm.record_top_engine(
                &r.get::<String, _>("p"),
                &r.get::<String, _>("ai_engine"),
                r.get::<i64, _>("sessions").max(0) as u64,
            );
        }

        let rev_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(s.entry_path, ''), '/') AS p, \
                    COALESCE(NULLIF(UPPER(TRIM(e.currency)), ''), 'XXX') AS cur, \
                    COUNT(*) AS ev_cnt, \
                    COALESCE(SUM(e.revenue), 0.0) AS rev_sum \
             FROM events e \
             INNER JOIN sessions s ON s.project_id = e.project_id AND s.session_id = e.session_id \
             WHERE s.project_id = ?1 AND s.ai_engine != '' \
               AND s.started_at >= ?2 AND s.started_at < ?3 \
               AND e.session_id != '' AND e.created_at >= ?2 AND e.created_at < ?3 \
               AND e.revenue IS NOT NULL AND e.revenue > 0 \
             GROUP BY p, cur",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in rev_rows {
            asm.record_revenue(
                &r.get::<String, _>("p"),
                &r.get::<String, _>("cur"),
                r.get::<f64, _>("rev_sum"),
                r.get::<i64, _>("ev_cnt").max(0) as u64,
            );
        }

        Ok(asm.finish(q.limit))
    }

    async fn query_geo_trends(
        &self,
        q: &trackdock_core::GeoTrendsQuery,
    ) -> TrackdockResult<trackdock_core::GeoTrendsResult> {
        q.range.validate()?;
        let effective_bucket = q.range.effective_bucket(q.bucket);
        let bucket_ms = effective_bucket.duration_ms();
        let buckets = trackdock_core::TimeBuckets::new(&q.range, effective_bucket, q.range.end_ms)?;
        let crawl_ts = buckets.local_expr("created_at");
        let sess_ts = buckets.local_expr("started_at");
        let pid = q.project_id.to_string();

        let crawl_sql = format!(
            "SELECT (({crawl_ts} / {bucket_ms}) * {bucket_ms}) AS bucket_ms, \
                    SUM(CASE WHEN bot_category = 'search_index' THEN 1 ELSE 0 END) AS si_hits, \
                    SUM(CASE WHEN bot_category = 'live_fetch' THEN 1 ELSE 0 END) AS lf_hits, \
                    SUM(CASE WHEN bot_category = 'training' THEN 1 ELSE 0 END) AS tr_hits, \
                    SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS err_hits \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY bucket_ms"
        );
        let crawl_rows = sqlx::query(&crawl_sql)
            .bind(&pid)
            .bind(q.range.start_ms)
            .bind(q.range.end_ms)
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let mut si_map = HashMap::new();
        let mut lf_map = HashMap::new();
        let mut tr_map = HashMap::new();
        let mut err_map = HashMap::new();
        for r in crawl_rows {
            let b: i64 = r.get("bucket_ms");
            si_map.insert(b, r.get::<Option<i64>, _>("si_hits").unwrap_or(0).max(0) as f64);
            lf_map.insert(b, r.get::<Option<i64>, _>("lf_hits").unwrap_or(0).max(0) as f64);
            tr_map.insert(b, r.get::<Option<i64>, _>("tr_hits").unwrap_or(0).max(0) as f64);
            err_map.insert(b, r.get::<Option<i64>, _>("err_hits").unwrap_or(0).max(0) as f64);
        }

        let sess_sql = format!(
            "SELECT (({sess_ts} / {bucket_ms}) * {bucket_ms}) AS bucket_ms, \
                    COUNT(*) AS ai_sessions \
             FROM sessions \
             WHERE project_id = ?1 AND ai_engine != '' AND started_at >= ?2 AND started_at < ?3 \
             GROUP BY bucket_ms"
        );
        let sess_rows = sqlx::query(&sess_sql)
            .bind(&pid)
            .bind(q.range.start_ms)
            .bind(q.range.end_ms)
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let mut ai_map = HashMap::new();
        for r in sess_rows {
            let b: i64 = r.get("bucket_ms");
            ai_map.insert(b, r.get::<i64, _>("ai_sessions").max(0) as f64);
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
        let pid = q.project_id.to_string();
        let target_path = trackdock_core::normalize_geo_path(&q.path);

        let bot_rows = sqlx::query(
            "SELECT bot_name, bot_category, verification, network, COUNT(*) AS hits, \
                    SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS err_hits \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
               AND COALESCE(NULLIF(path, ''), '/') = ?4 \
             GROUP BY bot_name, bot_category, verification, network \
             ORDER BY hits DESC, bot_name ASC",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let bots = bot_rows
            .into_iter()
            .map(|r| CrawlerSourceStat {
                bot_name: r.get("bot_name"),
                bot_category: r.get("bot_category"),
                verification: r.get::<&str, _>("verification").into(),
                network: r.get("network"),
                hits: r.get::<i64, _>("hits").max(0) as u64,
                error_hits: r.get::<Option<i64>, _>("err_hits").unwrap_or(0).max(0) as u64,
            })
            .collect();

        let code_rows = sqlx::query(
            "SELECT status_code, COUNT(*) AS hits \
             FROM ai_crawler_hits \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 \
               AND COALESCE(NULLIF(path, ''), '/') = ?4 \
             GROUP BY status_code ORDER BY hits DESC, status_code ASC",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let status_codes = code_rows
            .into_iter()
            .map(|r| trackdock_core::GeoStatusCodeStat {
                status_code: r.get::<i64, _>("status_code").clamp(0, u16::MAX as i64) as u16,
                hits: r.get::<i64, _>("hits").max(0) as u64,
            })
            .collect();

        let eng_rows = sqlx::query(
            "SELECT ai_engine, COUNT(*) AS sessions, \
                    COUNT(DISTINCT COALESCE(NULLIF(profile_id, ''), device_id)) AS visitors, \
                    SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END) AS bounces, \
                    COALESCE(AVG(CASE WHEN duration_ms >= 1000 THEN CAST(duration_ms AS REAL) END), 0.0) AS avg_dur \
             FROM sessions \
             WHERE project_id = ?1 AND ai_engine != '' AND started_at >= ?2 AND started_at < ?3 \
               AND COALESCE(NULLIF(entry_path, ''), '/') = ?4 \
             GROUP BY ai_engine ORDER BY sessions DESC, ai_engine ASC",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let engines = eng_rows
            .into_iter()
            .map(|r| {
                let sessions = r.get::<i64, _>("sessions").max(0) as u64;
                let bounces = r.get::<Option<i64>, _>("bounces").unwrap_or(0).max(0) as u64;
                trackdock_core::GeoEngineStat {
                    ai_engine: r.get("ai_engine"),
                    sessions,
                    visitors: r.get::<i64, _>("visitors").max(0) as u64,
                    bounce_rate: if sessions > 0 {
                        (bounces as f64 / sessions as f64) * 100.0
                    } else {
                        0.0
                    },
                    avg_duration_ms: r.get::<f64, _>("avg_dur").max(0.0),
                }
            })
            .collect();

        let ev_rows = sqlx::query(
            "SELECT e.name AS event_name, COUNT(*) AS cnt, \
                    COUNT(DISTINCT COALESCE(NULLIF(e.profile_id, ''), e.device_id)) AS uniq_users \
             FROM events e \
             INNER JOIN sessions s ON s.project_id = e.project_id AND s.session_id = e.session_id \
             WHERE s.project_id = ?1 AND s.ai_engine != '' \
               AND s.started_at >= ?2 AND s.started_at < ?3 \
               AND COALESCE(NULLIF(s.entry_path, ''), '/') = ?4 \
               AND e.session_id != '' AND e.created_at >= ?2 AND e.created_at < ?3 \
               AND e.name != 'screen_view' \
             GROUP BY e.name ORDER BY cnt DESC, e.name ASC LIMIT 20",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let events = ev_rows
            .into_iter()
            .map(|r| trackdock_core::GeoPathEventStat {
                event_name: r.get("event_name"),
                count: r.get::<i64, _>("cnt").max(0) as u64,
                unique_users: r.get::<i64, _>("uniq_users").max(0) as u64,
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
        let pid = q.project_id.to_string();
        let mut asm = trackdock_core::SearchEnginesAssembler::new();

        let sess_rows = sqlx::query(
            "SELECT ai_engine, referrer, utm_source, channel, \
                    COUNT(*) AS sessions, \
                    COUNT(DISTINCT COALESCE(NULLIF(profile_id, ''), device_id)) AS visitors, \
                    SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END) AS bounces, \
                    COALESCE(SUM(CASE WHEN duration_ms >= 1000 THEN CAST(duration_ms AS REAL) ELSE 0.0 END), 0.0) AS dur_sum, \
                    SUM(CASE WHEN duration_ms >= 1000 THEN 1 ELSE 0 END) AS dur_cnt \
             FROM sessions \
             WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?3 \
               AND (ai_engine != '' OR channel = 'organic_search' OR referrer != '' OR utm_source != '') \
             GROUP BY ai_engine, referrer, utm_source, channel",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in sess_rows {
            asm.record_sessions(
                &r.get::<String, _>("ai_engine"),
                &r.get::<String, _>("referrer"),
                &r.get::<String, _>("utm_source"),
                &r.get::<String, _>("channel"),
                r.get::<i64, _>("sessions").max(0) as u64,
                r.get::<i64, _>("visitors").max(0) as u64,
                r.get::<Option<i64>, _>("bounces").unwrap_or(0).max(0) as u64,
                r.get::<f64, _>("dur_sum"),
                r.get::<Option<i64>, _>("dur_cnt").unwrap_or(0).max(0) as u64,
            );
        }

        let rev_rows = sqlx::query(
            "SELECT s.ai_engine, s.referrer, s.utm_source, s.channel, \
                    COALESCE(NULLIF(UPPER(TRIM(e.currency)), ''), 'XXX') AS cur, \
                    COUNT(*) AS ev_cnt, \
                    COALESCE(SUM(e.revenue), 0.0) AS rev_sum \
             FROM events e \
             INNER JOIN sessions s ON s.project_id = e.project_id AND s.session_id = e.session_id \
             WHERE s.project_id = ?1 AND s.started_at >= ?2 AND s.started_at < ?3 \
               AND (s.ai_engine != '' OR s.channel = 'organic_search' OR s.referrer != '' OR s.utm_source != '') \
               AND e.session_id != '' AND e.created_at >= ?2 AND e.created_at < ?3 \
               AND e.revenue IS NOT NULL AND e.revenue > 0 \
             GROUP BY s.ai_engine, s.referrer, s.utm_source, s.channel, cur",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        for r in rev_rows {
            asm.record_revenue(
                &r.get::<String, _>("ai_engine"),
                &r.get::<String, _>("referrer"),
                &r.get::<String, _>("utm_source"),
                &r.get::<String, _>("channel"),
                &r.get::<String, _>("cur"),
                r.get::<f64, _>("rev_sum"),
                r.get::<i64, _>("ev_cnt").max(0) as u64,
            );
        }

        Ok(asm.finish(q.limit))
    }

    async fn delete_profile_data(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<u64> {
        let pid = project_id.to_string();
        let mut tx = self.write_pool.begin().await.map_err(map_sqlx)?;

        // Capture per-(hour, name) deltas before deleting events so `events_hourly_rollup`
        // remains exact after GDPR erasure.
        let affected_rollups = sqlx::query(
            "SELECT (created_at / 3600000) * 3600000 AS hour_ts, name, \
                    COUNT(*) AS cnt, COALESCE(SUM(revenue), 0.0) AS rev \
             FROM events WHERE project_id = ?1 AND ( \
                profile_id = ?2 OR profile_id = device_id AND device_id IN ( \
                    SELECT device_id FROM identity_map WHERE project_id = ?1 AND profile_id = ?2 \
                ) \
             ) GROUP BY hour_ts, name",
        )
        .bind(&pid)
        .bind(profile_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        let deleted_events = sqlx::query(
            "DELETE FROM events WHERE project_id = ?1 AND ( \
                profile_id = ?2 OR profile_id = device_id AND device_id IN ( \
                    SELECT device_id FROM identity_map WHERE project_id = ?1 AND profile_id = ?2 \
                ) \
             )",
        )
        .bind(&pid)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?
        .rows_affected();

        let now_ms = Utc::now().timestamp_millis();
        let mut affected_days: HashSet<i64> = HashSet::new();
        for r in affected_rollups {
            let hour_ts: i64 = r.get("hour_ts");
            affected_days.insert((hour_ts / 86_400_000) * 86_400_000);
            let name: String = r.get("name");
            let cnt: i64 = r.get("cnt");
            let rev: f64 = r.get("rev");
            sqlx::query(
                "UPDATE events_hourly_rollup \
                 SET event_count = event_count - ?4, revenue_sum = revenue_sum - ?5, updated_at = ?6 \
                 WHERE project_id = ?1 AND hour_ts = ?2 AND name = ?3",
            )
            .bind(&pid)
            .bind(hour_ts)
            .bind(&name)
            .bind(cnt)
            .bind(rev)
            .bind(now_ms)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
            sqlx::query(
                "DELETE FROM events_hourly_rollup \
                 WHERE project_id = ?1 AND hour_ts = ?2 AND name = ?3 AND event_count <= 0",
            )
            .bind(&pid)
            .bind(hour_ts)
            .bind(&name)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }
        // Rebuild `events_daily_dim_rollup` only for the specific days touched by GDPR deletion.
        for day_ts in affected_days {
            sqlx::query(
                "DELETE FROM events_daily_dim_rollup WHERE project_id = ?1 AND day_ts = ?2",
            )
            .bind(&pid)
            .bind(day_ts)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
            let day_end = day_ts + 86_400_000;
            for dim_col in [
                "path", "referrer", "channel", "ai_engine", "country", "browser", "os", "device",
            ] {
                sqlx::query(&format!(
                    "INSERT INTO events_daily_dim_rollup \
                        (project_id, day_ts, dim_key, dim_val, event_count, revenue_sum, updated_at) \
                     SELECT project_id, ?2, ?3, {dim_col}, COUNT(*), COALESCE(SUM(revenue), 0.0), ?4 \
                     FROM events \
                     WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?5 AND {dim_col} != '' \
                     GROUP BY project_id, {dim_col}"
                ))
                .bind(&pid)
                .bind(day_ts)
                .bind(dim_col)
                .bind(now_ms)
                .bind(day_end)
                .execute(&mut *tx)
                .await
                .map_err(map_sqlx)?;
            }
        }

        sqlx::query(
            "DELETE FROM replay_segments WHERE project_id = ?1 AND ( \
                profile_id = ?2 OR profile_id IN ( \
                    SELECT device_id FROM identity_map WHERE project_id = ?1 AND profile_id = ?2 \
                ) OR profile_id = '' AND session_id IN ( \
                    SELECT session_id FROM sessions WHERE project_id = ?1 AND ( \
                        profile_id = ?2 OR profile_id = device_id AND device_id IN ( \
                            SELECT device_id FROM identity_map WHERE project_id = ?1 AND profile_id = ?2 \
                        ) \
                    ) \
                ) \
             )",
        )
        .bind(&pid)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        sqlx::query(
            "DELETE FROM sessions WHERE project_id = ?1 AND ( \
                profile_id = ?2 OR profile_id = device_id AND device_id IN ( \
                    SELECT device_id FROM identity_map WHERE project_id = ?1 AND profile_id = ?2 \
                ) \
             )",
        )
        .bind(&pid)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        sqlx::query("DELETE FROM counter_operations WHERE project_id = ?1 AND profile_id = ?2")
            .bind(&pid)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;

        sqlx::query("DELETE FROM profile_counters WHERE project_id = ?1 AND profile_id = ?2")
            .bind(&pid)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;

        sqlx::query("DELETE FROM profiles WHERE project_id = ?1 AND profile_id = ?2")
            .bind(&pid)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;

        sqlx::query("DELETE FROM identity_map WHERE project_id = ?1 AND profile_id = ?2")
            .bind(&pid)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;

        tx.commit().await.map_err(map_sqlx)?;
        Ok(deleted_events)
    }

    async fn delete_project_data(&self, project_id: Uuid) -> TrackdockResult<u64> {
        let pid = project_id.to_string();
        let mut tx = self.write_pool.begin().await.map_err(map_sqlx)?;
        let deleted = sqlx::query("DELETE FROM events WHERE project_id = ?1")
            .bind(&pid)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?
            .rows_affected();
        for table in [
            "events_hourly_rollup",
            "events_daily_dim_rollup",
            "sessions",
            "profiles",
            "profile_counters",
            "counter_operations",
            "identity_map",
            "ai_crawler_hits",
            "replay_segments",
        ] {
            sqlx::query(&format!("DELETE FROM {table} WHERE project_id = ?1"))
                .bind(&pid)
                .execute(&mut *tx)
                .await
                .map_err(map_sqlx)?;
        }
        tx.commit().await.map_err(map_sqlx)?;
        Ok(deleted)
    }

    async fn query_pages(&self, q: &trackdock_core::PagesQuery) -> TrackdockResult<trackdock_core::PagesResult> {
        q.range.validate()?;
        let pid = q.project_id.to_string();
        let limit = q.limit.clamp(1, 200) as i64;
        let span_ms = q.range.end_ms - q.range.start_ms;
        let prev_start = q.range.start_ms.saturating_sub(span_ms);
        let prev_end = q.range.start_ms;

        let curr_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, \
                    COUNT(*) AS views, \
                    COUNT(DISTINCT NULLIF(session_id, '')) AS sessions, \
                    MAX(COALESCE(NULLIF(json_extract(properties, '$.title'), ''), NULLIF(json_extract(properties, '$.__title'), ''))) AS title \
             FROM events \
             WHERE project_id = ?1 AND name = 'screen_view' AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY p \
             ORDER BY sessions DESC, views DESC \
             LIMIT ?4",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(limit)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let prev_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, COUNT(DISTINCT NULLIF(session_id, '')) AS sessions \
             FROM events \
             WHERE project_id = ?1 AND name = 'screen_view' AND created_at >= ?2 AND created_at < ?3 \
             GROUP BY p",
        )
        .bind(&pid)
        .bind(prev_start)
        .bind(prev_end)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let entry_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(entry_path, ''), '/') AS p, \
                    COUNT(*) AS entries, \
                    SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END) AS bounces, \
                    COALESCE(AVG(CASE WHEN duration_ms >= 1000 THEN duration_ms END), 0.0) AS avg_dur \
             FROM sessions \
             WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?3 \
             GROUP BY p",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let exit_rows = sqlx::query(
            "SELECT COALESCE(NULLIF(exit_path, ''), '/') AS p, COUNT(*) AS exits \
             FROM sessions \
             WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?3 \
             GROUP BY p",
        )
        .bind(&pid)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        let prev_map: HashMap<String, u64> = prev_rows
            .into_iter()
            .map(|r| (r.get::<String, _>("p"), r.get::<i64, _>("sessions").max(0) as u64))
            .collect();
        let entry_map: HashMap<String, (u64, u64, f64)> = entry_rows
            .into_iter()
            .map(|r| {
                (
                    r.get::<String, _>("p"),
                    (
                        r.get::<i64, _>("entries").max(0) as u64,
                        r.get::<i64, _>("bounces").max(0) as u64,
                        r.get::<f64, _>("avg_dur").max(0.0),
                    ),
                )
            })
            .collect();
        let exit_map: HashMap<String, u64> = exit_rows
            .into_iter()
            .map(|r| (r.get::<String, _>("p"), r.get::<i64, _>("exits").max(0) as u64))
            .collect();

        let pages = curr_rows
            .into_iter()
            .map(|r| {
                let path: String = r.get("p");
                let views = r.get::<i64, _>("views").max(0) as u64;
                let sessions = r.get::<i64, _>("sessions").max(0) as u64;
                let title: Option<String> = r
                    .try_get::<Option<String>, _>("title")
                    .ok()
                    .flatten()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let prev_sessions = prev_map.get(&path).copied().unwrap_or(0);
                let (entries, bounces, avg_duration_ms) =
                    entry_map.get(&path).copied().unwrap_or((0, 0, 0.0));
                let exits = exit_map.get(&path).copied().unwrap_or(0);
                let bounce_rate = if entries > 0 {
                    (bounces as f64 / entries as f64) * 100.0
                } else {
                    0.0
                };
                trackdock_core::PageStatRow {
                    path,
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
        let pid = q.project_id.to_string();
        let mut qb = QueryBuilder::<Sqlite>::new(format!(
            "SELECT COALESCE(NULLIF({col}, ''), '(none)') AS k, CAST(COUNT(*) AS REAL) AS v \
             FROM sessions WHERE project_id = "
        ));
        qb.push_bind(pid.clone())
            .push(" AND started_at >= ")
            .push_bind(q.range.start_ms)
            .push(" AND started_at < ")
            .push_bind(q.range.end_ms);
        if !q.filters.is_empty() {
            qb.push(" AND session_id IN (SELECT DISTINCT session_id FROM events WHERE project_id = ")
                .push_bind(pid)
                .push(" AND created_at >= ")
                .push_bind(q.range.start_ms)
                .push(" AND created_at < ")
                .push_bind(q.range.end_ms)
                .push(" AND session_id != ''");
            push_filters(&mut qb, &q.filters)?;
            qb.push(")");
        }
        qb.push(" GROUP BY k ORDER BY v DESC LIMIT ")
            .push_bind(q.limit.clamp(1, 200) as i64);
        let rows = qb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx)?;

        Ok(BreakdownResult {
            rows: rows
                .into_iter()
                .map(|r| BreakdownRow {
                    sessions: None,
                    key: r.get("k"),
                    value: r.get("v"),
                })
                .collect(),
        })
    }

    async fn query_sessions(&self, q: &SessionListQuery) -> TrackdockResult<SessionListPage> {
        q.range.validate()?;
        let pid = q.project_id.to_string();
        let limit = q.limit.clamp(1, 200) as i64;
        let offset = q.offset as i64;

        let push_where = |qb: &mut QueryBuilder<'_, Sqlite>| {
            qb.push(" WHERE project_id = ")
                .push_bind(pid.clone())
                .push(" AND started_at >= ")
                .push_bind(q.range.start_ms)
                .push(" AND started_at < ")
                .push_bind(q.range.end_ms);
            if let Some(bounce) = q.bounce {
                if bounce {
                    qb.push(" AND ((pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1))");
                } else {
                    qb.push(" AND ((pageview_count > 1) OR (pageview_count = 0 AND event_count > 1))");
                }
            }
            if let Some(c) = q.country.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                qb.push(" AND LOWER(country) = LOWER(")
                    .push_bind(c.to_string())
                    .push(")");
            }
            if let Some(ch) = q.channel.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                qb.push(" AND LOWER(channel) = LOWER(")
                    .push_bind(ch.to_string())
                    .push(")");
            }
            if let Some(os) = q.os.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                qb.push(" AND LOWER(os) = LOWER(")
                    .push_bind(os.to_string())
                    .push(")");
            }
            if let Some(br) = q.browser.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                qb.push(" AND LOWER(browser) = LOWER(")
                    .push_bind(br.to_string())
                    .push(")");
            }
            if let Some(search) = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let pat = format!("%{}%", search.to_lowercase());
                qb.push(" AND (LOWER(session_id) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(profile_id) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(entry_path) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(exit_path) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(referrer) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(ai_engine) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(country) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(os) LIKE ")
                    .push_bind(pat.clone())
                    .push(" OR LOWER(browser) LIKE ")
                    .push_bind(pat)
                    .push(")");
            }
        };

        let mut count_qb = QueryBuilder::<Sqlite>::new("SELECT COUNT(*) AS cnt FROM sessions");
        push_where(&mut count_qb);

        let mut list_qb = QueryBuilder::<Sqlite>::new(
            "SELECT session_id, profile_id, device_id, started_at, ended_at, duration_ms, \
             event_count, pageview_count, entry_path, exit_path, referrer, channel, ai_engine, \
             utm_source, country, device, browser, os FROM sessions",
        );
        push_where(&mut list_qb);
        list_qb
            .push(" ORDER BY started_at DESC, session_id DESC LIMIT ")
            .push_bind(limit)
            .push(" OFFSET ")
            .push_bind(offset);

        let (count_row, rows) = tokio::try_join!(
            async { count_qb.build().fetch_one(&self.read_pool).await.map_err(map_sqlx) },
            async { list_qb.build().fetch_all(&self.read_pool).await.map_err(map_sqlx) },
        )?;

        let total = count_row.get::<i64, _>("cnt").max(0) as u64;
        let sessions = rows
            .into_iter()
            .map(|r| {
                let event_count = r.get::<i64, _>("event_count").max(0) as u32;
                let pageview_count = r.get::<i64, _>("pageview_count").max(0) as u32;
                SessionListRow {
                    session_id: r.get("session_id"),
                    profile_id: r.get("profile_id"),
                    device_id: r.get("device_id"),
                    started_at_ms: r.get("started_at"),
                    ended_at_ms: r.get("ended_at"),
                    duration_ms: r.get::<i64, _>("duration_ms").max(0) as u64,
                    event_count,
                    pageview_count,
                    is_bounce: trackdock_core::is_bounced_session(pageview_count, event_count),
                    entry_path: r.get("entry_path"),
                    exit_path: r.get("exit_path"),
                    referrer: r.get("referrer"),
                    channel: r.get("channel"),
                    ai_engine: r.get("ai_engine"),
                    utm_source: r.get("utm_source"),
                    country: r.get("country"),
                    device: r.get("device"),
                    browser: r.get("browser"),
                    os: r.get("os"),
                }
            })
            .collect();
        Ok(SessionListPage { sessions, total })
    }

    async fn query_profiles(&self, q: &ProfileListQuery) -> TrackdockResult<ProfileListPage> {
        let pid = q.project_id.to_string();
        let limit = q.limit.clamp(1, 200) as i64;
        let offset = q.offset as i64;
        let search_pat = q
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{s}%"));

        let mut count_qb =
            QueryBuilder::<Sqlite>::new("SELECT COUNT(*) AS cnt FROM profiles WHERE project_id = ");
        count_qb.push_bind(&pid);
        if let Some(pat) = &search_pat {
            count_qb.push(" AND (profile_id LIKE ");
            count_qb.push_bind(pat);
            count_qb.push(" OR COALESCE(email, '') LIKE ");
            count_qb.push_bind(pat);
            count_qb.push(" OR COALESCE(first_name, '') LIKE ");
            count_qb.push_bind(pat);
            count_qb.push(" OR COALESCE(last_name, '') LIKE ");
            count_qb.push_bind(pat);
            count_qb.push(" OR properties LIKE ");
            count_qb.push_bind(pat);
            count_qb.push(")");
        }
        let total = count_qb
            .build()
            .fetch_one(&self.read_pool)
            .await
            .map_err(map_sqlx)?
            .get::<i64, _>("cnt")
            .max(0) as u64;

        let mut list_qb = QueryBuilder::<Sqlite>::new(
            "SELECT \
                p.profile_id, p.email, p.first_name, p.last_name, p.avatar, p.properties, \
                p.first_seen, p.last_seen, \
                (SELECT COUNT(*) FROM events e WHERE e.project_id = p.project_id AND ( \
                    e.profile_id = p.profile_id OR e.profile_id = e.device_id AND e.device_id IN ( \
                        SELECT im.device_id FROM identity_map im \
                        WHERE im.project_id = p.project_id AND im.profile_id = p.profile_id \
                    ) \
                )) AS event_count, \
                (SELECT json_group_object(unit,amount) FROM ( \
                    SELECT COALESCE(NULLIF(e.currency,''),'XXX') AS unit, SUM(e.revenue) AS amount \
                    FROM events e WHERE e.revenue IS NOT NULL AND e.project_id = p.project_id AND ( \
                    e.profile_id = p.profile_id OR e.profile_id = e.device_id AND e.device_id IN ( \
                        SELECT im.device_id FROM identity_map im \
                        WHERE im.project_id = p.project_id AND im.profile_id = p.profile_id \
                    ) \
                ) GROUP BY unit)) AS revenue_by_currency \
             FROM profiles p WHERE p.project_id = ",
        );
        list_qb.push_bind(&pid);
        if let Some(pat) = &search_pat {
            list_qb.push(" AND (p.profile_id LIKE ");
            list_qb.push_bind(pat);
            list_qb.push(" OR COALESCE(p.email, '') LIKE ");
            list_qb.push_bind(pat);
            list_qb.push(" OR COALESCE(p.first_name, '') LIKE ");
            list_qb.push_bind(pat);
            list_qb.push(" OR COALESCE(p.last_name, '') LIKE ");
            list_qb.push_bind(pat);
            list_qb.push(" OR p.properties LIKE ");
            list_qb.push_bind(pat);
            list_qb.push(")");
        }
        list_qb.push(" ORDER BY p.last_seen DESC LIMIT ");
        list_qb.push_bind(limit);
        list_qb.push(" OFFSET ");
        list_qb.push_bind(offset);

        let rows = list_qb
            .build()
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;

        let mut profiles = Vec::with_capacity(rows.len());
        for r in rows {
            let profile_id: String = r.get("profile_id");
            let props_str: String = r.get("properties");
            let counter_rows = sqlx::query(
                "SELECT metric_key, value FROM profile_counters WHERE project_id = ?1 AND profile_id = ?2",
            )
            .bind(&pid)
            .bind(&profile_id)
            .fetch_all(&self.read_pool)
            .await
            .map_err(map_sqlx)?;
            let counters = counter_rows
                .into_iter()
                .map(|c| (c.get::<String, _>("metric_key"), c.get::<f64, _>("value")))
                .collect();

            let revenue_by_currency =
                serde_json::from_str::<std::collections::BTreeMap<String, f64>>(
                    &r.get::<String, _>("revenue_by_currency"),
                )
                .map_err(|e| TrackdockError::Storage(e.to_string()))?;
            profiles.push(ProfileSummary {
                profile_id,
                email: r.get("email"),
                first_name: r.get("first_name"),
                last_name: r.get("last_name"),
                avatar: r.get("avatar"),
                properties: serde_json::from_str(&props_str)
                    .unwrap_or(Value::Object(Default::default())),
                first_seen_ms: r.get("first_seen"),
                last_seen_ms: r.get("last_seen"),
                event_count: r.get::<i64, _>("event_count").max(0) as u64,
                total_revenue: if revenue_by_currency.len() == 1 {
                    revenue_by_currency.values().sum()
                } else {
                    0.0
                },
                revenue_by_currency,
                counters,
            });
        }

        Ok(ProfileListPage { profiles, total })
    }

    async fn list_replay_sessions(
        &self,
        project_id: Uuid,
        range: &DateRange,
        limit: u32,
    ) -> TrackdockResult<Vec<ReplaySessionSummary>> {
        range.validate()?;
        let rows = sqlx::query(
            "SELECT session_id, MAX(profile_id) AS profile_id, MIN(started_at) AS started_at, \
                    MAX(ended_at) AS ended_at, COUNT(*) AS segment_count, COALESCE(SUM(event_count), 0) AS event_count \
             FROM replay_segments \
             WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?3 \
             GROUP BY session_id ORDER BY started_at DESC LIMIT ?4",
        )
        .bind(project_id.to_string())
        .bind(range.start_ms)
        .bind(range.end_ms)
        .bind(limit.clamp(1, 100) as i64)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let start: i64 = r.get("started_at");
                let end: i64 = r.get("ended_at");
                ReplaySessionSummary {
                    session_id: r.get("session_id"),
                    profile_id: r.get("profile_id"),
                    started_at_ms: start,
                    ended_at_ms: end,
                    duration_ms: (end - start).max(0) as u64,
                    segment_count: r.get::<i64, _>("segment_count").max(0) as u64,
                    event_count: r.get::<i64, _>("event_count").max(0) as u64,
                }
            })
            .collect())
    }

    async fn query_replay_segments(
        &self,
        project_id: Uuid,
        session_id: &str,
    ) -> TrackdockResult<Vec<ReplaySegment>> {
        let rows = sqlx::query(
            "SELECT segment_id, project_id, session_id, profile_id, seq, started_at, ended_at, event_count, payload_json, created_at \
             FROM replay_segments WHERE project_id = ?1 AND session_id = ?2 ORDER BY seq ASC, created_at ASC",
        )
        .bind(project_id.to_string())
        .bind(session_id)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        rows.into_iter()
            .map(|r| {
                let raw: String = r.get("payload_json");
                Ok(ReplaySegment {
                    segment_id: parse_uuid(r.get("segment_id"))?,
                    project_id: parse_uuid(r.get("project_id"))?,
                    session_id: r.get("session_id"),
                    profile_id: r.get("profile_id"),
                    seq: r.get::<i64, _>("seq").max(0) as u32,
                    started_at_ms: r.get("started_at"),
                    ended_at_ms: r.get("ended_at"),
                    event_count: r.get::<i64, _>("event_count").max(0) as u32,
                    payload: serde_json::from_str(&raw).unwrap_or(Value::Array(Vec::new())),
                    created_at_ms: r.get("created_at"),
                })
            })
            .collect()
    }

    async fn query_ai_observability(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<AiObservabilityResult> {
        range.validate()?;
        let rows = sqlx::query(
            "SELECT properties FROM events \
             WHERE project_id = ?1 AND created_at >= ?2 AND created_at < ?3 AND name = '$ai_generation'",
        )
        .bind(project_id.to_string())
        .bind(range.start_ms)
        .bind(range.end_ms)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;

        struct Accum {
            provider: String,
            calls: u64,
            input_tokens: u64,
            output_tokens: u64,
            cost_usd: f64,
            latencies: Vec<f64>,
            errors: u64,
        }

        let mut by_model: BTreeMap<String, Accum> = BTreeMap::new();
        let mut total_calls = 0u64;
        let mut total_in = 0u64;
        let mut total_out = 0u64;
        let mut total_cost = 0.0f64;
        let mut total_latency_sum = 0.0f64;

        for r in rows {
            let raw: String = r.get("properties");
            let props: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let model = props
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let provider = props
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("custom")
                .to_string();
            let in_tok = props
                .get("input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let out_tok = props
                .get("output_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cost = props.get("cost_usd").and_then(Value::as_f64).unwrap_or(0.0);
            let latency = props
                .get("latency_ms")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let is_err = props
                .get("status")
                .and_then(Value::as_str)
                .map(|s| s == "error")
                .unwrap_or(false)
                || props.get("error").and_then(Value::as_bool).unwrap_or(false);

            total_calls += 1;
            total_in += in_tok;
            total_out += out_tok;
            total_cost += cost;
            total_latency_sum += latency;

            let entry = by_model.entry(model).or_insert_with(|| Accum {
                provider: provider.clone(),
                calls: 0,
                input_tokens: 0,
                output_tokens: 0,
                cost_usd: 0.0,
                latencies: Vec::new(),
                errors: 0,
            });
            entry.calls += 1;
            entry.input_tokens += in_tok;
            entry.output_tokens += out_tok;
            entry.cost_usd += cost;
            entry.latencies.push(latency);
            if is_err {
                entry.errors += 1;
            }
        }

        let mut model_stats: Vec<AiModelStat> = by_model
            .into_iter()
            .map(|(model, mut acc)| {
                acc.latencies
                    .sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let avg_lat = if acc.calls > 0 {
                    acc.latencies.iter().sum::<f64>() / acc.calls as f64
                } else {
                    0.0
                };
                let p95_lat = if acc.latencies.is_empty() {
                    0.0
                } else {
                    let idx = ((acc.latencies.len() as f64 * 0.95).ceil() as usize)
                        .saturating_sub(1)
                        .min(acc.latencies.len() - 1);
                    acc.latencies[idx]
                };
                AiModelStat {
                    model,
                    provider: acc.provider,
                    calls: acc.calls,
                    input_tokens: acc.input_tokens,
                    output_tokens: acc.output_tokens,
                    total_cost_usd: (acc.cost_usd * 10_000.0).round() / 10_000.0,
                    avg_latency_ms: (avg_lat * 10.0).round() / 10.0,
                    p95_latency_ms: (p95_lat * 10.0).round() / 10.0,
                    error_rate: if acc.calls > 0 {
                        (acc.errors as f64 / acc.calls as f64) * 100.0
                    } else {
                        0.0
                    },
                }
            })
            .collect();
        model_stats.sort_by(|a, b| b.calls.cmp(&a.calls));

        Ok(AiObservabilityResult {
            total_calls,
            total_input_tokens: total_in,
            total_output_tokens: total_out,
            total_cost_usd: (total_cost * 10_000.0).round() / 10_000.0,
            avg_latency_ms: if total_calls > 0 {
                ((total_latency_sum / total_calls as f64) * 10.0).round() / 10.0
            } else {
                0.0
            },
            by_model: model_stats,
        })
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
        let rows=sqlx::query("SELECT device_id,profile_id,updated_at FROM identity_map WHERE project_id=?1 AND device_id>?2 AND (?3 IS NULL OR profile_id = ?3) ORDER BY device_id LIMIT 200")
            .bind(project_id.to_string()).bind(after).bind(profile).fetch_all(&self.read_pool).await.map_err(map_sqlx)?;
        Ok(rows
            .into_iter()
            .map(|r| ProfileMutation::Alias {
                project_id,
                device_id: r.get("device_id"),
                profile_id: r.get("profile_id"),
                updated_at_ms: r.get("updated_at"),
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
        let rows = sqlx::query(
            "SELECT session_id, profile_id, device_id, started_at AS started_at_ms, ended_at AS ended_at_ms, \
                    duration_ms, event_count, pageview_count, entry_path, exit_path, referrer, channel, \
                    ai_engine, utm_source, utm_medium, utm_campaign, country, device, browser, os, updated_at AS updated_at_ms \
             FROM sessions WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?3 \
             AND session_id > ?4 ORDER BY session_id LIMIT 200",
        )
        .bind(project.to_string())
        .bind(range.start_ms)
        .bind(range.end_ms)
        .bind(after)
        .fetch_all(&self.read_pool)
        .await
        .map_err(map_sqlx)?;
        rows.into_iter()
            .map(|row| {
                Ok(SessionDelta {
                    project_id: project,
                    session_id: row.try_get("session_id").map_err(map_sqlx)?,
                    profile_id: row.try_get("profile_id").map_err(map_sqlx)?,
                    device_id: row.try_get("device_id").map_err(map_sqlx)?,
                    started_at_ms: row.try_get("started_at_ms").map_err(map_sqlx)?,
                    ended_at_ms: row.try_get("ended_at_ms").map_err(map_sqlx)?,
                    duration_ms: row.try_get::<i64, _>("duration_ms").map_err(map_sqlx)? as u64,
                    event_count: row.try_get::<i32, _>("event_count").map_err(map_sqlx)? as u32,
                    pageview_count: row.try_get::<i32, _>("pageview_count").map_err(map_sqlx)? as u32,
                    entry_path: row.try_get("entry_path").map_err(map_sqlx)?,
                    exit_path: row.try_get("exit_path").map_err(map_sqlx)?,
                    referrer: row.try_get("referrer").map_err(map_sqlx)?,
                    channel: row.try_get("channel").map_err(map_sqlx)?,
                    ai_engine: row.try_get("ai_engine").map_err(map_sqlx)?,
                    utm_source: row.try_get("utm_source").map_err(map_sqlx)?,
                    utm_medium: row.try_get("utm_medium").map_err(map_sqlx)?,
                    utm_campaign: row.try_get("utm_campaign").map_err(map_sqlx)?,
                    country: row.try_get("country").map_err(map_sqlx)?,
                    device: row.try_get("device").map_err(map_sqlx)?,
                    browser: row.try_get("browser").map_err(map_sqlx)?,
                    os: row.try_get("os").map_err(map_sqlx)?,
                    updated_at_ms: row.try_get("updated_at_ms").map_err(map_sqlx)?,
                })
            })
            .collect()
    }

    async fn replay_session_ids(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<String>> {
        range.validate()?;
        sqlx::query_scalar("SELECT DISTINCT session_id FROM replay_segments WHERE project_id = ?1 AND started_at >= ?2 AND started_at < ?3 AND session_id > ?4 ORDER BY session_id LIMIT 100")
            .bind(project.to_string()).bind(range.start_ms).bind(range.end_ms).bind(after)
            .fetch_all(&self.read_pool).await.map_err(map_sqlx)
    }

    fn engine_name(&self) -> &'static str {
        "sqlite"
    }
}

/// Evaluates the deepest funnel step (0..=step_count) reached by a single user's sorted events.
/// Mirrors ClickHouse `windowFunnel` semantics by tracking concurrent attempts so an expired
/// earlier attempt does not shadow a valid later completion within `window_ms`.
fn evaluate_user_funnel(
    events: &[(i64, i64)],
    step_count: usize,
    window_ms: i64,
    order: FunnelOrder,
) -> usize {
    let mut best_level = 0usize;
    match order {
        FunnelOrder::Loose => {
            // latest_start[k] = latest step-0 timestamp that has reached step k (0-indexed)
            let mut latest_start: Vec<Option<i64>> = vec![None; step_count];
            for &(ts, mask) in events {
                // Iterate backwards so a single event matching multiple steps advances at most 1 step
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
            // In strict mode, step k must immediately follow step k-1 with zero intervening events.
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

fn compute_p95(values: &mut [f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.total_cmp(b));
    let idx = ((values.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(values.len() - 1);
    values[idx]
}

fn parse_event_row(row: sqlx::sqlite::SqliteRow) -> TrackdockResult<EnrichedEvent> {
    let source = match row.get::<String, _>("source").as_str() {
        "mobile" => EventSource::Mobile,
        "desktop" => EventSource::Desktop,
        "server" => EventSource::Server,
        "webhook" => EventSource::Webhook,
        _ => EventSource::Web,
    };
    let props_str: String = row.get("properties");
    Ok(EnrichedEvent {
        event_id: parse_uuid(row.get("event_id"))?,
        project_id: parse_uuid(row.get("project_id"))?,
        name: row.get("name"),
        source,
        profile_id: row.get("profile_id"),
        device_id: row.get("device_id"),
        session_id: row.get("session_id"),
        created_at_ms: row.get("created_at"),
        path: row.get("path"),
        origin: row.get("origin"),
        referrer: row.get("referrer"),
        channel: row.get("channel"),
        ai_engine: row.get("ai_engine"),
        utm_source: row.get("utm_source"),
        utm_medium: row.get("utm_medium"),
        utm_campaign: row.get("utm_campaign"),
        country: row.get("country"),
        region: row.get("region"),
        city: row.get("city"),
        asn: row.get("asn"),
        network_provider: row.get("network_provider"),
        device: row.get("device"),
        browser: row.get("browser"),
        os: row.get("os"),
        revenue: row.get("revenue"),
        currency: row.get("currency"),
        properties: serde_json::from_str(&props_str).unwrap_or(Value::Object(Default::default())),
    })
}

pub(crate) fn parse_uuid(s: String) -> TrackdockResult<Uuid> {
    Uuid::parse_str(&s).map_err(|e| TrackdockError::Storage(format!("invalid uuid '{s}': {e}")))
}

pub(crate) fn map_sqlx(err: sqlx::Error) -> TrackdockError {
    TrackdockError::Storage(err.to_string())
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

async fn backfill_sqlite_hourly_rollup_if_empty(pool: &SqlitePool) -> TrackdockResult<()> {
    let has_rollup: Option<i64> = sqlx::query_scalar("SELECT 1 FROM events_hourly_rollup LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(map_sqlx)?;
    if has_rollup.is_some() {
        return Ok(());
    }
    let has_events: Option<i64> = sqlx::query_scalar("SELECT 1 FROM events LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(map_sqlx)?;
    if has_events.is_none() {
        return Ok(());
    }
    let now_ms = Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT OR REPLACE INTO events_hourly_rollup (project_id, hour_ts, name, event_count, revenue_sum, updated_at) \
         SELECT project_id, (created_at / 3600000) * 3600000 AS hour_ts, name, \
                COUNT(*), COALESCE(SUM(revenue), 0.0), ?1 \
         FROM events GROUP BY project_id, hour_ts, name",
    )
    .bind(now_ms)
    .execute(pool)
    .await
    .map_err(map_sqlx)?;
    Ok(())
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

async fn backfill_sqlite_daily_dim_rollup_if_empty(pool: &SqlitePool) -> TrackdockResult<()> {
    let has_rollup: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM events_daily_dim_rollup LIMIT 1")
            .fetch_optional(pool)
            .await
            .map_err(map_sqlx)?;
    if has_rollup.is_some() {
        return Ok(());
    }
    let has_events: Option<i64> = sqlx::query_scalar("SELECT 1 FROM events LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(map_sqlx)?;
    if has_events.is_none() {
        return Ok(());
    }
    let now_ms = Utc::now().timestamp_millis();
    for dim_col in [
        "path", "referrer", "channel", "ai_engine", "country", "browser", "os", "device",
    ] {
        sqlx::query(&format!(
            "INSERT OR REPLACE INTO events_daily_dim_rollup \
                (project_id, day_ts, dim_key, dim_val, event_count, revenue_sum, updated_at) \
             SELECT project_id, (created_at / 86400000) * 86400000 AS day_ts, ?1, {dim_col}, \
                    COUNT(*), COALESCE(SUM(revenue), 0.0), ?2 \
             FROM events WHERE {dim_col} != '' \
             GROUP BY project_id, day_ts, {dim_col}"
        ))
        .bind(dim_col)
        .bind(now_ms)
        .execute(pool)
        .await
        .map_err(map_sqlx)?;
    }
    Ok(())
}

fn map_migrate(err: sqlx::migrate::MigrateError) -> TrackdockError {
    TrackdockError::Storage(err.to_string())
}

#[cfg(test)]
mod tests {
    use trackdock_core::TimeBucket;
    use super::*;
    use serde_json::json;
    use trackdock_core::SeriesSpec;

    #[tokio::test]
    async fn event_receipts_expire_by_receive_time_and_can_be_reused() {
        use trackdock_core::MetadataStore;

        let store = SqliteStore::open_in_memory().await.unwrap();
        let project = store.ensure_default_project().await.unwrap().project_id;
        let receipt_id = Uuid::now_v7();
        let event_time = 1_760_054_400_000;
        let claim = store.claim_event_id(project, receipt_id, event_time).await.unwrap().unwrap();
        let received_at = store.export_metadata_snapshot().await.unwrap()["event_receipts"][0]["received_at"]
            .as_i64().expect("server receive time must be persisted separately from event time");
        assert_eq!(claim.created_at_ms, event_time);
        assert!(received_at > event_time);
        assert_eq!(claim.received_at_ms, received_at);
        let expires_at = received_at + 7 * 86_400_000;
        store.finish_event_claim(project, receipt_id, claim, true).await.unwrap();
        store.prune_event_receipts(expires_at - 1).await.unwrap();
        assert!(store.claim_event_id(project, receipt_id, event_time + 1).await.unwrap().is_none());
        store.prune_event_receipts(expires_at).await.unwrap();
        assert_eq!(store.claim_event_id(project, receipt_id, event_time + 1).await.unwrap().unwrap().created_at_ms, event_time + 1);
    }

    fn make_synth_event(
        project_id: Uuid,
        name: &str,
        profile_id: &str,
        created_at_ms: i64,
        revenue: Option<f64>,
    ) -> EnrichedEvent {
        EnrichedEvent {
            event_id: Uuid::now_v7(),
            project_id,
            name: name.to_string(),
            source: EventSource::Web,
            profile_id: profile_id.to_string(),
            device_id: format!("dev_{profile_id}"),
            session_id: format!("sess_{profile_id}"),
            created_at_ms,
            path: "/pricing".into(),
            origin: "https://example.test".into(),
            referrer: String::new(),
            channel: "direct".into(),
            ai_engine: String::new(),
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
            revenue,
            currency: revenue.map(|_| "USD".into()),
            properties: json!({}),
        }
    }

    #[tokio::test]
    async fn hourly_rollup_fast_path_matches_exact_counts_across_unaligned_edges_idempotency_and_gdpr() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let pid = Uuid::now_v7();
        let hour0 = 1_760_054_400_000_i64; // exact day & hour boundary

        // Events across partial head edge, complete middle hours, and partial tail edge
        let e_head_excluded = make_synth_event(pid, "purchase", "synth_u1", hour0 + 100_000, Some(10.0));
        let e_head_included = make_synth_event(pid, "purchase", "synth_u1", hour0 + 1_800_000, Some(25.0));
        let e_mid_1 = make_synth_event(pid, "purchase", "synth_u1", hour0 + 3_600_000 + 500, Some(50.0));
        let e_mid_2 = make_synth_event(pid, "purchase", "synth_u2", hour0 + 7_200_000 + 500, Some(75.0));
        let e_tail_included = make_synth_event(pid, "purchase", "synth_u2", hour0 + 10_800_000 + 600_000, Some(15.0));
        let e_tail_excluded = make_synth_event(pid, "purchase", "synth_u2", hour0 + 10_800_000 + 2_400_000, Some(99.0));

        let batch = vec![
            e_head_excluded,
            e_head_included,
            e_mid_1.clone(),
            e_mid_2,
            e_tail_included,
            e_tail_excluded,
        ];
        store.insert_events(&batch, true).await.unwrap();
        // Idempotent replay of the exact same batch must NOT double-count rollups!
        store.insert_events(&batch, true).await.unwrap();

        let range = DateRange {
            start_ms: hour0 + 1_000_000,      // mid-hour0
            end_ms: hour0 + 10_800_000 + 1_200_000, // mid-hour3
            timezone: "UTC".into(),
        };
        let count_res = store
            .query_trends(&TrendQuery {
                project_id: pid,
                range: range.clone(),
                bucket: TimeBucket::Hour,
                series: vec![
                    SeriesSpec {
                        id: "cnt".into(),
                        event_name: Some("purchase".into()),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                    },
                    SeriesSpec {
                        id: "rev".into(),
                        event_name: Some("purchase".into()),
                        agg: MetricAgg::Sum,
                        agg_field: Some(FieldRef::Column(StandardColumn::Revenue)),
                        filters: vec![],
                    },
                ],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await
            .unwrap();

        let total_cnt: f64 = count_res.series[0].points.iter().map(|p| p.value).sum();
        let total_rev: f64 = count_res.series[1].points.iter().map(|p| p.value).sum();
        assert_eq!(total_cnt, 4.0, "expected 4 events across head+middle+tail without duplicate double-count");
        assert!((total_rev - 165.0).abs() < 1e-6, "expected 25+50+75+15 = 165.0, got {total_rev}");

        // GDPR delete synth_u1 must accurately decrement `events_hourly_rollup`
        let deleted = store.delete_profile_data(pid, "synth_u1").await.unwrap();
        assert_eq!(deleted, 3);

        let after_gdpr = store
            .query_trends(&TrendQuery {
                project_id: pid,
                range,
                bucket: TimeBucket::Hour,
                series: vec![
                    SeriesSpec {
                        id: "cnt".into(),
                        event_name: Some("purchase".into()),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                    },
                    SeriesSpec {
                        id: "rev".into(),
                        event_name: Some("purchase".into()),
                        agg: MetricAgg::Sum,
                        agg_field: Some(FieldRef::Column(StandardColumn::Revenue)),
                        filters: vec![],
                    },
                ],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await
            .unwrap();
        let cnt_after: f64 = after_gdpr.series[0].points.iter().map(|p| p.value).sum();
        let rev_after: f64 = after_gdpr.series[1].points.iter().map(|p| p.value).sum();
        assert_eq!(cnt_after, 2.0, "GDPR deletion must leave only synth_u2's 2 in-range events");
        assert!((rev_after - 90.0).abs() < 1e-6, "GDPR deletion must leave 75+15 = 90.0, got {rev_after}");
    }

    #[tokio::test]
    async fn long_365_day_trend_coarsens_and_runs_fast_via_rollup() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let pid = Uuid::now_v7();
        let start = 1_735_689_600_000_i64; // 2025-01-01T00:00:00Z
        let mut batch = Vec::with_capacity(365 * 4);
        for day in 0..365_i64 {
            for h in [0_i64, 6, 12, 18] {
                batch.push(make_synth_event(
                    pid,
                    "screen_view",
                    "synth_long",
                    start + day * 86_400_000 + h * 3_600_000 + 1234,
                    None,
                ));
            }
        }
        store.insert_events(&batch, true).await.unwrap();

        let t0 = std::time::Instant::now();
        let res = store
            .query_trends(&TrendQuery {
                project_id: pid,
                range: DateRange {
                    start_ms: start,
                    end_ms: start + 365 * 86_400_000,
                    timezone: "UTC".into(),
                },
                bucket: TimeBucket::Hour, // requested Hour on 365d -> auto-coarsens to Day
                series: vec![SeriesSpec {
                    id: "views".into(),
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
        let elapsed = t0.elapsed();

        assert_eq!(res.series[0].points.len(), 365);
        let total: f64 = res.series[0].points.iter().map(|p| p.value).sum();
        assert_eq!(total, (365 * 4) as f64);
        assert!(
            elapsed < Duration::from_secs(1),
            "365d rollup trend should finish in milliseconds, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn daily_dim_rollup_fast_path_matches_unaligned_edges_idempotency_and_gdpr() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let pid = Uuid::now_v7();
        let day0 = 1_760_054_400_000_i64; // exact UTC midnight

        let mut e_head_out = make_synth_event(pid, "screen_view", "synth_a", day0 + 3_600_000, Some(5.0));
        e_head_out.country = "DE".into();
        let mut e_head_in = make_synth_event(pid, "screen_view", "synth_a", day0 + 43_200_000, Some(20.0));
        e_head_in.country = "US".into();
        let mut e_mid_1 = make_synth_event(pid, "purchase", "synth_a", day0 + 86_400_000 + 1000, Some(50.0));
        e_mid_1.country = "US".into();
        let mut e_mid_2 = make_synth_event(pid, "purchase", "synth_b", day0 + 2 * 86_400_000 + 1000, Some(30.0));
        e_mid_2.country = "JP".into();
        let mut e_tail_in = make_synth_event(pid, "screen_view", "synth_b", day0 + 3 * 86_400_000 + 3_600_000, Some(10.0));
        e_tail_in.country = "US".into();
        let mut e_tail_out = make_synth_event(pid, "screen_view", "synth_b", day0 + 3 * 86_400_000 + 50_000_000, Some(99.0));
        e_tail_out.country = "JP".into();

        let batch = vec![e_head_out, e_head_in, e_mid_1, e_mid_2, e_tail_in, e_tail_out];
        store.insert_events(&batch, true).await.unwrap();
        // Idempotent replay must not double-count daily dim rollups
        store.insert_events(&batch, true).await.unwrap();

        let range = DateRange {
            start_ms: day0 + 21_600_000,               // 06:00 day0
            end_ms: day0 + 3 * 86_400_000 + 21_600_000, // 06:00 day3
            timezone: "UTC".into(),
        };
        let res = store
            .query_breakdown(&BreakdownQuery {
                project_id: pid,
                range: range.clone(),
                event_name: None,
                dimension: FieldRef::Column(StandardColumn::Country),
                agg: MetricAgg::Count,
                agg_field: None,
                filters: vec![],
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(res.rows.len(), 2);
        assert_eq!(res.rows[0].key, "US");
        assert_eq!(res.rows[0].value, 3.0);
        assert_eq!(res.rows[1].key, "JP");
        assert_eq!(res.rows[1].value, 1.0);

        // GDPR erase synth_a -> only synth_b's US(1) + JP(1) remain in range
        store.delete_profile_data(pid, "synth_a").await.unwrap();
        let after = store
            .query_breakdown(&BreakdownQuery {
                project_id: pid,
                range,
                event_name: None,
                dimension: FieldRef::Column(StandardColumn::Country),
                agg: MetricAgg::Sum,
                agg_field: Some(FieldRef::Column(StandardColumn::Revenue)),
                filters: vec![],
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(after.rows.len(), 2);
        assert_eq!(after.rows[0].key, "JP");
        assert!((after.rows[0].value - 30.0).abs() < 1e-6);
        assert_eq!(after.rows[1].key, "US");
        assert!((after.rows[1].value - 10.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn parallel_multi_series_trends_and_step1_funnel_prefilter_stay_exact() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let pid = Uuid::now_v7();
        let t0 = 1_760_054_400_000_i64;

        let batch = vec![
            make_synth_event(pid, "pricing_viewed", "synth_buyer", t0 + 1_000, None),
            make_synth_event(pid, "signup", "synth_buyer", t0 + 5_000, None),
            make_synth_event(pid, "purchase", "synth_buyer", t0 + 10_000, Some(99.0)),
            // Noise users who never hit Step 1 must not pollute funnel counts
            make_synth_event(pid, "signup", "synth_noise", t0 + 2_000, None),
            make_synth_event(pid, "purchase", "synth_noise", t0 + 3_000, Some(10.0)),
        ];
        store.insert_events(&batch, true).await.unwrap();

        let range = DateRange {
            start_ms: t0,
            end_ms: t0 + 3_600_000,
            timezone: "UTC".into(),
        };
        let funnel = store
            .query_funnel(&FunnelQuery {
                project_id: pid,
                range: range.clone(),
                steps: vec![
                    trackdock_core::FunnelStep {
                        label: "Pricing".into(),
                        event_name: "pricing_viewed".into(),
                        filters: vec![],
                    },
                    trackdock_core::FunnelStep {
                        label: "Signup".into(),
                        event_name: "signup".into(),
                        filters: vec![],
                    },
                    trackdock_core::FunnelStep {
                        label: "Purchase".into(),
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
        assert_eq!(funnel.steps[0].users, 1);
        assert_eq!(funnel.steps[1].users, 1);
        assert_eq!(funnel.steps[2].users, 1);

        let trends = store
            .query_trends(&TrendQuery {
                project_id: pid,
                range,
                bucket: TimeBucket::Hour,
                series: vec![
                    SeriesSpec {
                        id: "s_pricing".into(),
                        event_name: Some("pricing_viewed".into()),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                    },
                    SeriesSpec {
                        id: "s_signup".into(),
                        event_name: Some("signup".into()),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                    },
                    SeriesSpec {
                        id: "s_rev".into(),
                        event_name: Some("purchase".into()),
                        agg: MetricAgg::Sum,
                        agg_field: Some(FieldRef::Column(StandardColumn::Revenue)),
                        filters: vec![],
                    },
                ],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(trends.series.len(), 3);
        assert_eq!(trends.series[0].id, "s_pricing");
        assert_eq!(trends.series[0].points[0].value, 1.0);
        assert_eq!(trends.series[1].id, "s_signup");
        assert_eq!(trends.series[1].points[0].value, 2.0);
        assert_eq!(trends.series[2].id, "s_rev");
        assert!((trends.series[2].points[0].value - 109.0).abs() < 1e-6);
    }
}
