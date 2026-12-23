use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventSource {
    Web,
    Mobile,
    Desktop,
    Server,
    Webhook,
}

impl EventSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Mobile => "mobile",
            Self::Desktop => "desktop",
            Self::Server => "server",
            Self::Webhook => "webhook",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnrichedEvent {
    pub event_id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub source: EventSource,
    pub profile_id: String,
    pub device_id: String,
    pub session_id: String,
    pub created_at_ms: i64,

    pub path: String,
    pub origin: String,
    pub referrer: String,
    pub channel: String,
    pub ai_engine: String,
    pub utm_source: String,
    pub utm_medium: String,
    pub utm_campaign: String,
    pub country: String,
    pub region: String,
    pub city: String,
    #[serde(default)]
    pub asn: String,
    #[serde(default)]
    pub network_provider: String,
    pub device: String,
    pub browser: String,
    pub os: String,

    pub revenue: Option<f64>,
    pub currency: Option<String>,
    pub properties: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AttributionContext {
    pub referrer: String,
    pub channel: String,
    pub ai_engine: String,
    pub utm_source: String,
    pub utm_medium: String,
    pub utm_campaign: String,
    pub country: String,
    pub device: String,
    pub browser: String,
    pub os: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDelta {
    pub project_id: Uuid,
    pub session_id: String,
    pub profile_id: String,
    pub device_id: String,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub duration_ms: u64,
    pub event_count: u32,
    pub pageview_count: u32,
    pub entry_path: String,
    pub exit_path: String,
    pub referrer: String,
    pub channel: String,
    pub ai_engine: String,
    pub utm_source: String,
    pub utm_medium: String,
    pub utm_campaign: String,
    pub country: String,
    pub device: String,
    pub browser: String,
    pub os: String,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProfileMutation {
    Identify {
        project_id: Uuid,
        profile_id: String,
        device_id: Option<String>,
        email: Option<String>,
        first_name: Option<String>,
        last_name: Option<String>,
        avatar: Option<String>,
        properties: Value,
        seen_at_ms: i64,
    },
    Increment {
        // Persist the operation ID in the WAL so retries on either side of a dual write are safe.
        #[serde(default = "Uuid::now_v7")]
        operation_id: Uuid,
        project_id: Uuid,
        profile_id: String,
        metric_key: String,
        delta: f64,
        updated_at_ms: i64,
    },
    Alias {
        project_id: Uuid,
        device_id: String,
        profile_id: String,
        updated_at_ms: i64,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CrawlerVerification {
    #[default]
    Unverified,
    Verified,
    Suspected,
}

impl CrawlerVerification {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Verified => "verified",
            Self::Suspected => "suspected",
            Self::Unverified => "unverified",
        }
    }
}

impl From<&str> for CrawlerVerification {
    fn from(value: &str) -> Self {
        match value {
            "verified" => Self::Verified,
            "suspected" => Self::Suspected,
            _ => Self::Unverified,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiCrawlerHit {
    pub hit_id: Uuid,
    pub project_id: Uuid,
    pub bot_name: String,
    pub bot_category: String,
    // Older WAL entries have neither field. Never serialize a raw client IP here.
    #[serde(default)]
    pub verification: CrawlerVerification,
    #[serde(default)]
    pub network: String,
    pub method: String,
    pub path: String,
    pub status_code: u16,
    pub latency_ms: u32,
    pub response_bytes: u32,
    pub user_agent: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveEventDto {
    pub event_id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub profile_id: String,
    pub path: String,
    pub channel: String,
    pub ai_engine: String,
    pub country: String,
    #[serde(default)]
    pub asn: String,
    #[serde(default)]
    pub network_provider: String,
    pub created_at_ms: i64,
}

impl From<&EnrichedEvent> for LiveEventDto {
    fn from(e: &EnrichedEvent) -> Self {
        Self {
            event_id: e.event_id,
            project_id: e.project_id,
            name: e.name.clone(),
            profile_id: e.profile_id.clone(),
            path: e.path.clone(),
            channel: e.channel.clone(),
            ai_engine: e.ai_engine.clone(),
            country: e.country.clone(),
            asn: e.asn.clone(),
            network_provider: e.network_provider.clone(),
            created_at_ms: e.created_at_ms,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientMode {
    Read,
    Write,
    Root,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub client_id: String,
    pub secret_hash: String,
    pub mode: ClientMode,
    pub cors_origins: Vec<String>,
    #[serde(default)]
    pub disabled: bool,
    pub expires_at: Option<i64>,
}

impl ClientRecord {
    pub fn is_active(&self) -> bool {
        !self.disabled
            && self
                .expires_at
                .is_none_or(|end| end > chrono::Utc::now().timestamp_millis())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientPolicy {
    pub cors_origins: Vec<String>,
    pub disabled: bool,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectType {
    #[default]
    Web,
    App,
    Backend,
}

impl ProjectType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::App => "app",
            Self::Backend => "backend",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "app" | "mobile" | "ios" | "android" | "desktop" => Self::App,
            "backend" | "api" | "server" => Self::Backend,
            _ => Self::Web,
        }
    }
}

pub struct ProjectSettings<'a> {
    pub name: &'a str,
    pub project_type: ProjectType,
    pub timezone: Option<&'a str>,
    pub domain: &'a str,
    pub cors_origins: &'a [String],
    pub retention_days: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRecord {
    pub id: Uuid,
    pub org_id: Uuid,
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub project_type: ProjectType,
    #[serde(default = "crate::default_utc")]
    pub timezone: String,
    pub domain: String,
    pub cors_origins: Vec<String>,
    // Internal network ranges are only exposed through the admin security endpoint.
    #[serde(skip)]
    pub security: Option<Value>,
    pub retention_days: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MaintenanceStats {
    pub deleted_events: u64,
    pub dropped_partitions: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub description: String,
    pub is_default: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChartReportRecord {
    pub id: Uuid,
    pub dashboard_id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub chart_type: String,
    pub query_spec: Value,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CrawlerBotStat {
    pub bot_name: String,
    pub bot_category: String,
    pub hits: u64,
    pub error_hits: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrawlerSourceStat {
    pub bot_name: String,
    pub bot_category: String,
    pub verification: CrawlerVerification,
    pub network: String,
    pub hits: u64,
    pub error_hits: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CrawlerSummaryResult {
    pub total_hits: u64,
    pub error_hits: u64,
    pub by_bot: Vec<CrawlerBotStat>,
    pub by_source: Vec<CrawlerSourceStat>,
    pub top_paths: Vec<(String, u64)>,
}

impl CrawlerSummaryResult {
    // Keep the original per-bot totals even when a bot spans multiple networks or verdicts.
    pub fn from_sources(by_source: Vec<CrawlerSourceStat>, top_paths: Vec<(String, u64)>) -> Self {
        let mut bots = std::collections::BTreeMap::new();
        for row in &by_source {
            let totals = bots
                .entry((&row.bot_name, &row.bot_category))
                .or_insert_with(|| CrawlerBotStat {
                    bot_name: row.bot_name.clone(),
                    bot_category: row.bot_category.clone(),
                    ..Default::default()
                });
            totals.hits += row.hits;
            totals.error_hits += row.error_hits;
        }
        let mut by_bot: Vec<_> = bots.into_values().collect();
        by_bot.sort_by_key(|row| std::cmp::Reverse(row.hits));
        Self {
            total_hits: by_bot.iter().map(|b| b.hits).sum(),
            error_hits: by_bot.iter().map(|b| b.error_hits).sum(),
            by_bot,
            by_source,
            top_paths,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LiveStatsResult {
    pub online_visitors: u64,
    pub ai_online_visitors: u64,
    pub active_sessions: u64,
    /// 30 one-minute activity buckets ordered oldest -> newest.
    pub per_minute: Vec<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileSummary {
    pub profile_id: String,
    pub email: Option<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub avatar: Option<String>,
    pub properties: Value,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub event_count: u64,
    pub total_revenue: f64,
    pub revenue_by_currency: std::collections::BTreeMap<String, f64>,
    pub counters: Vec<(String, f64)>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProfileListPage {
    pub profiles: Vec<ProfileSummary>,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplaySegment {
    pub segment_id: Uuid,
    pub project_id: Uuid,
    pub session_id: String,
    pub profile_id: String,
    pub seq: u32,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub event_count: u32,
    pub payload: Value,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplaySessionSummary {
    pub session_id: String,
    pub profile_id: String,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub duration_ms: u64,
    pub segment_count: u64,
    pub event_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AiModelStat {
    pub model: String,
    pub provider: String,
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_cost_usd: f64,
    pub avg_latency_ms: f64,
    pub p95_latency_ms: f64,
    pub error_rate: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AiObservabilityResult {
    pub total_calls: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cost_usd: f64,
    pub avg_latency_ms: f64,
    pub by_model: Vec<AiModelStat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertRuleRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub enabled: bool,
    pub kind: String,
    pub condition_spec: Value,
    pub channels_spec: Value,
    pub cooldown_seconds: u32,
    pub last_triggered_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertDeliveryRecord {
    pub id: Uuid,
    pub alert_id: Uuid,
    pub project_id: Uuid,
    pub event_name: String,
    pub status: String,
    pub message: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShareLinkRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub dashboard_id: Option<Uuid>,
    pub token: String,
    pub has_password: bool,
    pub expires_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WidgetType {
    Realtime,
    Counter,
    Badge,
}

impl WidgetType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Realtime => "realtime",
            Self::Counter => "counter",
            Self::Badge => "badge",
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "realtime" => Some(Self::Realtime),
            "counter" => Some(Self::Counter),
            "badge" => Some(Self::Badge),
            _ => None,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WidgetOptions {
    #[serde(default = "default_true")]
    pub show_countries: bool,
    #[serde(default = "default_true")]
    pub show_referrers: bool,
    #[serde(default)]
    pub show_paths: bool,
    #[serde(default = "default_true")]
    pub show_branding: bool,
}

impl Default for WidgetOptions {
    fn default() -> Self {
        Self {
            show_countries: true,
            show_referrers: true,
            show_paths: false,
            show_branding: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectWidgetRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub widget_type: WidgetType,
    pub token: String,
    pub enabled: bool,
    pub options: WidgetOptions,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaymentWebhookProvider {
    Stripe,
    Polar,
    Dodo,
}

impl PaymentWebhookProvider {
    pub const ALL: [Self; 3] = [Self::Stripe, Self::Polar, Self::Dodo];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stripe => "stripe",
            Self::Polar => "polar",
            Self::Dodo => "dodo",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "stripe" => Some(Self::Stripe),
            "polar" => Some(Self::Polar),
            "dodo" | "dodopayments" => Some(Self::Dodo),
            _ => None,
        }
    }
}

/// Internal project-level payment webhook secret record.
/// Deliberately does not derive `Serialize` so raw signing secrets can never leak over HTTP.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectPaymentWebhookRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub provider: PaymentWebhookProvider,
    pub signing_secret: String,
    pub secret_hint: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Formats a safe display hint (e.g. `whsec_••••abcd`) without exposing the raw webhook secret.
pub fn mask_webhook_secret_hint(secret: &str) -> String {
    let trimmed = secret.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••".to_string();
    }
    let prefix_len = if let Some(idx) = trimmed.find('_') {
        let p = trimmed[..=idx].chars().count();
        if p <= 8 && p + 4 < chars.len() {
            p
        } else {
            2
        }
    } else {
        2
    };
    let prefix: String = chars[..prefix_len].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••{suffix}")
}

fn default_org_status() -> String {
    "active".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserRecord {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub is_instance_admin: bool,
    #[serde(default)]
    pub disabled_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserOAuthAccountRecord {
    pub id: Uuid,
    pub user_id: Uuid,
    pub provider: String,
    pub provider_user_id: String,
    #[serde(default)]
    pub provider_email: Option<String>,
    #[serde(default)]
    pub provider_username: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkOAuthResult {
    /// Successfully linked (or refreshed metadata for an existing identical link).
    Linked(UserOAuthAccountRecord),
    /// The external `(provider, provider_user_id)` is already linked to another user.
    AlreadyLinkedToOtherUser,
    /// The user already has a different external account linked for this `provider`.
    ProviderAlreadyLinked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrgRole {
    Owner,
    Admin,
    Write,
    Read,
}

impl OrgRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Write => "write",
            Self::Read => "read",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "owner" => Some(Self::Owner),
            "admin" => Some(Self::Admin),
            "write" | "member" => Some(Self::Write),
            "read" | "viewer" => Some(Self::Read),
            _ => None,
        }
    }

    pub fn can_manage_org(&self) -> bool {
        matches!(self, Self::Owner | Self::Admin)
    }

    pub fn can_write_analytics(&self) -> bool {
        matches!(self, Self::Owner | Self::Admin | Self::Write)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationRecord {
    pub id: Uuid,
    pub name: String,
    pub slug: String,
    pub plan: String,
    #[serde(default = "default_org_status")]
    pub status: String,
    #[serde(default)]
    pub monthly_event_limit: Option<i64>,
    #[serde(default)]
    pub retention_days: Option<i32>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceSettings {
    pub allow_registration: bool,
    pub allow_invitation: bool,
    pub allow_registration_overridden: bool,
    pub allow_invitation_overridden: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AdminOrgUpdate {
    pub name: Option<String>,
    pub plan: Option<String>,
    pub status: Option<String>,
    /// `Some(None)` clears the limit (unlimited); `Some(Some(n))` sets a monthly cap; `None` leaves unchanged.
    pub monthly_event_limit: Option<Option<i64>>,
    /// `Some(None)` clears override; `Some(Some(n))` sets org-level retention cap; `None` leaves unchanged.
    pub retention_days: Option<Option<i32>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AdminUserUpdate {
    pub is_instance_admin: Option<bool>,
    pub disabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminOrgSummary {
    pub org: OrganizationRecord,
    pub member_count: u64,
    pub project_count: u64,
    pub project_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminUserOrgRef {
    pub org_id: Uuid,
    pub org_name: String,
    pub org_slug: String,
    pub role: OrgRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminUserSummary {
    pub user: UserRecord,
    pub org_count: u64,
    pub orgs: Vec<AdminUserOrgRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgMembershipSummary {
    pub org: OrganizationRecord,
    pub role: OrgRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgMemberRecord {
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub email: String,
    pub name: String,
    pub role: OrgRole,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgInviteRecord {
    pub id: Uuid,
    pub org_id: Uuid,
    pub org_name: String,
    pub email: String,
    pub role: OrgRole,
    pub token: String,
    pub invited_by: Option<Uuid>,
    pub expires_at_ms: i64,
    pub accepted_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedClient {
    pub client: ClientRecord,
    pub client_secret: String,
}
