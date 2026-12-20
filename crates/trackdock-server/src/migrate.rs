use std::sync::Arc;

use anyhow::Result;
use async_trait::async_trait;
use chrono::Utc;
use tracing::info;
use trackdock_core::{
    AiCrawlerHit, AiObservabilityResult, BreakdownQuery, BreakdownResult, CrawlerSummaryResult,
    DateRange, EnrichedEvent, EventListQuery, EventPage, EventStore, FunnelQuery, FunnelResult,
    LiveStatsResult, MaintenanceStats, MetadataStore, MetricsQuery, MetricsResult,
    ProfileListPage, ProfileListQuery, ProfileMutation, ProfileTimelineQuery, ReplaySegment,
    ReplaySessionSummary, RetentionQuery, RetentionResult, SessionBreakdownQuery, SessionDelta,
    TimelinePage, TrackdockResult, TrendQuery, TrendResult,
};
use uuid::Uuid;

/// Progressive cutover wrapper for zero-downtime L0 -> L1 -> L2 event store upgrades.
/// Writes are mirrored idempotently to both `primary` and `secondary`, while reads serve from
/// `primary` (before backfill completes) or `secondary` (once `read_from_secondary` is enabled).
#[derive(Clone)]
pub struct DualEventStore {
    primary: Arc<dyn EventStore>,
    secondary: Arc<dyn EventStore>,
    read_from_secondary: bool,
}

impl DualEventStore {
    pub fn new(
        primary: Arc<dyn EventStore>,
        secondary: Arc<dyn EventStore>,
        read_from_secondary: bool,
    ) -> Self {
        Self {
            primary,
            secondary,
            read_from_secondary,
        }
    }

    fn reader(&self) -> &Arc<dyn EventStore> {
        if self.read_from_secondary {
            &self.secondary
        } else {
            &self.primary
        }
    }
}

#[async_trait]
impl EventStore for DualEventStore {
    async fn insert_events(&self, batch: &[EnrichedEvent], idempotent: bool) -> TrackdockResult<()> {
        self.primary.insert_events(batch, idempotent).await?;
        self.secondary.insert_events(batch, true).await?;
        Ok(())
    }

    async fn upsert_sessions(&self, batch: &[SessionDelta]) -> TrackdockResult<()> {
        self.primary.upsert_sessions(batch).await?;
        self.secondary.upsert_sessions(batch).await?;
        Ok(())
    }

    async fn apply_profile_mutations(&self, batch: &[ProfileMutation]) -> TrackdockResult<()> {
        self.primary.apply_profile_mutations(batch).await?;
        self.secondary.apply_profile_mutations(batch).await?;
        Ok(())
    }

    async fn insert_crawler_hits(&self, batch: &[AiCrawlerHit]) -> TrackdockResult<()> {
        self.primary.insert_crawler_hits(batch).await?;
        self.secondary.insert_crawler_hits(batch).await?;
        Ok(())
    }

    async fn insert_replay_segment(&self, seg: &ReplaySegment) -> TrackdockResult<()> {
        self.primary.insert_replay_segment(seg).await?;
        self.secondary.insert_replay_segment(seg).await?;
        Ok(())
    }

    async fn query_metrics(&self, q: &MetricsQuery) -> TrackdockResult<MetricsResult> {
        self.reader().query_metrics(q).await
    }

    async fn query_live_stats(
        &self,
        project_id: Uuid,
        now_ms: i64,
    ) -> TrackdockResult<LiveStatsResult> {
        self.reader().query_live_stats(project_id, now_ms).await
    }

    async fn query_trends(&self, q: &TrendQuery) -> TrackdockResult<TrendResult> {
        self.reader().query_trends(q).await
    }

    async fn query_funnel(&self, q: &FunnelQuery) -> TrackdockResult<FunnelResult> {
        self.reader().query_funnel(q).await
    }

    async fn query_retention(&self, q: &RetentionQuery) -> TrackdockResult<RetentionResult> {
        self.reader().query_retention(q).await
    }

    async fn query_breakdown(&self, q: &BreakdownQuery) -> TrackdockResult<BreakdownResult> {
        self.reader().query_breakdown(q).await
    }

