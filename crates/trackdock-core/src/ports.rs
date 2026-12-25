use std::time::Duration;

use async_trait::async_trait;
use futures_core::stream::BoxStream;
use uuid::Uuid;

use crate::{
    AdminOrgSummary, AdminOrgUpdate, AdminUserSummary, AdminUserUpdate, AiCrawlerHit,
    AiObservabilityResult, AlertDeliveryRecord, AlertRuleRecord, AttributionContext,
    BreakdownQuery, BreakdownResult, ChartReportRecord, ClientMode, ClientRecord,
    CrawlerSummaryResult, CreatedClient, DashboardRecord, DateRange, EnrichedEvent, EventListQuery,
    EventPage, FunnelQuery, FunnelResult, GeoPagesQuery, GeoPagesResult, GeoPathDetailQuery,
    GeoPathDetailResult, GeoTrendsQuery, GeoTrendsResult, InstanceSettings, LinkOAuthResult,
    LiveEventDto,
    LiveStatsResult, MaintenanceStats, MetricsQuery, MetricsResult, OrgInviteRecord,
    OrgMemberRecord, OrgMembershipSummary, OrgRole, OrganizationRecord, PagesQuery, PagesResult,
    PaymentWebhookProvider, ProfileListPage, ProfileListQuery, ProfileMutation,
    ProfileTimelineQuery, ProjectGscConnectionRecord, ProjectPaymentWebhookRecord, ProjectRecord, ProjectSettings,
    ProjectWidgetRecord, ReplaySegment, ReplaySessionSummary, RetentionQuery,
    RetentionResult, SearchEnginesQuery, SearchEnginesResult, SessionBreakdownQuery, SessionDelta,
    SessionListPage, SessionListQuery,
    ShareLinkRecord, TimelinePage, TrackdockResult, TrendQuery, TrendResult,
    UserOAuthAccountRecord, UserRecord, WidgetOptions, WidgetType,
};

/// A numeric series or a non-currency dimension has no way to represent mixed units.
pub async fn validate_revenue_aggregation(
    store: &dyn EventStore,
    project_id: Uuid,
    range: &DateRange,
    agg: crate::MetricAgg,
    field: Option<&crate::FieldRef>,
    dimension: Option<&crate::FieldRef>,
    event: Option<&str>,
    filters: &[crate::FilterRule],
) -> TrackdockResult<()> {
    use crate::{
        FieldRef::Column,
        FilterOp, FilterRule, MetricAgg,
        StandardColumn::{Currency, Name, Revenue},
    };
    if !matches!(
        agg,
        MetricAgg::Sum | MetricAgg::Avg | MetricAgg::Min | MetricAgg::Max | MetricAgg::P95
    ) || !matches!(field, None | Some(Column(Revenue)))
        || matches!(dimension, Some(Column(Currency)))
        || filters
            .iter()
            .any(|f| matches!(f.field, Column(Currency)) && matches!(f.op, FilterOp::Eq))
    {
        return Ok(());
    }
    let mut filters = filters.to_vec();
    if let Some(name) = event.filter(|s| !s.is_empty() && *s != "$all") {
        filters.push(FilterRule {
            field: Column(Name),
            op: FilterOp::Eq,
            value: Some(name.into()),
        });
    }
    let metrics = store
        .query_metrics(&MetricsQuery {
            project_id,
            range: range.clone(),
            filters,
            compare_previous: false,
        })
        .await?;
    if metrics.revenue_by_currency.len() > 1 {
        return Err(crate::TrackdockError::InvalidInput(
            "multiple revenue currencies: filter or group by currency".into(),
        ));
    }
    Ok(())
}

#[async_trait]
pub trait EventStore: Send + Sync {
    async fn has_events(&self) -> TrackdockResult<bool>;
    async fn has_project_events(&self, project_id: Uuid) -> TrackdockResult<bool>;
    async fn insert_events(&self, batch: &[EnrichedEvent], idempotent: bool)
        -> TrackdockResult<()>;
    async fn upsert_sessions(&self, batch: &[SessionDelta]) -> TrackdockResult<()>;
    async fn apply_profile_mutations(&self, batch: &[ProfileMutation]) -> TrackdockResult<()>;
    async fn insert_crawler_hits(&self, batch: &[AiCrawlerHit]) -> TrackdockResult<()>;
    async fn insert_replay_segment(&self, seg: &ReplaySegment) -> TrackdockResult<()>;

