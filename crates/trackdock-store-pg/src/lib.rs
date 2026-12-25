mod compiler;
mod meta;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::Value;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Postgres, QueryBuilder, Row};
use tracing::{debug, info};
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
    agg_sql_expr, field_text_expr, push_filters, push_single_filter, RESOLVED_PROFILE_EXPR,
};

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("../../migrations/postgres");

/// L1 PostgreSQL store implementing both `MetadataStore` and `EventStore`.
/// Uses native `UUID`, `JSONB`, range-partitioned `events`, and batched multi-row inserts.
#[derive(Clone)]
pub struct PgStore {
    pub(crate) pool: PgPool,
    pub(crate) meta_orm: SeaOrmMetadataStore,
}

impl PgStore {
    async fn maintain(
        &self,
        project: Option<Uuid>,
        retention_days: u32,
    ) -> TrackdockResult<MaintenanceStats> {
        let now_ms = Utc::now().timestamp_millis();
        // Ensure upcoming daily child partitions exist before traffic arrives.
        ensure_pg_daily_partitions(&self.pool, now_ms).await;

        let cutoff = now_ms - (retention_days as i64) * 86_400_000;
        // Prefer O(1) metadata `DROP TABLE` for expired `events_YYYYMMDD` child partitions
        // to avoid PostgreSQL VACUUM bloat on large historical ranges.
        let dropped_partitions = if project.is_none() {
            drop_expired_pg_daily_partitions(&self.pool, cutoff).await
        } else {
            0
        };

        // Clean any remaining straggler rows (e.g. from `events_default`).
        let res = sqlx::query(
            "DELETE FROM events WHERE ($2::uuid IS NULL OR project_id = $2) AND created_at < $1",
        )
        .bind(cutoff)
        .bind(&project)
        .execute(&self.pool)
        .await
        .map_err(map_sqlx)?;
        let _ = sqlx::query(
            "DELETE FROM sessions WHERE ($2::uuid IS NULL OR project_id = $2) AND ended_at < $1",
        )
        .bind(cutoff)
        .bind(&project)
        .execute(&self.pool)
        .await
        .map_err(map_sqlx)?;
        let _ = sqlx::query("DELETE FROM ai_crawler_hits WHERE ($2::uuid IS NULL OR project_id = $2) AND created_at < $1")
            .bind(cutoff)
            .bind(&project)
            .execute(&self.pool)
            .await.map_err(map_sqlx)?;
        let _ = sqlx::query("DELETE FROM events_hourly_rollup WHERE ($2::uuid IS NULL OR project_id = $2) AND hour_ts < $1")
            .bind((cutoff / 3_600_000) * 3_600_000)
            .bind(&project)
            .execute(&self.pool)
            .await.map_err(map_sqlx)?;
        let _ = sqlx::query("DELETE FROM events_daily_dim_rollup WHERE ($2::uuid IS NULL OR project_id = $2) AND day_ts < $1")
            .bind((cutoff / 86_400_000) * 86_400_000)
            .bind(&project)
            .execute(&self.pool)
            .await.map_err(map_sqlx)?;
        let _ = sqlx::query("DELETE FROM replay_segments WHERE ($2::uuid IS NULL OR project_id = $2) AND started_at < $1")
            .bind(cutoff)
            .bind(&project)
            .execute(&self.pool)
            .await.map_err(map_sqlx)?;
        Ok(MaintenanceStats {
            deleted_events: res.rows_affected(),
            dropped_partitions,
        })
    }

    pub async fn connect(database_url: &str) -> TrackdockResult<Self> {
        let pool = PgPoolOptions::new()
            .max_connections(16)
            .acquire_timeout(Duration::from_secs(10))
            .connect(database_url)
            .await
            .map_err(map_sqlx)?;

        MIGRATOR.run(&pool).await.map_err(map_migrate)?;
        backfill_pg_hourly_rollup_if_empty(&pool).await?;
        backfill_pg_daily_dim_rollup_if_empty(&pool).await?;
        ensure_pg_daily_partitions(&pool, Utc::now().timestamp_millis()).await;
        info!("initialized L1 PostgreSQL store (SeaORM metadata + partitioned events)");
        let meta_orm = SeaOrmMetadataStore::from_pg_pool(pool.clone());
        Ok(Self { pool, meta_orm })
    }

    async fn query_metrics_window(
        &self,
        project_id: Uuid,
        range: &DateRange,
        filters: &[FilterRule],
    ) -> TrackdockResult<MetricsResult> {
        let mut qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT \
                COUNT(*) AS total_events, \
                COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) AS unique_visitors, \
                COUNT(DISTINCT NULLIF(session_id, '')) AS total_sessions, \
                COALESCE(SUM(CASE WHEN name = 'screen_view' THEN 1 ELSE 0 END), 0) AS pageviews \
             FROM events WHERE project_id = "
        ));
        qb.push_bind(project_id);
        qb.push(" AND created_at >= ");
        qb.push_bind(range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(range.end_ms);
        push_filters(&mut qb, filters)?;

        let mut revenue_qb=QueryBuilder::<Postgres>::new(
            "SELECT COALESCE(NULLIF(currency,''),'XXX') AS unit, SUM(revenue) AS amount FROM events WHERE project_id = ");
        revenue_qb
            .push_bind(project_id)
            .push(" AND created_at >= ")
            .push_bind(range.start_ms)
            .push(" AND created_at < ")
            .push_bind(range.end_ms)
            .push(" AND revenue IS NOT NULL");
        push_filters(&mut revenue_qb, filters)?;
        revenue_qb.push(" GROUP BY COALESCE(NULLIF(currency,''),'XXX')");

        let mut sess_qb = QueryBuilder::<Postgres>::new(
            "SELECT \
                COUNT(*) AS sess_cnt, \
                COALESCE(AVG(duration_ms) FILTER (WHERE duration_ms >= 1000), 0.0)::DOUBLE PRECISION AS avg_dur, \
                COALESCE(SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END), 0) AS bounced \
             FROM sessions WHERE project_id = ",
        );
        sess_qb.push_bind(project_id);
        sess_qb.push(" AND started_at >= ");
        sess_qb.push_bind(range.start_ms);
        sess_qb.push(" AND started_at < ");
        sess_qb.push_bind(range.end_ms);

        if !filters.is_empty() {
            sess_qb.push(
                " AND session_id IN (SELECT DISTINCT session_id FROM events WHERE project_id = ",
            );
            sess_qb.push_bind(project_id);
            sess_qb.push(" AND created_at >= ");
            sess_qb.push_bind(range.start_ms);
            sess_qb.push(" AND created_at < ");
            sess_qb.push_bind(range.end_ms);
            sess_qb.push(" AND session_id != ''");
            push_filters(&mut sess_qb, filters)?;
            sess_qb.push(")");
        }

        let (revenue_rows, row, srow) = tokio::try_join!(
            async {
                revenue_qb
                    .build()
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_sqlx)
            },
            async { qb.build().fetch_one(&self.pool).await.map_err(map_sqlx) },
            async {
                sess_qb
                    .build()
                    .fetch_one(&self.pool)
                    .await
                    .map_err(map_sqlx)
            }
        )?;

        let sess_cnt = srow.get::<i64, _>("sess_cnt");
        let bounced = srow.get::<i64, _>("bounced");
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
            total_events: row.get::<i64, _>("total_events").max(0) as u64,
            unique_visitors: row.get::<i64, _>("unique_visitors").max(0) as u64,
            total_sessions: row.get::<i64, _>("total_sessions").max(0) as u64,
            pageviews: row.get::<i64, _>("pageviews").max(0) as u64,
            bounce_rate,
            avg_session_duration_ms: srow.get::<f64, _>("avg_dur"),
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
impl EventStore for PgStore {
    async fn has_events(&self) -> TrackdockResult<bool> {
        Ok(sqlx::query("SELECT 1 FROM events LIMIT 1")
            .fetch_optional(&self.pool)
            .await
            .map_err(map_sqlx)?
            .is_some())
    }

    async fn has_project_events(&self, project_id: Uuid) -> TrackdockResult<bool> {
        Ok(
            sqlx::query("SELECT 1 FROM events WHERE project_id = $1 LIMIT 1")
                .bind(project_id)
                .fetch_optional(&self.pool)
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
        // Chunk to stay comfortably below PostgreSQL's 65,535 bind-parameter limit (27 cols * 250 = 6,750).
        let now_ms = Utc::now().timestamp_millis();
        for chunk in batch.chunks(250) {
            let mut qb = QueryBuilder::<Postgres>::new(
                "WITH inserted AS (INSERT INTO events ( \
                    event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
                 ) ",
            );
            qb.push_values(chunk, |mut b, e| {
                b.push_bind(e.event_id)
                    .push_bind(e.project_id)
                    .push_bind(&e.name)
                    .push_bind(e.source.as_str())
                    .push_bind(&e.profile_id)
                    .push_bind(&e.device_id)
                    .push_bind(&e.session_id)
                    .push_bind(e.created_at_ms)
                    .push_bind(&e.path)
                    .push_bind(&e.origin)
                    .push_bind(&e.referrer)
                    .push_bind(&e.channel)
                    .push_bind(&e.ai_engine)
                    .push_bind(&e.utm_source)
                    .push_bind(&e.utm_medium)
                    .push_bind(&e.utm_campaign)
                    .push_bind(&e.country)
                    .push_bind(&e.region)
                    .push_bind(&e.city)
                    .push_bind(&e.asn)
                    .push_bind(&e.network_provider)
                    .push_bind(&e.device)
                    .push_bind(&e.browser)
                    .push_bind(&e.os)
                    .push_bind(e.revenue)
                    .push_bind(&e.currency)
                    .push_bind(&e.properties);
            });
            if idempotent {
                qb.push(" ON CONFLICT (created_at, event_id) DO NOTHING");
            }
            // Atomically update BOTH `events_hourly_rollup` and `events_daily_dim_rollup`
            // from ONLY actually-inserted rows so idempotent retries never double-count.
            qb.push(
                " RETURNING project_id, \
                    ((created_at / 3600000) * 3600000)::BIGINT AS hour_ts, \
                    ((created_at / 86400000) * 86400000)::BIGINT AS day_ts, \
                    name, path, referrer, channel, ai_engine, country, browser, os, device, \
                    COALESCE(revenue, 0.0)::DOUBLE PRECISION AS rev), \
                 up_hourly AS ( \
                    INSERT INTO events_hourly_rollup (project_id, hour_ts, name, event_count, revenue_sum, updated_at) \
                    SELECT project_id, hour_ts, name, COUNT(*)::BIGINT, COALESCE(SUM(rev), 0.0)::DOUBLE PRECISION, ",
            );
            qb.push_bind(now_ms);
            qb.push(
                " FROM inserted GROUP BY project_id, hour_ts, name \
                  ON CONFLICT (project_id, hour_ts, name) DO UPDATE SET \
                    event_count = events_hourly_rollup.event_count + EXCLUDED.event_count, \
                    revenue_sum = events_hourly_rollup.revenue_sum + EXCLUDED.revenue_sum, \
                    updated_at = EXCLUDED.updated_at \
                 ) \
                 INSERT INTO events_daily_dim_rollup (project_id, day_ts, dim_key, dim_val, event_count, revenue_sum, updated_at) \
                 SELECT i.project_id, i.day_ts, d.dim_key, d.dim_val, COUNT(*)::BIGINT, COALESCE(SUM(i.rev), 0.0)::DOUBLE PRECISION, ",
            );
            qb.push_bind(now_ms);
            qb.push(
                " FROM inserted i \
                 CROSS JOIN LATERAL (VALUES \
                    ('path', i.path), ('referrer', i.referrer), ('channel', i.channel), \
                    ('ai_engine', i.ai_engine), ('country', i.country), ('browser', i.browser), \
                    ('os', i.os), ('device', i.device) \
                 ) AS d(dim_key, dim_val) \
                 WHERE d.dim_val != '' \
                 GROUP BY i.project_id, i.day_ts, d.dim_key, d.dim_val \
                 ON CONFLICT (project_id, day_ts, dim_key, dim_val) DO UPDATE SET \
                    event_count = events_daily_dim_rollup.event_count + EXCLUDED.event_count, \
                    revenue_sum = events_daily_dim_rollup.revenue_sum + EXCLUDED.revenue_sum, \
                    updated_at = EXCLUDED.updated_at",
            );
            qb.build().execute(&self.pool).await.map_err(map_sqlx)?;
        }
        Ok(())
    }

