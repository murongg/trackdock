use std::sync::Arc;

use anyhow::Result;
use async_trait::async_trait;
use chrono::Utc;
use tracing::info;
use trackdock_core::{
    AiCrawlerHit, AiObservabilityResult, BreakdownQuery, BreakdownResult, CrawlerSummaryResult,
    DateRange, EnrichedEvent, EventListQuery, EventPage, EventStore, FunnelQuery, FunnelResult,
    LiveStatsResult, MaintenanceStats, MetadataStore, MetricsQuery, MetricsResult, ProfileListPage,
    ProfileListQuery, ProfileMutation, ProfileTimelineQuery, ReplaySegment, ReplaySessionSummary,
    RetentionQuery, RetentionResult, SessionBreakdownQuery, SessionDelta, TimelinePage,
    TrackdockResult, TrendQuery, TrendResult,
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
    async fn has_events(&self) -> TrackdockResult<bool> {
        Ok(self.primary.has_events().await? || self.secondary.has_events().await?)
    }

    async fn has_project_events(&self, project_id: Uuid) -> TrackdockResult<bool> {
        Ok(self.primary.has_project_events(project_id).await?
            || self.secondary.has_project_events(project_id).await?)
    }

    async fn insert_events(
        &self,
        batch: &[EnrichedEvent],
        idempotent: bool,
    ) -> TrackdockResult<()> {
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

    async fn query_sessions(
        &self,
        q: &trackdock_core::SessionListQuery,
    ) -> TrackdockResult<trackdock_core::SessionListPage> {
        self.reader().query_sessions(q).await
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

    async fn query_geo_pages(
        &self,
        q: &trackdock_core::GeoPagesQuery,
    ) -> TrackdockResult<trackdock_core::GeoPagesResult> {
        self.reader().query_geo_pages(q).await
    }

    async fn query_geo_trends(
        &self,
        q: &trackdock_core::GeoTrendsQuery,
    ) -> TrackdockResult<trackdock_core::GeoTrendsResult> {
        self.reader().query_geo_trends(q).await
    }

    async fn query_geo_path_detail(
        &self,
        q: &trackdock_core::GeoPathDetailQuery,
    ) -> TrackdockResult<trackdock_core::GeoPathDetailResult> {
        self.reader().query_geo_path_detail(q).await
    }

    async fn query_search_engines(
        &self,
        q: &trackdock_core::SearchEnginesQuery,
    ) -> TrackdockResult<trackdock_core::SearchEnginesResult> {
        self.reader().query_search_engines(q).await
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

    async fn query_pages(&self, q: &trackdock_core::PagesQuery) -> TrackdockResult<trackdock_core::PagesResult> {
        self.reader().query_pages(q).await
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

    async fn alias_page(
        &self,
        project_id: Uuid,
        after: &str,
        profile: Option<&str>,
    ) -> TrackdockResult<Vec<ProfileMutation>> {
        self.reader().alias_page(project_id, after, profile).await
    }

    async fn session_page(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<SessionDelta>> {
        self.reader().session_page(project, range, after).await
    }

    async fn replay_session_ids(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<String>> {
        self.reader()
            .replay_session_ids(project, range, after)
            .await
    }

    async fn run_project_maintenance(
        &self,
        project: Uuid,
        days: u32,
    ) -> TrackdockResult<MaintenanceStats> {
        let stats = self.primary.run_project_maintenance(project, days).await?;
        self.secondary
            .run_project_maintenance(project, days)
            .await?;
        Ok(stats)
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
    pub sessions_copied: u64,
    pub profiles_copied: u64,
    pub replay_segments_copied: u64,
    pub crawler_hits_copied: u64,
}

/// Streams historical events, session snapshots, profiles (with counters & identity aliases),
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
    anyhow::ensure!((1..=3650).contains(&lookback_days), "days must be 1..3650");
    let start_ms = now_ms - lookback_days * 86_400_000;
    // Half-open windows keep long backfills inside the interactive query limit.
    let windows: Vec<_> = (start_ms..now_ms)
        .step_by(365 * 86_400_000usize)
        .map(|start_ms| DateRange {
            start_ms,
            end_ms: (start_ms + 365 * 86_400_000).min(now_ms),
            timezone: "UTC".into(),
        })
        .collect();

    let mut report = MigrationReport {
        projects: projects.len(),
        ..Default::default()
    };

    for proj in &projects {
        // 1. Stream historical events and their stored session snapshots.
        for range in windows.iter().rev() {
            let mut cursor = None;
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

                match page.next_cursor {
                    Some(next) => cursor = Some(next),
                    None => break,
                }
            }

            // Reconstructing from a partial event history changes attribution and session duration.
            let mut after = String::new();
            loop {
                let sessions = source.session_page(proj.id, range, &after).await?;
                let Some(last) = sessions.last() else {
                    break;
                };
                after.clone_from(&last.session_id);
                target.upsert_sessions(&sessions).await?;
                report.sessions_copied += sessions.len() as u64;
                if sessions.len() < 200 {
                    break;
                }
            }
        }
        // Only the source identity map establishes ownership, never a shared server IP or UA.
        let mut after = String::new();
        loop {
            let aliases = source.alias_page(proj.id, &after, None).await?;
            let Some(ProfileMutation::Alias { device_id, .. }) = aliases.last() else {
                break;
            };
            after.clone_from(device_id);
            target.apply_profile_mutations(&aliases).await?;
            if aliases.len() < 200 {
                break;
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
                        .await?
                        .counters;
                    for (k, val) in &prof.counters {
                        if !existing.iter().any(|(ek, _)| ek == k) {
                            mutations.push(ProfileMutation::Increment {
                                operation_id: Uuid::now_v7(),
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

        let mut seen_sessions = std::collections::HashSet::new();
        for range in &windows {
            // Session IDs are unique even when hundreds of recordings start in one millisecond.
            let mut after = String::new();
            loop {
                let ids = source.replay_session_ids(proj.id, range, &after).await?;
                for id in &ids {
                    if !seen_sessions.insert(id.clone()) {
                        continue;
                    }
                    for segment in source.query_replay_segments(proj.id, id).await? {
                        target.insert_replay_segment(&segment).await?;
                        report.replay_segments_copied += 1;
                    }
                }
                if ids.len() < 100 {
                    break;
                }
                after = ids.last().unwrap().clone();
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
    }

    info!(
        from = source.engine_name(),
        to = target.engine_name(),
        projects = report.projects,
        events = report.events_copied,
        sessions = report.sessions_copied,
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
    info!(
        migrated_projects = migrated,
        "completed lossless metadata store migration"
    );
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

        let now = Utc::now().timestamp_millis();
        src.apply_profile_mutations(&[ProfileMutation::Alias {
            project_id: client.project_id,
            device_id: "synth_device_only".into(),
            profile_id: "synth_account".into(),
            updated_at_ms: now,
        }])
        .await
        .unwrap();
        for i in 0..101 {
            src.insert_replay_segment(&ReplaySegment {
                segment_id: Uuid::now_v7(),
                project_id: client.project_id,
                session_id: format!("synth_{i}"),
                profile_id: "synth".into(),
                seq: 1,
                started_at_ms: now,
                ended_at_ms: now,
                event_count: 1,
                payload: serde_json::json!([]),
                created_at_ms: now,
            })
            .await
            .unwrap();
        }
        let long = backfill_event_store(&src_meta, &src_events, &dst_events, 730)
            .await
            .unwrap();
        assert!(long.replay_segments_copied >= 101);
        let aliases = dst.alias_page(client.project_id, "", None).await.unwrap();
        assert!(aliases.iter().any(|m|matches!(m,ProfileMutation::Alias{device_id,profile_id,..} if device_id=="synth_device_only" && profile_id=="synth_account")));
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
        let exits = SessionBreakdownQuery {
            project_id: client.project_id,
            range: range.clone(),
            dimension: trackdock_core::SessionDimension::ExitPath,
            filters: vec![],
            limit: 20,
        };
        let expected = src.query_session_breakdown(&exits).await.unwrap();
        let actual = dst.query_session_breakdown(&exits).await.unwrap();
        assert_eq!(actual.rows.len(), expected.rows.len());
        assert_eq!(actual.rows[0].key, expected.rows[0].key);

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
                asn: String::new(),
                network_provider: String::new(),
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
        assert!(
            dst_proj.is_some(),
            "migrated project must preserve exact UUID"
        );
        let dst_cli = dst_meta
            .resolve_client(&src_client.client_id)
            .await
            .unwrap();
        assert!(
            dst_cli.is_some(),
            "migrated API client key must remain valid"
        );
    }
}