    async fn query_metrics(&self, q: &MetricsQuery) -> TrackdockResult<MetricsResult>;
    async fn query_live_stats(
        &self,
        project_id: Uuid,
        now_ms: i64,
    ) -> TrackdockResult<LiveStatsResult>;
    async fn query_trends(&self, q: &TrendQuery) -> TrackdockResult<TrendResult>;
    async fn query_funnel(&self, q: &FunnelQuery) -> TrackdockResult<FunnelResult>;
    async fn query_retention(&self, q: &RetentionQuery) -> TrackdockResult<RetentionResult>;
    async fn query_breakdown(&self, q: &BreakdownQuery) -> TrackdockResult<BreakdownResult>;
    async fn query_pages(&self, _q: &PagesQuery) -> TrackdockResult<PagesResult> {
        Ok(PagesResult::default())
    }
    async fn query_session_breakdown(
        &self,
        q: &SessionBreakdownQuery,
    ) -> TrackdockResult<BreakdownResult>;
    async fn query_sessions(&self, q: &SessionListQuery) -> TrackdockResult<SessionListPage>;
    async fn query_events(&self, q: &EventListQuery) -> TrackdockResult<EventPage>;
    async fn query_profiles(&self, q: &ProfileListQuery) -> TrackdockResult<ProfileListPage>;
    async fn query_profile_timeline(
        &self,
        q: &ProfileTimelineQuery,
    ) -> TrackdockResult<TimelinePage>;
    /// Looks up the most recent non-direct (or latest) browser/app attribution context for a
    /// profile (including anonymous `device_id`s linked via `identity_map`) so server-side
    /// Stripe/Polar revenue webhooks can be attributed to the originating channel / AI engine.
    async fn lookup_last_attribution(
        &self,
        _project_id: Uuid,
        _profile_id: &str,
    ) -> TrackdockResult<Option<AttributionContext>> {
        Ok(None)
    }
    async fn query_crawler_summary(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<CrawlerSummaryResult>;
    async fn query_geo_pages(&self, _q: &GeoPagesQuery) -> TrackdockResult<GeoPagesResult> {
        Ok(GeoPagesResult::default())
    }
    async fn query_geo_trends(&self, _q: &GeoTrendsQuery) -> TrackdockResult<GeoTrendsResult> {
        Ok(GeoTrendsResult::default())
    }
    async fn query_geo_path_detail(
        &self,
        _q: &GeoPathDetailQuery,
    ) -> TrackdockResult<GeoPathDetailResult> {
        Ok(GeoPathDetailResult::default())
    }
    async fn query_search_engines(
        &self,
        _q: &SearchEnginesQuery,
    ) -> TrackdockResult<SearchEnginesResult> {
        Ok(SearchEnginesResult::default())
    }
    /// Streams raw `ai_crawler_hits` rows with `(created_at_ms, hit_id)` keyset cursor pagination
    /// so cross-engine migrations (`migrate-store`) copy GEO crawler logs losslessly and idempotently.
    async fn query_crawler_hits(
        &self,
        project_id: Uuid,
        range: &DateRange,
        cursor: Option<(i64, Uuid)>,
        limit: u32,
    ) -> TrackdockResult<(Vec<AiCrawlerHit>, Option<(i64, Uuid)>)>;
    async fn alias_page(
        &self,
        project_id: Uuid,
        after: &str,
        profile: Option<&str>,
    ) -> TrackdockResult<Vec<ProfileMutation>> {
        let _ = (project_id, after, profile);
        Err(crate::TrackdockError::NotImplemented(
            "identity migration".into(),
        ))
    }

    async fn session_page(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<SessionDelta>> {
        let _ = (project, range, after);
        Err(crate::TrackdockError::NotImplemented(
            "session migration".into(),
        ))
    }

    async fn replay_session_ids(
        &self,
        project: Uuid,
        range: &DateRange,
        after: &str,
    ) -> TrackdockResult<Vec<String>> {
        let _ = (project, range, after);
        Err(crate::TrackdockError::NotImplemented(
            "replay migration".into(),
        ))
    }

    async fn run_project_maintenance(
        &self,
        project: Uuid,
        days: u32,
    ) -> TrackdockResult<MaintenanceStats> {
        let _ = (project, days);
        Err(crate::TrackdockError::NotImplemented(
            "project retention".into(),
        ))
    }

    async fn list_replay_sessions(
        &self,
        project_id: Uuid,
        range: &DateRange,
        limit: u32,
    ) -> TrackdockResult<Vec<ReplaySessionSummary>>;
    async fn query_replay_segments(
        &self,
        project_id: Uuid,
        session_id: &str,
    ) -> TrackdockResult<Vec<ReplaySegment>>;
    async fn query_ai_observability(
        &self,
        project_id: Uuid,
        range: &DateRange,
    ) -> TrackdockResult<AiObservabilityResult>;
    async fn delete_profile_data(
        &self,
        project_id: Uuid,
        profile_id: &str,
    ) -> TrackdockResult<u64>;
    /// Deletes all analytical data belonging to a deleted project so EventStore does not retain orphaned records.
    async fn delete_project_data(&self, _project_id: Uuid) -> TrackdockResult<u64> {
        Ok(0)
    }

    async fn run_maintenance(&self, retention_days: u32) -> TrackdockResult<MaintenanceStats>;
    fn engine_name(&self) -> &'static str;
}

pub struct EventClaim {
    pub created_at_ms: i64,
    pub received_at_ms: i64,
    pub lease_until_ms: i64,
}

#[async_trait]
pub trait MetadataStore: Send + Sync {
    async fn claim_event_id(
        &self,
        project_id: Uuid,
        receipt_id: Uuid,
        created_at_ms: i64,
    ) -> TrackdockResult<Option<EventClaim>>;
    async fn finish_event_claim(
        &self,
        project_id: Uuid,
        receipt_id: Uuid,
        claim: EventClaim,
        accepted: bool,
    ) -> TrackdockResult<()>;
    async fn prune_event_receipts(&self, now_ms: i64) -> TrackdockResult<()>;
    async fn resolve_client(&self, client_id: &str) -> TrackdockResult<Option<ClientRecord>>;
    async fn get_project(&self, project_id: Uuid) -> TrackdockResult<Option<ProjectRecord>>;
    async fn list_projects(&self) -> TrackdockResult<Vec<ProjectRecord>>;
    async fn list_projects_for_org(&self, org_id: Uuid) -> TrackdockResult<Vec<ProjectRecord>>;
    async fn list_projects_for_user(&self, user_id: Uuid) -> TrackdockResult<Vec<ProjectRecord>>;
    async fn create_project(
        &self,
        settings: ProjectSettings<'_>,
    ) -> TrackdockResult<(ProjectRecord, CreatedClient)>;
    async fn create_project_in_org(
        &self,
        org_id: Uuid,
        settings: ProjectSettings<'_>,
    ) -> TrackdockResult<(ProjectRecord, CreatedClient)>;
    async fn update_project(
        &self,
        project_id: Uuid,
        settings: ProjectSettings<'_>,
    ) -> TrackdockResult<Option<ProjectRecord>>;
    async fn transfer_project(
        &self,
        project_id: Uuid,
        target_org_id: Uuid,
    ) -> TrackdockResult<Option<ProjectRecord>>;
    async fn delete_project(&self, project_id: Uuid) -> TrackdockResult<bool>;

    async fn list_clients(&self, project_id: Uuid) -> TrackdockResult<Vec<ClientRecord>>;
    async fn set_security(&self, project: Uuid, policy: serde_json::Value) -> TrackdockResult<()>;
    async fn update_client(
        &self,
        project: Uuid,
        id: Uuid,
        policy: crate::ClientPolicy,
    ) -> TrackdockResult<ClientRecord>;
    async fn rotate_client(&self, project: Uuid, id: Uuid) -> TrackdockResult<CreatedClient>;
    async fn create_client(
        &self,
        project_id: Uuid,
        name: &str,
        mode: ClientMode,
        cors_origins: &[String],
    ) -> TrackdockResult<CreatedClient>;
    async fn revoke_client(&self, project_id: Uuid, client_record_id: Uuid)
        -> TrackdockResult<bool>;

    async fn upsert_analytics_group(
        &self,
        project: Uuid,
        id: &str,
        data: serde_json::Value,
    ) -> TrackdockResult<()>;
    async fn analytics_group(
        &self,
        project: Uuid,
        id: &str,
    ) -> TrackdockResult<Option<serde_json::Value>>;

    async fn get_system_state(&self, key: &str) -> TrackdockResult<Option<String>>;
    async fn set_system_state(&self, key: &str, value: &str) -> TrackdockResult<()>;
    async fn ensure_default_project(&self) -> TrackdockResult<ClientRecord>;

    async fn list_dashboards(&self, project_id: Uuid) -> TrackdockResult<Vec<DashboardRecord>>;
    async fn create_dashboard(
        &self,
        project_id: Uuid,
        name: &str,
        description: &str,
    ) -> TrackdockResult<DashboardRecord>;
    async fn update_dashboard(
        &self,
        project_id: Uuid,
        dashboard_id: Uuid,
        name: &str,
        description: &str,
    ) -> TrackdockResult<Option<DashboardRecord>>;
    async fn delete_dashboard(&self, project_id: Uuid, dashboard_id: Uuid)
        -> TrackdockResult<bool>;
    async fn list_charts(&self, dashboard_id: Uuid) -> TrackdockResult<Vec<ChartReportRecord>>;
    async fn create_chart(
        &self,
        dashboard_id: Uuid,
        project_id: Uuid,
        name: &str,
        chart_type: &str,
        query_spec: &serde_json::Value,
    ) -> TrackdockResult<ChartReportRecord>;
    async fn update_chart(
        &self,
        project_id: Uuid,
        chart_id: Uuid,
        name: &str,
        chart_type: &str,
        query_spec: &serde_json::Value,
    ) -> TrackdockResult<Option<ChartReportRecord>>;
    async fn delete_chart(&self, project_id: Uuid, chart_id: Uuid) -> TrackdockResult<bool>;

    async fn list_alerts(&self, project_id: Uuid) -> TrackdockResult<Vec<AlertRuleRecord>>;
    async fn list_all_enabled_alerts(&self) -> TrackdockResult<Vec<AlertRuleRecord>>;
    async fn create_alert(
        &self,
        project_id: Uuid,
        name: &str,
        kind: &str,
        condition_spec: &serde_json::Value,
        channels_spec: &serde_json::Value,
        cooldown_seconds: u32,
    ) -> TrackdockResult<AlertRuleRecord>;
    async fn update_alert(
        &self,
        project_id: Uuid,
        alert_id: Uuid,
        enabled: Option<bool>,
        name: Option<&str>,
        condition_spec: Option<&serde_json::Value>,
        channels_spec: Option<&serde_json::Value>,
        cooldown_seconds: Option<u32>,
    ) -> TrackdockResult<Option<AlertRuleRecord>>;
    async fn delete_alert(&self, project_id: Uuid, alert_id: Uuid) -> TrackdockResult<bool>;
    async fn record_alert_delivery(
        &self,
        alert_id: Uuid,
        project_id: Uuid,
        event_name: &str,
        status: &str,
        message: &str,
    ) -> TrackdockResult<AlertDeliveryRecord>;
    async fn list_alert_deliveries(
        &self,
        project_id: Uuid,
        limit: u32,
    ) -> TrackdockResult<Vec<AlertDeliveryRecord>>;

    async fn list_share_links(&self, project_id: Uuid) -> TrackdockResult<Vec<ShareLinkRecord>>;
    async fn create_share_link(
        &self,
        project_id: Uuid,
        dashboard_id: Option<Uuid>,
        password_hash: Option<&str>,
        expires_at_ms: Option<i64>,
    ) -> TrackdockResult<ShareLinkRecord>;
    async fn resolve_share_link(
        &self,
        token: &str,
    ) -> TrackdockResult<Option<(ShareLinkRecord, Option<String>)>>;
    async fn delete_share_link(&self, project_id: Uuid, share_id: Uuid) -> TrackdockResult<bool>;

    async fn list_project_widgets(
        &self,
        project_id: Uuid,
    ) -> TrackdockResult<Vec<ProjectWidgetRecord>>;
    async fn upsert_project_widget(
        &self,
        project_id: Uuid,
        widget_type: WidgetType,
        enabled: bool,
        options: WidgetOptions,
    ) -> TrackdockResult<ProjectWidgetRecord>;
    async fn resolve_project_widget(
        &self,
        token: &str,
    ) -> TrackdockResult<Option<ProjectWidgetRecord>>;

    async fn list_project_payment_webhooks(
        &self,
        project_id: Uuid,
    ) -> TrackdockResult<Vec<ProjectPaymentWebhookRecord>>;
    async fn get_project_payment_webhook(
        &self,
        project_id: Uuid,
        provider: PaymentWebhookProvider,
    ) -> TrackdockResult<Option<ProjectPaymentWebhookRecord>>;
    async fn upsert_project_payment_webhook(
        &self,
        project_id: Uuid,
        provider: PaymentWebhookProvider,
        signing_secret: &str,
        secret_hint: &str,
    ) -> TrackdockResult<ProjectPaymentWebhookRecord>;
    async fn delete_project_payment_webhook(
        &self,
        project_id: Uuid,
        provider: PaymentWebhookProvider,
    ) -> TrackdockResult<bool>;

    async fn get_project_gsc_connection(
        &self,
        _project_id: Uuid,
    ) -> TrackdockResult<Option<ProjectGscConnectionRecord>> {
        Ok(None)
    }
    #[allow(clippy::too_many_arguments)]
    async fn upsert_project_gsc_connection(
        &self,
        _project_id: Uuid,
        _google_email: &str,
        _site_url: Option<&str>,
        _brand_terms: &str,
        _encrypted_refresh_token: &str,
        _encrypted_access_token: Option<&str>,
        _token_expires_at_ms: Option<i64>,
    ) -> TrackdockResult<ProjectGscConnectionRecord> {
        Err(crate::TrackdockError::NotImplemented(
            "gsc connections not implemented".into(),
        ))
    }
    async fn update_project_gsc_config(
        &self,
        _project_id: Uuid,
        _site_url: Option<&str>,
        _brand_terms: &str,
    ) -> TrackdockResult<Option<ProjectGscConnectionRecord>> {
        Ok(None)
    }
    async fn delete_project_gsc_connection(&self, _project_id: Uuid) -> TrackdockResult<bool> {
        Ok(false)
    }

    async fn count_users(&self) -> TrackdockResult<u64>;
    async fn register_user(
        &self,
        email: &str,
        name: &str,
        password_hash: &str,
        invite: Option<&OrgInviteRecord>,
        allow: bool,
        org_name: Option<&str>,
    ) -> TrackdockResult<(UserRecord, bool)>;
    async fn accept_invite(
        &self,
        inv: &OrgInviteRecord,
        user: &UserRecord,
    ) -> TrackdockResult<OrgRole>;
    async fn upgrade_password(&self, id: Uuid, old: &str, new: &str) -> TrackdockResult<()>;
    async fn create_user(
        &self,
        email: &str,
        name: &str,
        password_hash: &str,
    ) -> TrackdockResult<UserRecord>;
    async fn find_user_with_hash(
        &self,
        email: &str,
    ) -> TrackdockResult<Option<(UserRecord, String)>>;
    async fn get_user_with_hash(
        &self,
        user_id: Uuid,
    ) -> TrackdockResult<Option<(UserRecord, String)>>;
    async fn get_user(&self, user_id: Uuid) -> TrackdockResult<Option<UserRecord>>;
    async fn update_user_name(
        &self,
        user_id: Uuid,
        name: &str,
    ) -> TrackdockResult<Option<UserRecord>>;
    async fn set_user_password(
        &self,
        user_id: Uuid,
        new_password_hash: &str,
    ) -> TrackdockResult<bool>;

    // User OAuth / SSO Linked Accounts (mutual binding across GitHub, Google, OIDC)
    async fn list_user_oauth_accounts(
        &self,
        user_id: Uuid,
    ) -> TrackdockResult<Vec<UserOAuthAccountRecord>>;
    async fn find_user_by_oauth_identity(
        &self,
        provider: &str,
        provider_user_id: &str,
    ) -> TrackdockResult<Option<UserRecord>>;
    async fn link_user_oauth_account(
        &self,
        user_id: Uuid,
        provider: &str,
        provider_user_id: &str,
        provider_email: Option<&str>,
        provider_username: Option<&str>,
    ) -> TrackdockResult<LinkOAuthResult>;
    /// Atomically unlinks `provider` from `user_id` while enforcing lockout protection
    /// (fails if the user has neither a usable password nor another linked OAuth account).
    async fn unlink_user_oauth_account(
        &self,
        user_id: Uuid,
        provider: &str,
    ) -> TrackdockResult<bool>;

    // Multi-tenancy: Organizations, Memberships (RBAC), and Invitations
    async fn list_all_orgs(&self) -> TrackdockResult<Vec<OrganizationRecord>>;
    async fn list_user_orgs(&self, user_id: Uuid) -> TrackdockResult<Vec<OrgMembershipSummary>>;
    async fn get_org(&self, org_id: Uuid) -> TrackdockResult<Option<OrganizationRecord>>;
    async fn create_org(
        &self,
        name: &str,
        owner_user_id: Uuid,
    ) -> TrackdockResult<(OrganizationRecord, ProjectRecord, CreatedClient)>;
    async fn update_org(
        &self,
        org_id: Uuid,
        name: &str,
    ) -> TrackdockResult<Option<OrganizationRecord>>;
    async fn delete_org(&self, org_id: Uuid) -> TrackdockResult<bool>;

    async fn get_member_role(
        &self,
        org_id: Uuid,
        user_id: Uuid,
    ) -> TrackdockResult<Option<OrgRole>>;
    async fn list_org_members(&self, org_id: Uuid) -> TrackdockResult<Vec<OrgMemberRecord>>;
    async fn upsert_org_member(
        &self,
        org_id: Uuid,
        user_id: Uuid,
        role: OrgRole,
    ) -> TrackdockResult<()>;
    async fn remove_org_member(&self, org_id: Uuid, user_id: Uuid) -> TrackdockResult<bool>;
    async fn count_org_owners(&self, org_id: Uuid) -> TrackdockResult<u64>;

    async fn list_org_invites(&self, org_id: Uuid) -> TrackdockResult<Vec<OrgInviteRecord>>;
    async fn create_org_invite(
        &self,
        org_id: Uuid,
        email: &str,
        role: OrgRole,
        invited_by: Option<Uuid>,
        expires_at_ms: i64,
    ) -> TrackdockResult<OrgInviteRecord>;
    async fn resolve_org_invite(&self, token: &str) -> TrackdockResult<Option<OrgInviteRecord>>;
    /// Atomically marks an invitation as accepted only if it has not been accepted yet.
    /// Returns `true` when this call claimed the invitation, `false` if already redeemed.
    async fn mark_org_invite_accepted(&self, invite_id: Uuid) -> TrackdockResult<bool>;
    async fn delete_org_invite(&self, org_id: Uuid, invite_id: Uuid) -> TrackdockResult<bool>;

    // Instance Administration (Global Super-Admin Console & Runtime Settings)
    async fn list_admin_org_summaries(&self) -> TrackdockResult<Vec<AdminOrgSummary>>;
    async fn list_admin_user_summaries(&self) -> TrackdockResult<Vec<AdminUserSummary>>;
    async fn admin_update_org(
        &self,
        org_id: Uuid,
        patch: &AdminOrgUpdate,
    ) -> TrackdockResult<Option<OrganizationRecord>>;
    async fn admin_update_user(
        &self,
        user_id: Uuid,
        actor_id: Uuid,
        patch: &AdminUserUpdate,
    ) -> TrackdockResult<Option<UserRecord>>;
    async fn admin_delete_user(&self, user_id: Uuid, actor_id: Uuid) -> TrackdockResult<bool>;
    async fn get_instance_settings(
        &self,
        default_allow_registration: bool,
        default_allow_invitation: bool,
    ) -> TrackdockResult<InstanceSettings>;
    async fn update_instance_settings(
        &self,
        allow_registration: Option<bool>,
        allow_invitation: Option<bool>,
        default_allow_registration: bool,
        default_allow_invitation: bool,
    ) -> TrackdockResult<InstanceSettings>;

    /// Exports all metadata tables with exact UUIDs & hashes for lossless cross-engine migration.
    async fn export_metadata_snapshot(&self) -> TrackdockResult<serde_json::Value> {
        Err(crate::TrackdockError::NotImplemented(
            "export_metadata_snapshot not implemented".into(),
        ))
    }
    /// Idempotently imports a snapshot produced by `export_metadata_snapshot`, preserving all UUIDs.
    /// Returns the number of projects in the imported snapshot.
    async fn import_metadata_snapshot(
        &self,
        _snapshot: &serde_json::Value,
    ) -> TrackdockResult<usize> {
        Err(crate::TrackdockError::NotImplemented(
            "import_metadata_snapshot not implemented".into(),
        ))
    }
}

#[async_trait]
pub trait RealtimeBroker: Send + Sync {
    fn backend(&self) -> &'static str {
        "local"
    }
    async fn publish(&self, project_id: Uuid, event: LiveEventDto) -> TrackdockResult<()>;
    async fn subscribe(
        &self,
        project_id: Uuid,
    ) -> TrackdockResult<BoxStream<'static, LiveEventDto>>;
}

#[async_trait]
pub trait CacheStore: Send + Sync {
    fn backend(&self) -> &'static str {
        "moka"
    }
    async fn get_bytes(&self, key: &str) -> TrackdockResult<Option<Vec<u8>>>;
    async fn set_bytes(&self, key: &str, val: Vec<u8>, ttl: Duration) -> TrackdockResult<()>;
    async fn invalidate_prefix(&self, prefix: &str) -> TrackdockResult<()>;
}