    async fn upsert_sessions(&self, batch: &[SessionDelta]) -> TrackdockResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await.map_err(map_sqlx)?;
        for s in batch {
            sqlx::query(
                "INSERT INTO sessions ( \
                    project_id, session_id, profile_id, device_id, started_at, ended_at, duration_ms, \
                    event_count, pageview_count, entry_path, exit_path, referrer, channel, ai_engine, \
                    utm_source, utm_medium, utm_campaign, country, device, browser, os, updated_at \
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) \
                 ON CONFLICT (project_id, session_id) DO UPDATE SET \
                    profile_id = EXCLUDED.profile_id, \
                    started_at = LEAST(sessions.started_at, EXCLUDED.started_at), \
                    ended_at = GREATEST(sessions.ended_at, EXCLUDED.ended_at), \
                    duration_ms = GREATEST(sessions.ended_at, EXCLUDED.ended_at) - LEAST(sessions.started_at, EXCLUDED.started_at), \
                    event_count = GREATEST(sessions.event_count, EXCLUDED.event_count), \
                    pageview_count = GREATEST(sessions.pageview_count, EXCLUDED.pageview_count), \
                    referrer = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.referrer ELSE sessions.referrer END, \
                    channel = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.channel ELSE sessions.channel END, \
                    ai_engine = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.ai_engine ELSE sessions.ai_engine END, \
                    utm_source = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.utm_source ELSE sessions.utm_source END, \
                    utm_medium = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.utm_medium ELSE sessions.utm_medium END, \
                    utm_campaign = CASE WHEN excluded.started_at < sessions.started_at THEN excluded.utm_campaign ELSE sessions.utm_campaign END, \
                    entry_path = CASE \
                        WHEN EXCLUDED.started_at < sessions.started_at AND EXCLUDED.entry_path != '' THEN EXCLUDED.entry_path \
                        WHEN sessions.entry_path = '' THEN EXCLUDED.entry_path \
                        ELSE sessions.entry_path \
                    END, \
                    exit_path = CASE \
                        WHEN EXCLUDED.ended_at >= sessions.ended_at AND EXCLUDED.exit_path != '' THEN EXCLUDED.exit_path \
                        ELSE sessions.exit_path \
                    END, \
                    updated_at = GREATEST(sessions.updated_at, EXCLUDED.updated_at)",
            )
            .bind(s.project_id)
            .bind(&s.session_id)
            .bind(&s.profile_id)
            .bind(&s.device_id)
            .bind(s.started_at_ms)
            .bind(s.ended_at_ms)
            .bind(s.duration_ms as i64)
            .bind(s.event_count as i32)
            .bind(s.pageview_count as i32)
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
        let mut tx = self.pool.begin().await.map_err(map_sqlx)?;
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
                    sqlx::query(
                        "INSERT INTO profiles ( \
                            project_id, profile_id, email, first_name, last_name, avatar, properties, \
                            first_seen, last_seen, updated_at \
                         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$8) \
                         ON CONFLICT (project_id, profile_id) DO UPDATE SET \
                            email = COALESCE(EXCLUDED.email, profiles.email), \
                            first_name = COALESCE(EXCLUDED.first_name, profiles.first_name), \
                            last_name = COALESCE(EXCLUDED.last_name, profiles.last_name), \
                            avatar = COALESCE(EXCLUDED.avatar, profiles.avatar), \
                            properties = profiles.properties || EXCLUDED.properties, \
                            first_seen = LEAST(profiles.first_seen, EXCLUDED.first_seen), \
                            last_seen = GREATEST(profiles.last_seen, EXCLUDED.last_seen), \
                            updated_at = EXCLUDED.updated_at",
                    )
                    .bind(project_id)
                    .bind(profile_id)
                    .bind(email)
                    .bind(first_name)
                    .bind(last_name)
                    .bind(avatar)
                    .bind(properties)
                    .bind(*seen_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx)?;

                    if let Some(dev_id) = device_id.as_deref().filter(|s| !s.is_empty()) {
                        sqlx::query(
                            "INSERT INTO identity_map (project_id, device_id, profile_id, created_at, updated_at) \
                             VALUES ($1, $2, $3, $4, $4) \
                             ON CONFLICT (project_id, device_id) DO UPDATE SET \
                                profile_id = EXCLUDED.profile_id, updated_at = EXCLUDED.updated_at",
                        )
                        .bind(project_id)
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
                    let claim = sqlx::query("INSERT INTO counter_operations (project_id, profile_id, operation_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
                        .bind(project_id).bind(profile_id).bind(operation_id)
                        .execute(&mut *tx).await.map_err(map_sqlx)?;
                    if claim.rows_affected() == 0 {
                        continue;
                    }
                    sqlx::query(
                        "INSERT INTO profile_counters (project_id, profile_id, metric_key, value, updated_at) \
                         VALUES ($1, $2, $3, $4, $5) \
                         ON CONFLICT (project_id, profile_id, metric_key) DO UPDATE SET \
                            value = profile_counters.value + EXCLUDED.value, \
                            updated_at = EXCLUDED.updated_at",
                    )
                    .bind(project_id)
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
                         VALUES ($1, $2, $3, $4, $4) \
                         ON CONFLICT (project_id, device_id) DO UPDATE SET \
                            profile_id = EXCLUDED.profile_id, updated_at = EXCLUDED.updated_at",
                    )
                    .bind(project_id)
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
        for chunk in batch.chunks(250) {
            let mut qb = QueryBuilder::<Postgres>::new(
                "INSERT INTO ai_crawler_hits ( \
                    hit_id, project_id, bot_name, bot_category, verification, network, method, path, status_code, \
                    latency_ms, response_bytes, user_agent, created_at \
                 ) ",
            );
            qb.push_values(chunk, |mut b, h| {
                b.push_bind(h.hit_id)
                    .push_bind(h.project_id)
                    .push_bind(&h.bot_name)
                    .push_bind(&h.bot_category)
                    .push_bind(h.verification.as_str())
                    .push_bind(&h.network)
                    .push_bind(&h.method)
                    .push_bind(&h.path)
                    .push_bind(h.status_code as i32)
                    .push_bind(h.latency_ms as i32)
                    .push_bind(h.response_bytes as i32)
                    .push_bind(&h.user_agent)
                    .push_bind(h.created_at_ms);
            });
            qb.push(" ON CONFLICT (hit_id) DO NOTHING");
            qb.build().execute(&self.pool).await.map_err(map_sqlx)?;
        }
        Ok(())
    }

    async fn insert_replay_segment(&self, seg: &ReplaySegment) -> TrackdockResult<()> {
        sqlx::query(
            "INSERT INTO replay_segments ( \
                segment_id, project_id, session_id, profile_id, seq, started_at, ended_at, \
                event_count, payload_json, created_at \
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) \
             ON CONFLICT (segment_id) DO NOTHING",
        )
        .bind(seg.segment_id)
        .bind(seg.project_id)
        .bind(&seg.session_id)
        .bind(&seg.profile_id)
        .bind(seg.seq as i32)
        .bind(seg.started_at_ms)
        .bind(seg.ended_at_ms)
        .bind(seg.event_count as i32)
        .bind(&seg.payload)
        .bind(seg.created_at_ms)
        .execute(&self.pool)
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
        let online_since = now_ms - 5 * 60_000;
        let chart_since = now_ms - 30 * 60_000;

        let online_row = sqlx::query(&format!(
            "SELECT \
                COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) AS online_visitors, \
                COUNT(DISTINCT CASE WHEN ai_engine != '' THEN {RESOLVED_PROFILE_EXPR} END) AS ai_online, \
                COUNT(DISTINCT NULLIF(session_id, '')) AS active_sessions \
             FROM events WHERE project_id = $1 AND created_at >= $2 AND created_at <= $3 \
               AND COALESCE(properties->>'__bot', '') != '1'"
        ))
        .bind(project_id)
        .bind(online_since)
        .bind(now_ms)
        .fetch_one(&self.pool)
        .await
        .map_err(map_sqlx)?;

        let bucket_rows = sqlx::query(
            "SELECT ((created_at - $1) / 60000)::BIGINT AS minute_idx, COUNT(*) AS cnt \
             FROM events WHERE project_id = $2 AND created_at >= $1 AND created_at < $3 \
               AND COALESCE(properties->>'__bot', '') != '1' \
             GROUP BY minute_idx",
        )
        .bind(chart_since)
        .bind(project_id)
        .bind(now_ms)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx)?;

        let mut per_minute = vec![0u64; 30];
        for r in bucket_rows {
            let idx = r.get::<i64, _>("minute_idx");
            if (0..30).contains(&idx) {
                per_minute[idx as usize] = r.get::<i64, _>("cnt").max(0) as u64;
            }
        }

        Ok(LiveStatsResult {
            online_visitors: online_row.get::<i64, _>("online_visitors").max(0) as u64,
            ai_online_visitors: online_row.get::<i64, _>("ai_online").max(0) as u64,
            active_sessions: online_row.get::<i64, _>("active_sessions").max(0) as u64,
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
                    .map_err(|e| TrackdockError::Internal(format!("pg trend task join: {e}")))??;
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

        let breakdown_expr = match &q.breakdown {
            Some(field) => Some(field_text_expr(field)?),
            None => None,
        };

        let (first_full_hour, last_full_hour) = full_hour_bounds(q.range.start_ms, q.range.end_ms);
        let mut series_results = Vec::new();
        for s in &q.series {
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

            let mut grouped: HashMap<String, HashMap<i64, f64>> = HashMap::new();
            if let Some(col) = rollup_col.filter(|_| first_full_hour < last_full_hour) {
                let mut map: HashMap<i64, f64> = HashMap::new();
                let ev_filter = s
                    .event_name
                    .as_deref()
                    .filter(|n| !n.is_empty() && *n != "$all");

                // 1. Complete hours served from O(hours) `events_hourly_rollup`.
                let mut rqb = QueryBuilder::<Postgres>::new(format!(
                    "SELECT (({hour} / {bucket_ms}) * {bucket_ms})::BIGINT AS bucket_ms, \
                            COALESCE(SUM({col}), 0.0)::DOUBLE PRECISION AS val \
                     FROM events_hourly_rollup WHERE project_id = "
                ));
                rqb.push_bind(q.project_id);
                rqb.push(" AND hour_ts >= ");
                rqb.push_bind(first_full_hour);
                rqb.push(" AND hour_ts < ");
                rqb.push_bind(last_full_hour);
                if let Some(ev_name) = ev_filter {
                    rqb.push(" AND name = ");
                    rqb.push_bind(ev_name);
                }
                rqb.push(" GROUP BY bucket_ms");
                for r in rqb.build().fetch_all(&self.pool).await.map_err(map_sqlx)? {
                    let b_ts: i64 = r.get("bucket_ms");
                    let val: f64 = r.get("val");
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
                    let mut eqb = QueryBuilder::<Postgres>::new(format!(
                        "SELECT (({event} / {bucket_ms}) * {bucket_ms})::BIGINT AS bucket_ms, \
                                {agg_expr} AS val FROM events WHERE project_id = "
                    ));
                    eqb.push_bind(q.project_id);
                    eqb.push(" AND created_at >= ");
                    eqb.push_bind(edge_start);
                    eqb.push(" AND created_at < ");
                    eqb.push_bind(edge_end);
                    if let Some(ev_name) = ev_filter {
                        eqb.push(" AND name = ");
                        eqb.push_bind(ev_name);
                    }
                    eqb.push(" GROUP BY bucket_ms");
                    for r in eqb.build().fetch_all(&self.pool).await.map_err(map_sqlx)? {
                        let b_ts: i64 = r.get("bucket_ms");
                        let val: f64 = r.get("val");
                        *map.entry(b_ts).or_insert(0.0) += val;
                    }
                }
                grouped.insert(String::new(), map);
            } else {
                let agg_expr = agg_sql_expr(s.agg, s.agg_field.as_ref())?;
                let mut qb = QueryBuilder::<Postgres>::new(format!(
                    "SELECT (({event} / {bucket_ms}) * {bucket_ms})::BIGINT AS bucket_ms, "
                ));
                if let Some(ref b_expr) = breakdown_expr {
                    qb.push(format!("COALESCE(NULLIF({b_expr}, ''), '(none)') AS bval, "));
                } else {
                    qb.push("'' AS bval, ");
                }
                qb.push(format!("{agg_expr} AS val FROM events WHERE project_id = "));
                qb.push_bind(q.project_id);
                qb.push(" AND created_at >= ");
                qb.push_bind(q.range.start_ms);
                qb.push(" AND created_at < ");
                qb.push_bind(q.range.end_ms);
                if let Some(ref ev_name) = s.event_name {
                    if !ev_name.is_empty() && ev_name != "$all" {
                        qb.push(" AND name = ");
                        qb.push_bind(ev_name);
                    }
                }
                push_filters(&mut qb, &s.filters)?;
                qb.push(" GROUP BY bucket_ms, bval ORDER BY bucket_ms ASC");

                let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
                for r in rows {
                    let bval: String = r.get("bval");
                    let b_ts: i64 = r.get("bucket_ms");
                    let val: f64 = r.get("val");
                    grouped.entry(bval).or_default().insert(b_ts, val);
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
        q.range.validate()?;
        if q.steps.len() < 2 {
            return Err(TrackdockError::InvalidInput(
                "funnel requires at least 2 steps".into(),
            ));
        }

        let mut qb = QueryBuilder::<Postgres>::new("");
        if matches!(q.order, FunnelOrder::Loose) {
            let first_step = &q.steps[0];
            qb.push(format!(
                "WITH step1_users AS (SELECT DISTINCT {RESOLVED_PROFILE_EXPR} AS uid \
                 FROM events WHERE project_id = "
            ));
            qb.push_bind(q.project_id);
            qb.push(" AND created_at >= ");
            qb.push_bind(q.range.start_ms);
            qb.push(" AND created_at < ");
            qb.push_bind(q.range.end_ms);
            qb.push(" AND name = ");
            qb.push_bind(&first_step.event_name);
            for f in &first_step.filters {
                qb.push(" AND ");
                push_single_filter(&mut qb, f)?;
            }
            qb.push(") ");
        }
        qb.push(format!(
            "SELECT {RESOLVED_PROFILE_EXPR} AS uid, created_at, "
        ));
        for (idx, step) in q.steps.iter().enumerate() {
            if idx > 0 {
                qb.push(", ");
            }
            qb.push("CASE WHEN name = ");
            qb.push_bind(&step.event_name);
            for f in &step.filters {
                qb.push(" AND ");
                push_single_filter(&mut qb, f)?;
            }
            qb.push(format!(" THEN 1 ELSE 0 END AS m_{idx}"));
        }
        qb.push(" FROM events WHERE project_id = ");
        qb.push_bind(q.project_id);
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
        qb.push(" ORDER BY uid ASC, created_at ASC, event_id ASC");

        let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
        let step_count = q.steps.len();
        let window_ms = (q.window_seconds as i64).saturating_mul(1000);

        let mut by_user: HashMap<String, Vec<(i64, Vec<bool>)>> = HashMap::new();
        for r in rows {
            let uid: String = r.get("uid");
            let ts: i64 = r.get("created_at");
            let mut flags = Vec::with_capacity(step_count);
            for idx in 0..step_count {
                let col_name = format!("m_{idx}");
                flags.push(r.get::<i32, _>(col_name.as_str()) != 0);
            }
            by_user.entry(uid).or_default().push((ts, flags));
        }

        let mut reached = vec![0u64; step_count];
        for events in by_user.values() {
            let max_step = evaluate_user_funnel(events, step_count, window_ms, q.order);
            for slot in reached.iter_mut().take(max_step) {
                *slot += 1;
            }
        }

        let first = reached.first().copied().unwrap_or(0);
        let steps = q
            .steps
            .iter()
            .enumerate()
            .map(|(idx, s)| {
                let users = reached[idx];
                let conversion_rate = if first > 0 {
                    (users as f64 / first as f64) * 100.0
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
        let period_ms = q.period.duration_ms();
        let periods = q.periods.clamp(1, 30) as usize;
        let scan_end = q.range.end_ms.saturating_add(periods as i64 * period_ms);
        let buckets = trackdock_core::TimeBuckets::new(&q.range, q.period, scan_end)?;
        let event = buckets.local_expr("created_at");
        let as_of_ms = buckets.local_ms(trackdock_core::retention_observation_cutoff_ms(
            q.range.end_ms, scan_end, Utc::now().timestamp_millis(),
        ));

        let mut start_qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT {RESOLVED_PROFILE_EXPR} AS uid, MIN(created_at) AS first_ts \
             FROM events WHERE project_id = "
        ));
        start_qb.push_bind(q.project_id);
        start_qb.push(" AND created_at >= ");
        start_qb.push_bind(q.range.start_ms);
        start_qb.push(" AND created_at < ");
        start_qb.push_bind(q.range.end_ms);
        if !q.start_event.event_name.is_empty() && q.start_event.event_name != "$all" {
            start_qb.push(" AND name = ");
            start_qb.push_bind(&q.start_event.event_name);
        }
        push_filters(&mut start_qb, &q.start_event.filters)?;
        start_qb.push(" GROUP BY uid");

        let start_rows = start_qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx)?;
        if start_rows.is_empty() {
            return Ok(RetentionResult {
                cohorts: Vec::new(),
            });
        }

        let mut user_cohort: HashMap<String, i64> = HashMap::new();
        let mut cohorts_map: BTreeMap<i64, HashSet<String>> = BTreeMap::new();
        for r in start_rows {
            let uid: String = r.get("uid");
            let first_ts: i64 = r.get("first_ts");
            let cohort_ms = (buckets.local_ms(first_ts) / period_ms) * period_ms;
            user_cohort.insert(uid.clone(), cohort_ms);
            cohorts_map.entry(cohort_ms).or_default().insert(uid);
        }

        let mut ret_qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT DISTINCT {RESOLVED_PROFILE_EXPR} AS uid, (({event} / {period_ms}) * {period_ms})::BIGINT AS bucket_ms \
             FROM events WHERE project_id = "
        ));
        ret_qb.push_bind(q.project_id);
        ret_qb.push(" AND created_at >= ");
        ret_qb.push_bind(q.range.start_ms);
        ret_qb.push(" AND created_at < ");
        ret_qb.push_bind(scan_end);
        if let Some(ref ret_step) = q.return_event {
            if !ret_step.event_name.is_empty() && ret_step.event_name != "$all" {
                ret_qb.push(" AND name = ");
                ret_qb.push_bind(&ret_step.event_name);
            }
            push_filters(&mut ret_qb, &ret_step.filters)?;
        }

        let ret_rows = ret_qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
        let mut retained_sets: BTreeMap<i64, Vec<HashSet<String>>> = cohorts_map
            .keys()
            .map(|&c| (c, vec![HashSet::new(); periods]))
            .collect();
        for (c, members) in &cohorts_map {
            if let Some(buckets) = retained_sets.get_mut(c) {
                buckets[0] = members.clone();
            }
        }
        for r in ret_rows {
            let uid: String = r.get("uid");
            let bucket_ms: i64 = r.get("bucket_ms");
            if let Some(&cohort_ms) = user_cohort.get(&uid) {
                let offset = (bucket_ms - cohort_ms) / period_ms;
                if offset >= 1 && (offset as usize) < periods {
                    if let Some(buckets) = retained_sets.get_mut(&cohort_ms) {
                        buckets[offset as usize].insert(uid);
                    }
                }
            }
        }

        let cohorts = cohorts_map
            .into_iter()
            .map(|(cohort_ms, members)| {
                let cohort_size = members.len() as u64;
                let mature =
                    trackdock_core::mature_retention_periods(cohort_ms, period_ms, periods, as_of_ms);
                let retained = retained_sets
                    .get(&cohort_ms)
                    .map(|v| v.iter().take(mature).map(|s| s.len() as u64).collect())
                    .unwrap_or_default();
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
            let mut qb = QueryBuilder::<Postgres>::new(format!(
                "SELECT entry.{key} AS k, CAST(SUM(v.pv) AS BIGINT) AS views, COUNT(*) AS visits
                 FROM (SELECT session_id, COUNT(*) AS pv FROM events WHERE project_id = "
            ));
            qb.push_bind(q.project_id)
                .push(" AND created_at >= ").push_bind(q.range.start_ms)
                .push(" AND created_at < ").push_bind(q.range.end_ms)
                .push(" AND name = 'screen_view' AND session_id != ''");
            push_filters(&mut qb, &q.filters)?;
            qb.push(" GROUP BY session_id) AS v JOIN (").push(attribution)
                .push(") AS entry ON v.session_id = entry.session_id WHERE entry.project_id = ")
                .push_bind(q.project_id)
                .push(" GROUP BY k ORDER BY views DESC, k LIMIT ").push_bind(q.limit.clamp(1, 100) as i64);
            let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
            return Ok(BreakdownResult {
                rows: rows.into_iter().map(|row| BreakdownRow {
                    key: row.get("k"),
                    value: row.get::<i64, _>("views") as f64,
                    sessions: Some(row.get::<i64, _>("visits") as u64),
                }).collect(),
            });
        }
        let dim_expr = field_text_expr(&q.dimension)?;
        let limit = q.limit.clamp(1, 200) as usize;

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
                "SELECT dim_val, COALESCE(SUM({col}), 0.0)::DOUBLE PRECISION AS val \
                 FROM events_daily_dim_rollup \
                 WHERE project_id = $1 AND dim_key = $2 AND day_ts >= $3 AND day_ts < $4 \
                 GROUP BY dim_val"
            ))
            .bind(q.project_id)
            .bind(dim_key)
            .bind(first_full_day)
            .bind(last_full_day)
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx)?;
            for r in r_rows {
                let k: String = r.get("dim_val");
                let v: f64 = r.get("val");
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
                let mut eqb = QueryBuilder::<Postgres>::new(format!(
                    "SELECT {dim_expr} AS k, {agg_expr} AS val FROM events WHERE project_id = "
                ));
                eqb.push_bind(q.project_id);
                eqb.push(" AND created_at >= ");
                eqb.push_bind(edge_start);
                eqb.push(" AND created_at < ");
                eqb.push_bind(edge_end);
                eqb.push(format!(" AND COALESCE({dim_expr}, '') != '' GROUP BY k"));
                for r in eqb.build().fetch_all(&self.pool).await.map_err(map_sqlx)? {
                    let k: String = r.get("k");
                    let v: f64 = r.get("val");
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

        let agg_expr = agg_sql_expr(q.agg, q.agg_field.as_ref())?;
        let mut qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT COALESCE(NULLIF({dim_expr}, ''), '(none)') AS k, {agg_expr} AS val \
             FROM events WHERE project_id = "
        ));
        qb.push_bind(q.project_id);
        qb.push(" AND created_at >= ");
        qb.push_bind(q.range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(q.range.end_ms);
        if let Some(ref ev_name) = q.event_name {
            if !ev_name.is_empty() && ev_name != "$all" {
                qb.push(" AND name = ");
                qb.push_bind(ev_name);
            }
        }
        push_filters(&mut qb, &q.filters)?;
        qb.push(" GROUP BY k ORDER BY val DESC LIMIT ");
        qb.push_bind(limit as i64);

        let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
        Ok(BreakdownResult {
            rows: rows
                .into_iter()
                .map(|r| BreakdownRow {
                    sessions: None,
                    key: r.get("k"),
                    value: r.get("val"),
                })
                .collect(),
        })
    }

    async fn query_pages(&self, q: &trackdock_core::PagesQuery) -> TrackdockResult<trackdock_core::PagesResult> {
        q.range.validate()?;
        let limit = q.limit.clamp(1, 200) as i64;
        let span_ms = q.range.end_ms - q.range.start_ms;
        let prev_start = q.range.start_ms.saturating_sub(span_ms);
        let prev_end = q.range.start_ms;

        let curr_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, \
                    COUNT(*)::BIGINT AS views, \
                    COUNT(DISTINCT NULLIF(session_id, ''))::BIGINT AS sessions, \
                    MAX(COALESCE(NULLIF(properties->>'title', ''), NULLIF(properties->>'__title', ''))) AS title \
             FROM events \
             WHERE project_id = $1 AND name = 'screen_view' AND created_at >= $2 AND created_at < $3 \
             GROUP BY p \
             ORDER BY sessions DESC, views DESC \
             LIMIT $4",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(limit)
        .fetch_all(&self.pool);

        let prev_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, COUNT(DISTINCT NULLIF(session_id, ''))::BIGINT AS sessions \
             FROM events \
             WHERE project_id = $1 AND name = 'screen_view' AND created_at >= $2 AND created_at < $3 \
             GROUP BY p",
        )
        .bind(q.project_id)
        .bind(prev_start)
        .bind(prev_end)
        .fetch_all(&self.pool);

        let entry_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(entry_path, ''), '/') AS p, \
                    COUNT(*)::BIGINT AS entries, \
                    SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END)::BIGINT AS bounces, \
                    COALESCE(AVG(duration_ms) FILTER (WHERE duration_ms >= 1000), 0.0)::DOUBLE PRECISION AS avg_dur \
             FROM sessions \
             WHERE project_id = $1 AND started_at >= $2 AND started_at < $3 \
             GROUP BY p",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let exit_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(exit_path, ''), '/') AS p, COUNT(*)::BIGINT AS exits \
             FROM sessions \
             WHERE project_id = $1 AND started_at >= $2 AND started_at < $3 \
             GROUP BY p",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let (curr_rows, prev_rows, entry_rows, exit_rows) =
            tokio::try_join!(curr_fut, prev_fut, entry_fut, exit_fut).map_err(map_sqlx)?;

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
        let limit = q.limit.clamp(1, 200) as i64;
        let mut qb = QueryBuilder::<Postgres>::new(format!(
            "SELECT COALESCE(NULLIF({col}, ''), '(none)') AS k, COUNT(*)::DOUBLE PRECISION AS val \
             FROM sessions WHERE project_id = "
        ));
        qb.push_bind(q.project_id)
            .push(" AND started_at >= ")
            .push_bind(q.range.start_ms)
            .push(" AND started_at < ")
            .push_bind(q.range.end_ms);
        if !q.filters.is_empty() {
            qb.push(" AND session_id IN (SELECT DISTINCT session_id FROM events WHERE project_id = ")
                .push_bind(q.project_id)
                .push(" AND created_at >= ")
                .push_bind(q.range.start_ms)
                .push(" AND created_at < ")
                .push_bind(q.range.end_ms)
                .push(" AND session_id != ''");
            push_filters(&mut qb, &q.filters)?;
            qb.push(")");
        }
        qb.push(" GROUP BY k ORDER BY val DESC LIMIT ")
            .push_bind(limit);
        let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;

        Ok(BreakdownResult {
            rows: rows
                .into_iter()
                .map(|r| BreakdownRow {
                    sessions: None,
                    key: r.get("k"),
                    value: r.get("val"),
                })
                .collect(),
        })
    }