    async fn query_session_breakdown(
        &self,
        q: &SessionBreakdownQuery,
    ) -> TrackdockResult<BreakdownResult> {
        self.reader().query_session_breakdown(q).await
    }

    async fn query_events(&self, q: &EventListQuery) -> TrackdockResult<EventPage> {
        self.reader().query_events(q).await
    }

    async fn query_profiles(&self, q: &ProfileListQuery) -> TrackdockResult<ProfileListPage> {
        self.reader().query_profiles(q).await
    }

    async fn query_profile_timeline(
        &self,
        q: &ProfileTimelineQuery,
    ) -> TrackdockResult<TimelinePage> {
        self.reader().query_profile_timeline(q).await
    }

    async fn lookup_last_attribution(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<Option<trackdock_core::AttributionContext>> {
        self.reader()
            .lookup_last_attribution(project_id, profile_id)
            .await
    }

    async fn query_crawler_summary(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<CrawlerSummaryResult> {
        self.reader().query_crawler_summary(project_id, range).await
    }

    async fn query_crawler_hits(
        &self,
        project_id: Uuid,
        range: &DateRange,
        cursor: Option<(i64, Uuid)>,
        limit: u32,
    ) -> TrackdockResult<(Vec<AiCrawlerHit>, Option<(i64, Uuid)>)> {
        self.reader()
            .query_crawler_hits(project_id, range, cursor, limit)
            .await
    }

    async fn list_replay_sessions(
        &self,
        project_id: Uuid,
        range: &DateRange,
        limit: u32,
    ) -> TrackdockResult<Vec<ReplaySessionSummary>> {
        self.reader()
            .list_replay_sessions(project_id, range, limit)
            .await
    }

    async fn query_replay_segments(
        &self,
        project_id: Uuid,
        session_id: &str,
    ) -> TrackdockResult<Vec<ReplaySegment>> {
        self.reader()
            .query_replay_segments(project_id, session_id)
            .await
    }

    async fn query_ai_observability(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<AiObservabilityResult> {
        self.reader()
            .query_ai_observability(project_id, range)
            .await
    }

    async fn delete_profile_data(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<u64> {
        let a = self
            .primary
            .delete_profile_data(project_id, profile_id)
            .await?;
        let _ = self
            .secondary
            .delete_profile_data(project_id, profile_id)
            .await?;
        Ok(a)
    }

    async fn delete_project_data(&self, project_id: Uuid) -> TrackdockResult<u64> {
        let a = self.primary.delete_project_data(project_id).await?;
        let _ = self.secondary.delete_project_data(project_id).await?;
        Ok(a)
    }

    async fn run_maintenance(&self, retention_days: u32) -> TrackdockResult<MaintenanceStats> {
        let s1 = self.primary.run_maintenance(retention_days).await?;
        let _ = self.secondary.run_maintenance(retention_days).await?;
        Ok(s1)
    }

    fn engine_name(&self) -> &'static str {
        if self.read_from_secondary {
            self.secondary.engine_name()
        } else {
            self.primary.engine_name()
        }
    }
}

#[derive(Debug, Default)]
pub struct MigrationReport {
    pub projects: usize,
    pub events_copied: u64,
    pub sessions_rebuilt: u64,
    pub profiles_copied: u64,
    pub replay_segments_copied: u64,
    pub crawler_hits_copied: u64,
}

/// Streams historical events, reconstructed sessions, profiles (with counters & identity aliases),
/// and paginated replay segments across any pair of `EventStore` implementations using idempotent
/// batch writes and cursor pagination so large migrations are restart-safe.
pub async fn backfill_event_store(
    meta: &Arc<dyn MetadataStore>,
    source: &Arc<dyn EventStore>,
    target: &Arc<dyn EventStore>,
    lookback_days: i64,
) -> Result<MigrationReport> {
    let projects = meta.list_projects().await?;
    let now_ms = Utc::now().timestamp_millis() + 60_000;
    let start_ms = now_ms - lookback_days.max(1) * 86_400_000;
    let range = DateRange {
        start_ms,
        end_ms: now_ms,
        timezone: "UTC".into(),
    };

    let mut report = MigrationReport {
        projects: projects.len(),
        ..Default::default()
    };

    for proj in &projects {
        // 1. Stream events with keyset cursor pagination, reconstructing sessions & identity_map aliases
        let mut cursor = None;
        let mut sessions_map: std::collections::HashMap<String, SessionDelta> =
            std::collections::HashMap::new();
        let mut seen_aliases: std::collections::HashSet<(String, String)> =
            std::collections::HashSet::new();
        let mut alias_mutations: Vec<ProfileMutation> = Vec::new();

        loop {
            let page = source
                .query_events(&EventListQuery {
                    project_id: proj.id,
                    range: range.clone(),
                    event_name: None,
                    profile_id: None,
                    filters: vec![],
                    cursor,
                    limit: 200,
                })
                .await?;
            if page.events.is_empty() {
                break;
            }
            target.insert_events(&page.events, true).await?;
            report.events_copied += page.events.len() as u64;

            for ev in &page.events {
                if !ev.device_id.is_empty()
                    && !ev.profile_id.is_empty()
                    && ev.device_id != ev.profile_id
                    && seen_aliases.insert((ev.device_id.clone(), ev.profile_id.clone()))
                {
                    alias_mutations.push(ProfileMutation::Alias {
                        project_id: proj.id,
                        device_id: ev.device_id.clone(),
                        profile_id: ev.profile_id.clone(),
                        updated_at_ms: ev.created_at_ms,
                    });
                }
                if !ev.session_id.is_empty() {
                    let is_pv = u32::from(ev.name == "screen_view");
                    sessions_map
                        .entry(ev.session_id.clone())
                        .and_modify(|s| {
                            if ev.created_at_ms < s.started_at_ms {
                                s.started_at_ms = ev.created_at_ms;
                                if !ev.path.is_empty() {
                                    s.entry_path = ev.path.clone();
                                }
                            }
                            if ev.created_at_ms > s.ended_at_ms {
                                s.ended_at_ms = ev.created_at_ms;
                                if !ev.path.is_empty() {
                                    s.exit_path = ev.path.clone();
                                }
                            }
                            s.duration_ms = (s.ended_at_ms - s.started_at_ms).max(0) as u64;
                            s.event_count += 1;
                            s.pageview_count += is_pv;
                            s.updated_at_ms = s.updated_at_ms.max(ev.created_at_ms);
                        })
                        .or_insert_with(|| SessionDelta {
                            project_id: proj.id,
                            session_id: ev.session_id.clone(),
                            profile_id: ev.profile_id.clone(),
                            device_id: ev.device_id.clone(),
                            started_at_ms: ev.created_at_ms,
                            ended_at_ms: ev.created_at_ms,
                            duration_ms: 0,
                            event_count: 1,
                            pageview_count: is_pv,
                            entry_path: ev.path.clone(),
                            exit_path: ev.path.clone(),
                            referrer: ev.referrer.clone(),
                            channel: ev.channel.clone(),
                            ai_engine: ev.ai_engine.clone(),
                            utm_source: ev.utm_source.clone(),
                            utm_medium: ev.utm_medium.clone(),
                            utm_campaign: ev.utm_campaign.clone(),
                            country: ev.country.clone(),
                            device: ev.device.clone(),
                            browser: ev.browser.clone(),
                            os: ev.os.clone(),
                            updated_at_ms: ev.created_at_ms,
                        });
                }
            }

            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }

        if !sessions_map.is_empty() {
            let all_sessions: Vec<SessionDelta> = sessions_map.into_values().collect();
            for chunk in all_sessions.chunks(200) {
                target.upsert_sessions(chunk).await?;
                report.sessions_rebuilt += chunk.len() as u64;
            }
        }
        if !alias_mutations.is_empty() {
            for chunk in alias_mutations.chunks(200) {
                target.apply_profile_mutations(chunk).await?;
            }
        }

        // 2. Copy profile snapshots & counters
        let mut offset = 0u32;
        loop {
            let page = source
                .query_profiles(&ProfileListQuery {
                    project_id: proj.id,
                    search: None,
                    limit: 100,
                    offset,
                })
                .await?;
            if page.profiles.is_empty() {
                break;
            }
            let mut mutations = Vec::with_capacity(page.profiles.len());
            for prof in &page.profiles {
                mutations.push(ProfileMutation::Identify {
                    project_id: proj.id,
                    profile_id: prof.profile_id.clone(),
                    device_id: None,
                    email: prof.email.clone(),
                    first_name: prof.first_name.clone(),
                    last_name: prof.last_name.clone(),
                    avatar: prof.avatar.clone(),
                    properties: prof.properties.clone(),
                    seen_at_ms: prof.last_seen_ms,
                });
                // Copy profile counters only when target does not already hold them (idempotent).
                if !prof.counters.is_empty() {
                    let existing = target
                        .query_profile_timeline(&ProfileTimelineQuery {
                            project_id: proj.id,
                            profile_id: prof.profile_id.clone(),
                            include_anonymous_history: false,
                            cursor: None,
                            limit: 1,
                        })
                        .await
                        .map(|t| t.counters)
                        .unwrap_or_default();
                    for (k, val) in &prof.counters {
                        if !existing.iter().any(|(ek, _)| ek == k) {
                            mutations.push(ProfileMutation::Increment {
                                project_id: proj.id,
                                profile_id: prof.profile_id.clone(),
                                metric_key: k.clone(),
                                delta: *val,
                                updated_at_ms: prof.last_seen_ms,
                            });
                        }
                    }
                }
            }
            target.apply_profile_mutations(&mutations).await?;
            report.profiles_copied += page.profiles.len() as u64;
            offset += page.profiles.len() as u32;
            if (offset as u64) >= page.total {
                break;
            }
        }

        // 3. Copy replay segments across paginated time windows (removes 100-session cap)
        let mut replay_end_ms = range.end_ms;
        let mut seen_sessions: std::collections::HashSet<String> = std::collections::HashSet::new();
        while replay_end_ms > range.start_ms {
            let win = DateRange {
                start_ms: range.start_ms,
                end_ms: replay_end_ms,
                timezone: "UTC".into(),
            };
            let sessions = source.list_replay_sessions(proj.id, &win, 100).await?;
            if sessions.is_empty() {
                break;
            }
            let mut min_start = replay_end_ms;
            let mut new_in_batch = 0usize;
            for sess in &sessions {
                min_start = min_start.min(sess.started_at_ms);
                if !seen_sessions.insert(sess.session_id.clone()) {
                    continue;
                }
                new_in_batch += 1;
                let segs = source
                    .query_replay_segments(proj.id, &sess.session_id)
                    .await?;
                for seg in segs {
                    target.insert_replay_segment(&seg).await?;
                    report.replay_segments_copied += 1;
                }
            }
            if sessions.len() < 100 || new_in_batch == 0 || min_start >= replay_end_ms {
                break;
            }
            replay_end_ms = min_start;
        }

        // 4. Stream GEO AI crawler hits using (created_at_ms, hit_id) keyset cursor pagination
        let mut crawler_cursor = None;
        loop {
            let (hits, next_cursor) = source
                .query_crawler_hits(proj.id, &range, crawler_cursor, 200)
                .await?;
            if hits.is_empty() {
                break;
            }
            target.insert_crawler_hits(&hits).await?;
            report.crawler_hits_copied += hits.len() as u64;
            match next_cursor {
                Some(next) => crawler_cursor = Some(next),
                None => break,
            }
        }
    }

    info!(
        from = source.engine_name(),
        to = target.engine_name(),
        projects = report.projects,
        events = report.events_copied,
        sessions = report.sessions_rebuilt,
        profiles = report.profiles_copied,
        replays = report.replay_segments_copied,
        crawler_hits = report.crawler_hits_copied,
        "completed online event store backfill"
    );
    Ok(report)
}

/// Losslessly migrates all metadata tables (organizations, users, memberships, invites, projects,
/// API clients/keys, dashboards, charts, alert rules, share links, and system_state) while
/// preserving every exact UUID so historical events never become orphaned.
pub async fn migrate_metadata_store(
    source: &Arc<dyn MetadataStore>,
    target: &Arc<dyn MetadataStore>,
) -> Result<usize> {
    let snapshot = source.export_metadata_snapshot().await?;
    let migrated = target.import_metadata_snapshot(&snapshot).await?;
    info!(migrated_projects = migrated, "completed lossless metadata store migration");
    Ok(migrated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seed;
    use trackdock_store_sqlite::SqliteStore;

    #[tokio::test]
    async fn backfills_events_and_profiles_idempotently_across_stores() {
        let src = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let dst = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let client = src.ensure_default_project().await.unwrap();

        let src_events: Arc<dyn EventStore> = src.clone();
        let src_meta: Arc<dyn MetadataStore> = src.clone();
        let dst_events: Arc<dyn EventStore> = dst.clone();

        let seeded = seed::seed_synthetic_data(&src_events, client.project_id, 40)
            .await
            .unwrap();
        assert!(seeded.events >= 40);

        let report1 = backfill_event_store(&src_meta, &src_events, &dst_events, 7)
            .await
            .unwrap();
        assert_eq!(report1.events_copied, seeded.events as u64);
        assert!(report1.profiles_copied > 0);
        assert_eq!(report1.crawler_hits_copied, seeded.crawler_hits as u64);

        // Re-running backfill must remain idempotent with identical final counts in destination
        let _ = backfill_event_store(&src_meta, &src_events, &dst_events, 7)
            .await
            .unwrap();
        let now_ms = Utc::now().timestamp_millis() + 60_000;
        let range = DateRange {
            start_ms: now_ms - 7 * 86_400_000,
            end_ms: now_ms,
            timezone: "UTC".into(),
        };
        let metrics = dst_events
            .query_metrics(&MetricsQuery {
                project_id: client.project_id,
                range: range.clone(),
                filters: vec![],
                compare_previous: false,
            })
            .await
            .unwrap();
        assert_eq!(metrics.total_events, seeded.events as u64);

        let crawlers = dst_events
            .query_crawler_summary(client.project_id, &range)
            .await
            .unwrap();
        assert_eq!(crawlers.total_hits, seeded.crawler_hits as u64);
    }

    #[tokio::test]
    async fn dual_event_store_mirrors_writes_and_switches_readers() {
        let primary = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let secondary = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let pid = Uuid::now_v7();

        let dual = DualEventStore::new(primary.clone(), secondary.clone(), true);
        let now = Utc::now().timestamp_millis();
        dual.insert_events(
            &[EnrichedEvent {
                event_id: Uuid::now_v7(),
                project_id: pid,
                name: "screen_view".into(),
                source: trackdock_core::EventSource::Web,
                profile_id: "synth_dual_1".into(),
                device_id: "synth_dev_1".into(),
                session_id: "sess_1".into(),
                created_at_ms: now,
                path: "/".into(),
                origin: String::new(),
                referrer: String::new(),
                channel: "direct".into(),
                ai_engine: String::new(),
                utm_source: String::new(),
                utm_medium: String::new(),
                utm_campaign: String::new(),
                country: "US".into(),
                region: String::new(),
                city: String::new(),
                device: "desktop".into(),
                browser: "Chrome".into(),
                os: "macOS".into(),
                revenue: None,
                currency: None,
                properties: serde_json::json!({}),
            }],
            true,
        )
        .await
        .unwrap();

        let q = MetricsQuery {
            project_id: pid,
            range: DateRange {
                start_ms: now - 60_000,
                end_ms: now + 60_000,
                timezone: "UTC".into(),
            },
            filters: vec![],
            compare_previous: false,
        };
        assert_eq!(primary.query_metrics(&q).await.unwrap().total_events, 1);
        assert_eq!(secondary.query_metrics(&q).await.unwrap().total_events, 1);
        assert_eq!(dual.query_metrics(&q).await.unwrap().total_events, 1);
    }

    #[tokio::test]
    async fn migrate_metadata_preserves_exact_project_uuids_and_clients() {
        let src = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let dst = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let src_client = src.ensure_default_project().await.unwrap();
        let src_meta: Arc<dyn MetadataStore> = src.clone();
        let dst_meta: Arc<dyn MetadataStore> = dst.clone();

        let count = migrate_metadata_store(&src_meta, &dst_meta).await.unwrap();
        assert_eq!(count, 1);
        let dst_proj = dst_meta.get_project(src_client.project_id).await.unwrap();
        assert!(dst_proj.is_some(), "migrated project must preserve exact UUID");
        let dst_cli = dst_meta.resolve_client(&src_client.client_id).await.unwrap();
        assert!(dst_cli.is_some(), "migrated API client key must remain valid");
    }
}