    async fn query_sessions(&self, q: &SessionListQuery) -> TrackdockResult<SessionListPage> {
        q.range.validate()?;
        let limit = q.limit.clamp(1, 200) as i64;
        let offset = q.offset as i64;

        let push_where = |qb: &mut QueryBuilder<'_, Postgres>| {
            qb.push(" WHERE project_id = ")
                .push_bind(q.project_id)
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

        let mut count_qb = QueryBuilder::<Postgres>::new("SELECT COUNT(*) AS cnt FROM sessions");
        push_where(&mut count_qb);

        let mut list_qb = QueryBuilder::<Postgres>::new(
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
            async { count_qb.build().fetch_one(&self.pool).await.map_err(map_sqlx) },
            async { list_qb.build().fetch_all(&self.pool).await.map_err(map_sqlx) },
        )?;

        let total = count_row.get::<i64, _>("cnt").max(0) as u64;
        let sessions = rows
            .into_iter()
            .map(|r| {
                let event_count = r.get::<i32, _>("event_count").max(0) as u32;
                let pageview_count = r.get::<i32, _>("pageview_count").max(0) as u32;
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

    async fn query_events(&self, q: &EventListQuery) -> TrackdockResult<EventPage> {
        q.range.validate()?;
        let limit = q.limit.clamp(1, 200) as i64;
        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
             FROM events WHERE project_id = ",
        );
        qb.push_bind(q.project_id);
        qb.push(" AND created_at >= ");
        qb.push_bind(q.range.start_ms);
        qb.push(" AND created_at < ");
        qb.push_bind(q.range.end_ms);
        if let Some(ref ev) = q.event_name {
            if !ev.is_empty() && ev != "$all" {
                qb.push(" AND name = ");
                qb.push_bind(ev);
            }
        }
        if let Some(ref pid) = q.profile_id {
            if !pid.is_empty() {
                qb.push(" AND (profile_id = ");
                qb.push_bind(pid);
                qb.push(" OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = ");
                qb.push_bind(q.project_id);
                qb.push(" AND profile_id = ");
                qb.push_bind(pid);
                qb.push("))");
            }
        }
        if let Some((cursor_ts, cursor_id)) = q.cursor {
            qb.push(" AND (created_at < ");
            qb.push_bind(cursor_ts);
            qb.push(" OR (created_at = ");
            qb.push_bind(cursor_ts);
            qb.push(" AND event_id < ");
            qb.push_bind(cursor_id);
            qb.push("))");
        }
        push_filters(&mut qb, &q.filters)?;
        qb.push(" ORDER BY created_at DESC, event_id DESC LIMIT ");
        qb.push_bind(limit + 1);

        let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
        let has_more = rows.len() as i64 > limit;
        let events: Vec<EnrichedEvent> = rows
            .into_iter()
            .take(limit as usize)
            .map(parse_event_row)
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
        let limit = q.limit.clamp(1, 200) as i64;
        let offset = q.offset as i64;
        let search_pat = q
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{s}%"));

        let total: i64 = if let Some(ref pat) = search_pat {
            sqlx::query_scalar(
                "SELECT COUNT(*) FROM profiles WHERE project_id = $1 \
                 AND (profile_id ILIKE $2 OR COALESCE(email, '') ILIKE $2 OR COALESCE(first_name, '') ILIKE $2 OR COALESCE(last_name, '') ILIKE $2)",
            )
            .bind(q.project_id)
            .bind(pat)
            .fetch_one(&self.pool)
            .await
            .map_err(map_sqlx)?
        } else {
            sqlx::query_scalar("SELECT COUNT(*) FROM profiles WHERE project_id = $1")
                .bind(q.project_id)
                .fetch_one(&self.pool)
                .await
                .map_err(map_sqlx)?
        };

        let rows = if let Some(ref pat) = search_pat {
            sqlx::query(
                "SELECT profile_id, email, first_name, last_name, avatar, properties, first_seen, last_seen \
                 FROM profiles WHERE project_id = $1 \
                 AND (profile_id ILIKE $2 OR COALESCE(email, '') ILIKE $2 OR COALESCE(first_name, '') ILIKE $2 OR COALESCE(last_name, '') ILIKE $2) \
                 ORDER BY last_seen DESC LIMIT $3 OFFSET $4",
            )
            .bind(q.project_id)
            .bind(pat)
            .bind(limit)
            .bind(offset)
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx)?
        } else {
            sqlx::query(
                "SELECT profile_id, email, first_name, last_name, avatar, properties, first_seen, last_seen \
                 FROM profiles WHERE project_id = $1 ORDER BY last_seen DESC LIMIT $2 OFFSET $3",
            )
            .bind(q.project_id)
            .bind(limit)
            .bind(offset)
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx)?
        };

        let mut profiles = Vec::with_capacity(rows.len());
        for r in rows {
            let pid_str: String = r.get("profile_id");
            let stats_rows = sqlx::query(
                "SELECT COUNT(*) AS cnt,COALESCE(NULLIF(currency,''),'XXX') AS unit, SUM(revenue)::DOUBLE PRECISION AS rev \
                 FROM events WHERE project_id = $1 \
                 AND (profile_id = $2 OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2)) GROUP BY unit",
            )
            .bind(q.project_id)
            .bind(&pid_str)
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx)?;

            let counter_rows = sqlx::query(
                "SELECT metric_key, value FROM profile_counters WHERE project_id = $1 AND profile_id = $2 ORDER BY metric_key ASC",
            )
            .bind(q.project_id)
            .bind(&pid_str)
            .fetch_all(&self.pool)
            .await
            .map_err(map_sqlx)?;

            let revenue_by_currency = stats_rows
                .iter()
                .filter_map(|r| {
                    r.get::<Option<f64>, _>("rev")
                        .map(|v| (r.get::<String, _>("unit"), v))
                })
                .collect::<std::collections::BTreeMap<_, _>>();
            profiles.push(ProfileSummary {
                profile_id: pid_str,
                email: r.get("email"),
                first_name: r.get("first_name"),
                last_name: r.get("last_name"),
                avatar: r.get("avatar"),
                properties: r.get("properties"),
                first_seen_ms: r.get("first_seen"),
                last_seen_ms: r.get("last_seen"),
                event_count: stats_rows
                    .iter()
                    .map(|r| r.get::<i64, _>("cnt") as u64)
                    .sum(),
                total_revenue: if revenue_by_currency.len() == 1 {
                    revenue_by_currency.values().sum()
                } else {
                    0.0
                },
                revenue_by_currency,
                counters: counter_rows
                    .into_iter()
                    .map(|cr| (cr.get("metric_key"), cr.get("value")))
                    .collect(),
            });
        }

        Ok(ProfileListPage {
            profiles,
            total: total.max(0) as u64,
        })
    }

    async fn query_profile_timeline(
        &self,
        q: &ProfileTimelineQuery,
    ) -> TrackdockResult<TimelinePage> {
        let limit = q.limit.clamp(1, 200) as i64;
        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT event_id, project_id, name, source, profile_id, device_id, session_id, created_at, \
                    path, origin, referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, region, city, asn, network_provider, device, browser, os, revenue, currency, properties \
             FROM events WHERE project_id = ",
        );
        qb.push_bind(q.project_id);
        if q.include_anonymous_history {
            qb.push(" AND (profile_id = ");
            qb.push_bind(&q.profile_id);
            qb.push(" OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = ");
            qb.push_bind(q.project_id);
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
            qb.push_bind(cursor_id);
            qb.push("))");
        }
        qb.push(" ORDER BY created_at DESC, event_id DESC LIMIT ");
        qb.push_bind(limit + 1);

        let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;

        let has_more = rows.len() as i64 > limit;
        let events: Vec<EnrichedEvent> = rows
            .into_iter()
            .take(limit as usize)
            .map(parse_event_row)
            .collect();
        let next_cursor = if has_more {
            events.last().map(|e| (e.created_at_ms, e.event_id))
        } else {
            None
        };
        let counter_rows = sqlx::query(
            "SELECT metric_key, value FROM profile_counters WHERE project_id = $1 AND profile_id = $2 ORDER BY metric_key ASC",
        )
        .bind(q.project_id)
        .bind(&q.profile_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx)?;
        let counters = counter_rows
            .into_iter()
            .map(|r| (r.get("metric_key"), r.get("value")))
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
        let row = sqlx::query(
            "SELECT referrer, channel, ai_engine, utm_source, utm_medium, utm_campaign, \
                    country, device, browser, os \
             FROM events \
             WHERE project_id = $1 \
               AND source != 'webhook' \
               AND ( \
                 profile_id = $2 OR profile_id = device_id AND device_id IN ( \
                   SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2 \
                 ) \
               ) \
             ORDER BY \
               CASE WHEN ai_engine != '' OR utm_source != '' OR referrer != '' OR (channel != '' AND channel != 'direct') THEN 0 ELSE 1 END ASC, \
               created_at DESC \
             LIMIT 1",
        )
        .bind(project_id)
        .bind(profile_id)
        .fetch_optional(&self.pool)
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
        let mut qb = QueryBuilder::<Postgres>::new(
            "SELECT hit_id, project_id, bot_name, bot_category, verification, network, method, path, \
                    status_code, latency_ms, response_bytes, user_agent, created_at \
             FROM ai_crawler_hits WHERE project_id = ",
        );
        qb.push_bind(project_id);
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
            qb.push_bind(cursor_id);
            qb.push("))");
        }
        qb.push(" ORDER BY created_at DESC, hit_id DESC LIMIT ");
        qb.push_bind(limit + 1);

        let rows = qb.build().fetch_all(&self.pool).await.map_err(map_sqlx)?;
        let has_more = rows.len() as i64 > limit;
        let hits: Vec<AiCrawlerHit> = rows
            .into_iter()
            .take(limit as usize)
            .map(|r| AiCrawlerHit {
                hit_id: r.get("hit_id"),
                project_id: r.get("project_id"),
                bot_name: r.get("bot_name"),
                bot_category: r.get("bot_category"),
                verification: r.get::<&str, _>("verification").into(),
                network: r.get("network"),
                method: r.get("method"),
                path: r.get("path"),
                status_code: r.get::<i32, _>("status_code").clamp(0, u16::MAX as i32) as u16,
                latency_ms: r.get::<i32, _>("latency_ms").max(0) as u32,
                response_bytes: r.get::<i32, _>("response_bytes").max(0) as u32,
                user_agent: r.get("user_agent"),
                created_at_ms: r.get("created_at"),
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
        let bot_rows = sqlx::query(
            "SELECT bot_name, bot_category, verification, network, COUNT(*) AS hits, \
                    COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0) AS errs \
             FROM ai_crawler_hits WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
             GROUP BY bot_name, bot_category, verification, network ORDER BY hits DESC",
        )
        .bind(project_id)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .fetch_all(&self.pool)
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
                error_hits: r.get::<i64, _>("errs").max(0) as u64,
            })
            .collect();

        let path_rows = sqlx::query(
            "SELECT path, COUNT(*) AS hits FROM ai_crawler_hits \
             WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
             GROUP BY path ORDER BY hits DESC LIMIT 20",
        )
        .bind(project_id)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx)?;

        let top_paths = path_rows
            .into_iter()
            .map(|r| (r.get("path"), r.get::<i64, _>("hits").max(0) as u64))
            .collect();
        Ok(CrawlerSummaryResult::from_sources(by_source, top_paths))
    }

    async fn query_geo_pages(
        &self,
        q: &trackdock_core::GeoPagesQuery,
    ) -> TrackdockResult<trackdock_core::GeoPagesResult> {
        q.range.validate()?;

        let crawl_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, \
                    COUNT(*)::BIGINT AS hits, \
                    COALESCE(SUM(CASE WHEN bot_category = 'search_index' THEN 1 ELSE 0 END), 0)::BIGINT AS si_hits, \
                    COALESCE(SUM(CASE WHEN bot_category = 'live_fetch' THEN 1 ELSE 0 END), 0)::BIGINT AS lf_hits, \
                    COALESCE(SUM(CASE WHEN bot_category = 'training' THEN 1 ELSE 0 END), 0)::BIGINT AS tr_hits, \
                    COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0)::BIGINT AS err_hits, \
                    COALESCE(AVG(latency_ms)::DOUBLE PRECISION, 0.0) AS avg_lat \
             FROM ai_crawler_hits \
             WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
             GROUP BY p",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let bot_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(path, ''), '/') AS p, bot_name, COUNT(*)::BIGINT AS hits \
             FROM ai_crawler_hits \
             WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
             GROUP BY p, bot_name",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let sess_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(entry_path, ''), '/') AS p, \
                    COUNT(*)::BIGINT AS sessions, \
                    COUNT(DISTINCT COALESCE(NULLIF(profile_id, ''), device_id))::BIGINT AS visitors, \
                    COALESCE(SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END), 0)::BIGINT AS bounces, \
                    COALESCE(AVG(duration_ms) FILTER (WHERE duration_ms >= 1000), 0.0)::DOUBLE PRECISION AS avg_dur \
             FROM sessions \
             WHERE project_id = $1 AND ai_engine != '' AND started_at >= $2 AND started_at < $3 \
             GROUP BY p",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let eng_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(entry_path, ''), '/') AS p, ai_engine, COUNT(*)::BIGINT AS sessions \
             FROM sessions \
             WHERE project_id = $1 AND ai_engine != '' AND started_at >= $2 AND started_at < $3 \
             GROUP BY p, ai_engine",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let rev_fut = sqlx::query(
            "SELECT COALESCE(NULLIF(s.entry_path, ''), '/') AS p, \
                    COALESCE(NULLIF(UPPER(BTRIM(e.currency)), ''), 'XXX') AS cur, \
                    COUNT(*)::BIGINT AS ev_cnt, \
                    COALESCE(SUM(e.revenue), 0.0)::DOUBLE PRECISION AS rev_sum \
             FROM events e \
             INNER JOIN sessions s ON s.project_id = e.project_id AND s.session_id = e.session_id \
             WHERE s.project_id = $1 AND s.ai_engine != '' \
               AND s.started_at >= $2 AND s.started_at < $3 \
               AND e.project_id = $1 AND e.session_id != '' \
               AND e.created_at >= $2 AND e.created_at < $3 \
               AND e.revenue IS NOT NULL AND e.revenue > 0 \
             GROUP BY p, cur",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let (crawl_rows, bot_rows, sess_rows, eng_rows, rev_rows) =
            tokio::try_join!(crawl_fut, bot_fut, sess_fut, eng_fut, rev_fut).map_err(map_sqlx)?;

        let mut asm = trackdock_core::GeoPagesAssembler::new();
        for r in crawl_rows {
            asm.record_crawl(
                &r.get::<String, _>("p"),
                r.get::<i64, _>("hits").max(0) as u64,
                r.get::<i64, _>("si_hits").max(0) as u64,
                r.get::<i64, _>("lf_hits").max(0) as u64,
                r.get::<i64, _>("tr_hits").max(0) as u64,
                r.get::<i64, _>("err_hits").max(0) as u64,
                r.get::<f64, _>("avg_lat"),
            );
        }
        for r in bot_rows {
            asm.record_top_bot(
                &r.get::<String, _>("p"),
                &r.get::<String, _>("bot_name"),
                r.get::<i64, _>("hits").max(0) as u64,
            );
        }
        for r in sess_rows {
            asm.record_ai_sessions(
                &r.get::<String, _>("p"),
                r.get::<i64, _>("sessions").max(0) as u64,
                r.get::<i64, _>("visitors").max(0) as u64,
                r.get::<i64, _>("bounces").max(0) as u64,
                r.get::<f64, _>("avg_dur"),
            );
        }
        for r in eng_rows {
            asm.record_top_engine(
                &r.get::<String, _>("p"),
                &r.get::<String, _>("ai_engine"),
                r.get::<i64, _>("sessions").max(0) as u64,
            );
        }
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

        let crawl_sql = format!(
            "SELECT (({crawl_ts} / {bucket_ms}) * {bucket_ms})::BIGINT AS bucket_ms, \
                    COALESCE(SUM(CASE WHEN bot_category = 'search_index' THEN 1 ELSE 0 END), 0)::BIGINT AS si_hits, \
                    COALESCE(SUM(CASE WHEN bot_category = 'live_fetch' THEN 1 ELSE 0 END), 0)::BIGINT AS lf_hits, \
                    COALESCE(SUM(CASE WHEN bot_category = 'training' THEN 1 ELSE 0 END), 0)::BIGINT AS tr_hits, \
                    COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0)::BIGINT AS err_hits \
             FROM ai_crawler_hits \
             WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
             GROUP BY bucket_ms"
        );
        let sess_sql = format!(
            "SELECT (({sess_ts} / {bucket_ms}) * {bucket_ms})::BIGINT AS bucket_ms, \
                    COUNT(*)::BIGINT AS ai_sessions \
             FROM sessions \
             WHERE project_id = $1 AND ai_engine != '' AND started_at >= $2 AND started_at < $3 \
             GROUP BY bucket_ms"
        );

        let crawl_fut = sqlx::query(&crawl_sql)
            .bind(q.project_id)
            .bind(q.range.start_ms)
            .bind(q.range.end_ms)
            .fetch_all(&self.pool);
        let sess_fut = sqlx::query(&sess_sql)
            .bind(q.project_id)
            .bind(q.range.start_ms)
            .bind(q.range.end_ms)
            .fetch_all(&self.pool);
        let (crawl_rows, sess_rows) = tokio::try_join!(crawl_fut, sess_fut).map_err(map_sqlx)?;

        let mut si_map = HashMap::new();
        let mut lf_map = HashMap::new();
        let mut tr_map = HashMap::new();
        let mut err_map = HashMap::new();
        for r in crawl_rows {
            let b: i64 = r.get("bucket_ms");
            si_map.insert(b, r.get::<i64, _>("si_hits").max(0) as f64);
            lf_map.insert(b, r.get::<i64, _>("lf_hits").max(0) as f64);
            tr_map.insert(b, r.get::<i64, _>("tr_hits").max(0) as f64);
            err_map.insert(b, r.get::<i64, _>("err_hits").max(0) as f64);
        }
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
        let target_path = trackdock_core::normalize_geo_path(&q.path);

        let bot_fut = sqlx::query(
            "SELECT bot_name, bot_category, verification, network, COUNT(*)::BIGINT AS hits, \
                    COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0)::BIGINT AS err_hits \
             FROM ai_crawler_hits \
             WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
               AND COALESCE(NULLIF(path, ''), '/') = $4 \
             GROUP BY bot_name, bot_category, verification, network \
             ORDER BY hits DESC, bot_name ASC",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.pool);

        let code_fut = sqlx::query(
            "SELECT status_code, COUNT(*)::BIGINT AS hits \
             FROM ai_crawler_hits \
             WHERE project_id = $1 AND created_at >= $2 AND created_at < $3 \
               AND COALESCE(NULLIF(path, ''), '/') = $4 \
             GROUP BY status_code ORDER BY hits DESC, status_code ASC",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.pool);

        let eng_fut = sqlx::query(
            "SELECT ai_engine, COUNT(*)::BIGINT AS sessions, \
                    COUNT(DISTINCT COALESCE(NULLIF(profile_id, ''), device_id))::BIGINT AS visitors, \
                    COALESCE(SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END), 0)::BIGINT AS bounces, \
                    COALESCE(AVG(duration_ms) FILTER (WHERE duration_ms >= 1000), 0.0)::DOUBLE PRECISION AS avg_dur \
             FROM sessions \
             WHERE project_id = $1 AND ai_engine != '' AND started_at >= $2 AND started_at < $3 \
               AND COALESCE(NULLIF(entry_path, ''), '/') = $4 \
             GROUP BY ai_engine ORDER BY sessions DESC, ai_engine ASC",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.pool);

        let ev_fut = sqlx::query(
            "SELECT e.name AS event_name, COUNT(*)::BIGINT AS cnt, \
                    COUNT(DISTINCT COALESCE(NULLIF(e.profile_id, ''), e.device_id))::BIGINT AS uniq_users \
             FROM events e \
             INNER JOIN sessions s ON s.project_id = e.project_id AND s.session_id = e.session_id \
             WHERE s.project_id = $1 AND s.ai_engine != '' \
               AND s.started_at >= $2 AND s.started_at < $3 \
               AND COALESCE(NULLIF(s.entry_path, ''), '/') = $4 \
               AND e.project_id = $1 AND e.session_id != '' \
               AND e.created_at >= $2 AND e.created_at < $3 \
               AND e.name != 'screen_view' \
             GROUP BY e.name ORDER BY cnt DESC, e.name ASC LIMIT 20",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .bind(&target_path)
        .fetch_all(&self.pool);

        let (bot_rows, code_rows, eng_rows, ev_rows) =
            tokio::try_join!(bot_fut, code_fut, eng_fut, ev_fut).map_err(map_sqlx)?;

        let bots = bot_rows
            .into_iter()
            .map(|r| CrawlerSourceStat {
                bot_name: r.get("bot_name"),
                bot_category: r.get("bot_category"),
                verification: r.get::<&str, _>("verification").into(),
                network: r.get("network"),
                hits: r.get::<i64, _>("hits").max(0) as u64,
                error_hits: r.get::<i64, _>("err_hits").max(0) as u64,
            })
            .collect();

        let status_codes = code_rows
            .into_iter()
            .map(|r| trackdock_core::GeoStatusCodeStat {
                status_code: r.get::<i32, _>("status_code").clamp(0, u16::MAX as i32) as u16,
                hits: r.get::<i64, _>("hits").max(0) as u64,
            })
            .collect();

        let engines = eng_rows
            .into_iter()
            .map(|r| {
                let sessions = r.get::<i64, _>("sessions").max(0) as u64;
                let bounces = r.get::<i64, _>("bounces").max(0) as u64;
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

        let sess_fut = sqlx::query(
            "SELECT ai_engine, referrer, utm_source, channel, \
                    COUNT(*)::BIGINT AS sessions, \
                    COUNT(DISTINCT COALESCE(NULLIF(profile_id, ''), device_id))::BIGINT AS visitors, \
                    COALESCE(SUM(CASE WHEN (pageview_count > 0 AND pageview_count <= 1) OR (pageview_count = 0 AND event_count <= 1) THEN 1 ELSE 0 END), 0)::BIGINT AS bounces, \
                    COALESCE(SUM(CASE WHEN duration_ms >= 1000 THEN duration_ms ELSE 0 END), 0)::DOUBLE PRECISION AS dur_sum, \
                    COALESCE(SUM(CASE WHEN duration_ms >= 1000 THEN 1 ELSE 0 END), 0)::BIGINT AS dur_cnt \
             FROM sessions \
             WHERE project_id = $1 AND started_at >= $2 AND started_at < $3 \
               AND (ai_engine != '' OR channel = 'organic_search' OR referrer != '' OR utm_source != '') \
             GROUP BY ai_engine, referrer, utm_source, channel",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let rev_fut = sqlx::query(
            "SELECT s.ai_engine, s.referrer, s.utm_source, s.channel, \
                    COALESCE(NULLIF(UPPER(BTRIM(e.currency)), ''), 'XXX') AS cur, \
                    COUNT(*)::BIGINT AS ev_cnt, \
                    COALESCE(SUM(e.revenue), 0.0)::DOUBLE PRECISION AS rev_sum \
             FROM events e \
             INNER JOIN sessions s ON s.project_id = e.project_id AND s.session_id = e.session_id \
             WHERE s.project_id = $1 AND s.started_at >= $2 AND s.started_at < $3 \
               AND (s.ai_engine != '' OR s.channel = 'organic_search' OR s.referrer != '' OR s.utm_source != '') \
               AND e.project_id = $1 AND e.session_id != '' \
               AND e.created_at >= $2 AND e.created_at < $3 \
               AND e.revenue IS NOT NULL AND e.revenue > 0 \
             GROUP BY s.ai_engine, s.referrer, s.utm_source, s.channel, cur",
        )
        .bind(q.project_id)
        .bind(q.range.start_ms)
        .bind(q.range.end_ms)
        .fetch_all(&self.pool);

        let (sess_rows, rev_rows) = tokio::try_join!(sess_fut, rev_fut).map_err(map_sqlx)?;
        let mut asm = trackdock_core::SearchEnginesAssembler::new();
        for r in sess_rows {
            asm.record_sessions(
                &r.get::<String, _>("ai_engine"),
                &r.get::<String, _>("referrer"),
                &r.get::<String, _>("utm_source"),
                &r.get::<String, _>("channel"),
                r.get::<i64, _>("sessions").max(0) as u64,
                r.get::<i64, _>("visitors").max(0) as u64,
                r.get::<i64, _>("bounces").max(0) as u64,
                r.get::<f64, _>("dur_sum"),
                r.get::<i64, _>("dur_cnt").max(0) as u64,
            );
        }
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

    async fn list_replay_sessions(
        &self,
        project_id: Uuid,
        range: &DateRange,
        limit: u32,
    ) -> TrackdockResult<Vec<ReplaySessionSummary>> {
        range.validate()?;
        let rows = sqlx::query(
            "SELECT session_id, MAX(profile_id) AS profile_id, \
                    MIN(started_at) AS started_at, MAX(ended_at) AS ended_at, \
                    COUNT(*) AS segment_count, COALESCE(SUM(event_count), 0) AS event_count \
             FROM replay_segments WHERE project_id = $1 AND started_at >= $2 AND started_at < $3 \
             GROUP BY session_id ORDER BY MAX(ended_at) DESC LIMIT $4",
        )
        .bind(project_id)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .bind(limit.clamp(1, 100) as i64)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx)?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let started: i64 = r.get("started_at");
                let ended: i64 = r.get("ended_at");
                ReplaySessionSummary {
                    session_id: r.get("session_id"),
                    profile_id: r.get("profile_id"),
                    started_at_ms: started,
                    ended_at_ms: ended,
                    duration_ms: ended.saturating_sub(started).max(0) as u64,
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
             FROM replay_segments WHERE project_id = $1 AND session_id = $2 ORDER BY seq ASC, started_at ASC",
        )
        .bind(project_id)
        .bind(session_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx)?;

        Ok(rows
            .into_iter()
            .map(|r| ReplaySegment {
                segment_id: r.get("segment_id"),
                project_id: r.get("project_id"),
                session_id: r.get("session_id"),
                profile_id: r.get("profile_id"),
                seq: r.get::<i32, _>("seq").max(0) as u32,
                started_at_ms: r.get("started_at"),
                ended_at_ms: r.get("ended_at"),
                event_count: r.get::<i32, _>("event_count").max(0) as u32,
                payload: r.get("payload_json"),
                created_at_ms: r.get("created_at"),
            })
            .collect())
    }

    async fn query_ai_observability(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<AiObservabilityResult> {
        range.validate()?;
        let rows = sqlx::query(
            "SELECT properties FROM events \
             WHERE project_id = $1 AND name = '$ai_generation' AND created_at >= $2 AND created_at < $3",
        )
        .bind(project_id)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx)?;

        struct Acc {
            provider: String,
            calls: u64,
            in_tok: u64,
            out_tok: u64,
            cost: f64,
            latencies: Vec<f64>,
            errors: u64,
        }
        let mut by_model_map: HashMap<String, Acc> = HashMap::new();
        let mut total_calls = 0u64;
        let mut total_in = 0u64;
        let mut total_out = 0u64;
        let mut total_cost = 0.0f64;
        let mut total_lat_sum = 0.0f64;

        for r in rows {
            let props: Value = r.get("properties");
            let model = props
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let provider = props
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let in_tok = props
                .get("input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let out_tok = props
                .get("output_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cost = props
                .get("cost_usd")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let lat = props
                .get("latency_ms")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let is_err = props
                .get("status")
                .and_then(Value::as_str)
                .map(|s| s == "error")
                .unwrap_or(false);

            total_calls += 1;
            total_in += in_tok;
            total_out += out_tok;
            total_cost += cost;
            total_lat_sum += lat;

            let entry = by_model_map.entry(model).or_insert_with(|| Acc {
                provider,
                calls: 0,
                in_tok: 0,
                out_tok: 0,
                cost: 0.0,
                latencies: Vec::new(),
                errors: 0,
            });
            entry.calls += 1;
            entry.in_tok += in_tok;
            entry.out_tok += out_tok;
            entry.cost += cost;
            entry.latencies.push(lat);
            if is_err {
                entry.errors += 1;
            }
        }

        let mut by_model: Vec<AiModelStat> = by_model_map
            .into_iter()
            .map(|(model, mut acc)| {
                acc.latencies
                    .sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let avg_lat = if acc.calls > 0 {
                    acc.latencies.iter().sum::<f64>() / acc.calls as f64
                } else {
                    0.0
                };
                let p95_idx = ((acc.latencies.len() as f64 * 0.95).ceil() as usize)
                    .saturating_sub(1)
                    .min(acc.latencies.len().saturating_sub(1));
                let p95 = acc.latencies.get(p95_idx).copied().unwrap_or(0.0);
                let err_rate = if acc.calls > 0 {
                    (acc.errors as f64 / acc.calls as f64) * 100.0
                } else {
                    0.0
                };
                AiModelStat {
                    model,
                    provider: acc.provider,
                    calls: acc.calls,
                    input_tokens: acc.in_tok,
                    output_tokens: acc.out_tok,
                    total_cost_usd: acc.cost,
                    avg_latency_ms: avg_lat,
                    p95_latency_ms: p95,
                    error_rate: err_rate,
                }
            })
            .collect();
        by_model.sort_by(|a, b| b.calls.cmp(&a.calls));

        Ok(AiObservabilityResult {
            total_calls,
            total_input_tokens: total_in,
            total_output_tokens: total_out,
            total_cost_usd: total_cost,
            avg_latency_ms: if total_calls > 0 {
                total_lat_sum / total_calls as f64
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
        let mut tx = self.pool.begin().await.map_err(map_sqlx)?;
        let affected_rollups = sqlx::query(
            "SELECT ((created_at / 3600000) * 3600000)::BIGINT AS hour_ts, name, \
                    COUNT(*)::BIGINT AS cnt, COALESCE(SUM(revenue), 0.0)::DOUBLE PRECISION AS rev \
             FROM events WHERE project_id = $1 \
             AND (profile_id = $2 OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2)) \
             GROUP BY hour_ts, name",
        )
        .bind(project_id)
        .bind(profile_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        let ev_res = sqlx::query(
            "DELETE FROM events WHERE project_id = $1 \
             AND (profile_id = $2 OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2))",
        )
        .bind(project_id)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?;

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
                 SET event_count = event_count - $4, revenue_sum = revenue_sum - $5, updated_at = $6 \
                 WHERE project_id = $1 AND hour_ts = $2 AND name = $3",
            )
            .bind(project_id)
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
                 WHERE project_id = $1 AND hour_ts = $2 AND name = $3 AND event_count <= 0",
            )
            .bind(project_id)
            .bind(hour_ts)
            .bind(&name)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }
        // Rebuild `events_daily_dim_rollup` only for the specific days touched by GDPR deletion.
        for day_ts in affected_days {
            sqlx::query(
                "DELETE FROM events_daily_dim_rollup WHERE project_id = $1 AND day_ts = $2",
            )
            .bind(project_id)
            .bind(day_ts)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
            let day_end = day_ts + 86_400_000;
            sqlx::query(
                "INSERT INTO events_daily_dim_rollup \
                    (project_id, day_ts, dim_key, dim_val, event_count, revenue_sum, updated_at) \
                 SELECT e.project_id, $2, d.dim_key, d.dim_val, COUNT(*)::BIGINT, \
                        COALESCE(SUM(e.revenue), 0.0)::DOUBLE PRECISION, $3 \
                 FROM events e \
                 CROSS JOIN LATERAL (VALUES \
                    ('path', e.path), ('referrer', e.referrer), ('channel', e.channel), \
                    ('ai_engine', e.ai_engine), ('country', e.country), ('browser', e.browser), \
                    ('os', e.os), ('device', e.device) \
                 ) AS d(dim_key, dim_val) \
                 WHERE e.project_id = $1 AND e.created_at >= $2 AND e.created_at < $4 AND d.dim_val != '' \
                 GROUP BY e.project_id, d.dim_key, d.dim_val",
            )
            .bind(project_id)
            .bind(day_ts)
            .bind(now_ms)
            .bind(day_end)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
        }

        let _ = sqlx::query(
            "DELETE FROM replay_segments WHERE project_id = $1 AND ( \
                profile_id = $2 \
                OR profile_id IN (SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2) \
                OR profile_id = '' AND session_id IN ( \
                    SELECT session_id FROM sessions WHERE project_id = $1 AND ( \
                        profile_id = $2 OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2) \
                    ) \
                ) \
             )",
        )
        .bind(project_id)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        let _ = sqlx::query(
            "DELETE FROM sessions WHERE project_id = $1 \
             AND (profile_id = $2 OR profile_id = device_id AND device_id IN (SELECT device_id FROM identity_map WHERE project_id = $1 AND profile_id = $2))",
        )
        .bind(project_id)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        let _ =
            sqlx::query("DELETE FROM counter_operations WHERE project_id = $1 AND profile_id = $2")
                .bind(project_id)
                .bind(profile_id)
                .execute(&mut *tx)
                .await
                .map_err(map_sqlx)?;

        let _ = sqlx::query(
            "DELETE FROM profile_counters WHERE project_id = $1 AND profile_id = $2",
        )
        .bind(project_id)
        .bind(profile_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx)?;

        let _ = sqlx::query("DELETE FROM profiles WHERE project_id = $1 AND profile_id = $2")
            .bind(project_id)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;

        let _ = sqlx::query("DELETE FROM identity_map WHERE project_id = $1 AND profile_id = $2")
            .bind(project_id)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;

        tx.commit().await.map_err(map_sqlx)?;
        Ok(ev_res.rows_affected())
    }

    async fn delete_project_data(&self, project_id: Uuid) -> TrackdockResult<u64> {
        let mut tx = self.pool.begin().await.map_err(map_sqlx)?;
        let ev_res = sqlx::query("DELETE FROM events WHERE project_id = $1")
            .bind(project_id)
            .execute(&mut *tx)
            .await
            .map_err(map_sqlx)?;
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
            sqlx::query(&format!("DELETE FROM {table} WHERE project_id = $1"))
                .bind(project_id)
                .execute(&mut *tx)
                .await
                .map_err(map_sqlx)?;
        }
        tx.commit().await.map_err(map_sqlx)?;
        Ok(ev_res.rows_affected())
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
        let rows=sqlx::query("SELECT device_id,profile_id,updated_at FROM identity_map WHERE project_id=$1 AND device_id>$2 AND ($3::text IS NULL OR profile_id = $3::text) ORDER BY device_id LIMIT 200")
            .bind(project_id).bind(after).bind(profile).fetch_all(&self.pool).await.map_err(map_sqlx)?;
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
             FROM sessions WHERE project_id = $1 AND started_at >= $2 AND started_at < $3 \
             AND session_id > $4 ORDER BY session_id LIMIT 200",
        )
        .bind(project)
        .bind(range.start_ms)
        .bind(range.end_ms)
        .bind(after)
        .fetch_all(&self.pool)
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
        sqlx::query_scalar("SELECT DISTINCT session_id FROM replay_segments WHERE project_id = $1 AND started_at >= $2 AND started_at < $3 AND session_id > $4 ORDER BY session_id LIMIT 100")
            .bind(project).bind(range.start_ms).bind(range.end_ms).bind(after)
            .fetch_all(&self.pool).await.map_err(map_sqlx)
    }

    fn engine_name(&self) -> &'static str {
        "postgres"
    }
}

fn evaluate_user_funnel(
    events: &[(i64, Vec<bool>)],
    step_count: usize,
    window_ms: i64,
    order: FunnelOrder,
) -> usize {
    let mut best = 0usize;
    for (start_idx, (t0, flags0)) in events.iter().enumerate() {
        if !flags0[0] {
            continue;
        }
        let mut next_step = 1usize;
        for (ts, flags) in &events[start_idx + 1..] {
            if window_ms > 0 && ts - t0 > window_ms {
                break;
            }
            if flags[next_step] {
                next_step += 1;
                if next_step == step_count {
                    return step_count;
                }
            } else if matches!(order, FunnelOrder::Strict) {
                break;
            }
        }
        if next_step > best {
            best = next_step;
        }
    }
    best
}

fn parse_event_row(r: sqlx::postgres::PgRow) -> EnrichedEvent {
    let source_str: String = r.get("source");
    let source = match source_str.as_str() {
        "mobile" => EventSource::Mobile,
        "desktop" => EventSource::Desktop,
        "server" => EventSource::Server,
        "webhook" => EventSource::Webhook,
        _ => EventSource::Web,
    };
    EnrichedEvent {
        event_id: r.get("event_id"),
        project_id: r.get("project_id"),
        name: r.get("name"),
        source,
        profile_id: r.get("profile_id"),
        device_id: r.get("device_id"),
        session_id: r.get("session_id"),
        created_at_ms: r.get("created_at"),
        path: r.get("path"),
        origin: r.get("origin"),
        referrer: r.get("referrer"),
        channel: r.get("channel"),
        ai_engine: r.get("ai_engine"),
        utm_source: r.get("utm_source"),
        utm_medium: r.get("utm_medium"),
        utm_campaign: r.get("utm_campaign"),
        country: r.get("country"),
        region: r.get("region"),
        city: r.get("city"),
        asn: r.get("asn"),
        network_provider: r.get("network_provider"),
        device: r.get("device"),
        browser: r.get("browser"),
        os: r.get("os"),
        revenue: r.get("revenue"),
        currency: r.get("currency"),
        properties: r.get("properties"),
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

async fn backfill_pg_hourly_rollup_if_empty(pool: &PgPool) -> TrackdockResult<()> {
    let has_rollup: Option<i32> = sqlx::query_scalar("SELECT 1 FROM events_hourly_rollup LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(map_sqlx)?;
    if has_rollup.is_some() {
        return Ok(());
    }
    let has_events: Option<i32> = sqlx::query_scalar("SELECT 1 FROM events LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(map_sqlx)?;
    if has_events.is_none() {
        return Ok(());
    }
    let now_ms = Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT INTO events_hourly_rollup (project_id, hour_ts, name, event_count, revenue_sum, updated_at) \
         SELECT project_id, ((created_at / 3600000) * 3600000)::BIGINT AS hour_ts, name, \
                COUNT(*)::BIGINT, COALESCE(SUM(revenue), 0.0)::DOUBLE PRECISION, $1 \
         FROM events GROUP BY project_id, hour_ts, name \
         ON CONFLICT (project_id, hour_ts, name) DO NOTHING",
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

fn daily_partition_spec(day_start_ms: i64) -> Option<(String, i64, i64)> {
    const DAY_MS: i64 = 86_400_000;
    let aligned = (day_start_ms / DAY_MS) * DAY_MS;
    let dt = DateTime::<Utc>::from_timestamp_millis(aligned)?;
    let name = format!("events_{}", dt.format("%Y%m%d"));
    Some((name, aligned, aligned + DAY_MS))
}

/// Parses an `events_YYYYMMDD` child partition name into its UTC day end timestamp (exclusive).
fn parse_partition_day_end_ms(relname: &str) -> Option<i64> {
    let suffix = relname.strip_prefix("events_")?;
    if suffix.len() != 8 || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let date = NaiveDate::parse_from_str(suffix, "%Y%m%d").ok()?;
    let start = date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
    Some(start + 86_400_000)
}

/// Pre-provisions daily PostgreSQL child partitions (`events_YYYYMMDD`) for `[today-1d .. today+7d]`.
/// Safely skips any day whose rows already live in `events_default` on upgraded databases.
async fn ensure_pg_daily_partitions(pool: &PgPool, now_ms: i64) {
    const DAY_MS: i64 = 86_400_000;
    let today = (now_ms / DAY_MS) * DAY_MS;
    for offset in -1_i64..=7_i64 {
        let Some((name, start, end)) = daily_partition_spec(today + offset * DAY_MS) else {
            continue;
        };
        let ddl = format!(
            "CREATE TABLE IF NOT EXISTS {name} PARTITION OF events FOR VALUES FROM ({start}) TO ({end})"
        );
        if let Err(err) = sqlx::query(&ddl).execute(pool).await {
            debug!(partition = %name, %err, "skipped daily partition creation (likely already covered by events_default)");
        }
    }
}

/// Drops expired `events_YYYYMMDD` child partitions strictly older than `cutoff_ms` via O(1) `DROP TABLE`.
async fn drop_expired_pg_daily_partitions(pool: &PgPool, cutoff_ms: i64) -> u64 {
    let Ok(rows) = sqlx::query(
        "SELECT c.relname::TEXT AS relname \
         FROM pg_inherits i \
         JOIN pg_class p ON p.oid = i.inhparent \
         JOIN pg_class c ON c.oid = i.inhrelid \
         WHERE p.relname = 'events'",
    )
    .fetch_all(pool)
    .await
    else {
        return 0;
    };

    let mut dropped = 0u64;
    for r in rows {
        let relname: String = r.get("relname");
        let Some(day_end_ms) = parse_partition_day_end_ms(&relname) else {
            continue;
        };
        if day_end_ms <= cutoff_ms {
            // `parse_partition_day_end_ms` strictly guarantees `relname` matches `^events_[0-9]{8}$`.
            let ddl = format!("DROP TABLE IF EXISTS {relname}");
            if sqlx::query(&ddl).execute(pool).await.is_ok() {
                dropped += 1;
            }
        }
    }
    dropped
}

async fn backfill_pg_daily_dim_rollup_if_empty(pool: &PgPool) -> TrackdockResult<()> {
    let has_rollup: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM events_daily_dim_rollup LIMIT 1")
            .fetch_optional(pool)
            .await
            .map_err(map_sqlx)?;
    if has_rollup.is_some() {
        return Ok(());
    }
    let has_events: Option<i32> = sqlx::query_scalar("SELECT 1 FROM events LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(map_sqlx)?;
    if has_events.is_none() {
        return Ok(());
    }
    let now_ms = Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT INTO events_daily_dim_rollup \
            (project_id, day_ts, dim_key, dim_val, event_count, revenue_sum, updated_at) \
         SELECT e.project_id, ((e.created_at / 86400000) * 86400000)::BIGINT AS day_ts, \
                d.dim_key, d.dim_val, COUNT(*)::BIGINT, COALESCE(SUM(e.revenue), 0.0)::DOUBLE PRECISION, $1 \
         FROM events e \
         CROSS JOIN LATERAL (VALUES \
            ('path', e.path), ('referrer', e.referrer), ('channel', e.channel), \
            ('ai_engine', e.ai_engine), ('country', e.country), ('browser', e.browser), \
            ('os', e.os), ('device', e.device) \
         ) AS d(dim_key, dim_val) \
         WHERE d.dim_val != '' \
         GROUP BY e.project_id, day_ts, d.dim_key, d.dim_val \
         ON CONFLICT (project_id, day_ts, dim_key, dim_val) DO NOTHING",
    )
    .bind(now_ms)
    .execute(pool)
    .await
    .map_err(map_sqlx)?;
    Ok(())
}

pub(crate) fn map_sqlx(err: sqlx::Error) -> TrackdockError {
    TrackdockError::Storage(err.to_string())
}

fn map_migrate(err: sqlx::migrate::MigrateError) -> TrackdockError {
    TrackdockError::Storage(format!("postgres migration error: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_and_validates_daily_partition_names_safely() {
        let day_ms = 1_736_899_200_000_i64; // 2025-01-15T00:00:00Z
        let (name, start, end) = daily_partition_spec(day_ms + 12_345).unwrap();
        assert_eq!(name, "events_20250115");
        assert_eq!(start, day_ms);
        assert_eq!(end, day_ms + 86_400_000);

        assert_eq!(parse_partition_day_end_ms("events_20250115"), Some(end));
        assert_eq!(parse_partition_day_end_ms("events_default"), None);
        assert_eq!(parse_partition_day_end_ms("events_20250115; DROP TABLE events"), None);
        assert_eq!(parse_partition_day_end_ms("events_20259999"), None);
    }
}
