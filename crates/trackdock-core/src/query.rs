use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{EnrichedEvent, TrackdockError, TrackdockResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DateRange {
    pub start_ms: i64,
    pub end_ms: i64,
    #[serde(default = "default_utc")]
    pub timezone: String,
}

pub fn default_utc() -> String {
    "UTC".to_string()
}

impl DateRange {
    pub fn validate(&self) -> TrackdockResult<()> {
        if self.end_ms <= self.start_ms {
            return Err(TrackdockError::InvalidInput(
                "date range end_ms must be greater than start_ms".into(),
            ));
        }
        const MAX_SPAN_MS: i64 = 366 * 24 * 60 * 60 * 1000;
        if self.end_ms.saturating_sub(self.start_ms) > MAX_SPAN_MS {
            return Err(TrackdockError::InvalidInput(
                "date range exceeds maximum 366-day span".into(),
            ));
        }
        Ok(())
    }

    /// Coarsens overly fine time buckets on long date ranges so queries never
    /// scan or emit tens of thousands of buckets (e.g., 365d with `Hour` -> `Day`).
    pub fn effective_bucket(&self, requested: TimeBucket) -> TimeBucket {
        const HOUR_MS: i64 = 3_600_000;
        const DAY_MS: i64 = 86_400_000;
        let span = self.end_ms.saturating_sub(self.start_ms);
        match requested {
            TimeBucket::Minute => {
                if span > 31 * DAY_MS {
                    TimeBucket::Day
                } else if span > 48 * HOUR_MS {
                    TimeBucket::Hour
                } else {
                    TimeBucket::Minute
                }
            }
            TimeBucket::Hour => {
                if span > 31 * DAY_MS {
                    TimeBucket::Day
                } else {
                    TimeBucket::Hour
                }
            }
            other => other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeBucket {
    Minute,
    Hour,
    Day,
    Week,
    Month,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "name", rename_all = "snake_case")]
pub enum FieldRef {
    Column(StandardColumn),
    Prop(String),
    Session(SessionField),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionField {
    Source,
    Referrer,
    Channel,
    AiEngine,
    UtmSource,
    UtmMedium,
    UtmCampaign,
}

impl SessionField {
    pub fn entry_key(self) -> &'static str {
        match self {
            Self::Source => "entry_source",
            Self::Referrer => "referrer",
            Self::Channel => "entry_channel",
            Self::AiEngine => "entry_ai",
            Self::UtmSource => "utm_source",
            Self::UtmMedium => "utm_medium",
            Self::UtmCampaign => "utm_campaign",
        }
    }
}

impl FieldRef {
    /// Security invariant: JSON property paths are strictly allowlisted before entering
    /// any SQL compiler to eliminate JSON-path SQL injection across SQLite, PG, and ClickHouse.
    pub fn validate(&self) -> TrackdockResult<()> {
        if let FieldRef::Prop(key) = self {
            validate_prop_key(key)?;
        }
        Ok(())
    }
}

pub fn validate_prop_key(key: &str) -> TrackdockResult<()> {
    if key.is_empty() || key.len() > 64 {
        return Err(TrackdockError::InvalidInput(
            "property key length must be between 1 and 64".into(),
        ));
    }
    let mut chars = key.chars();
    let first = chars.next().unwrap();
    if !(first.is_ascii_alphanumeric() || first == '_') {
        return Err(TrackdockError::InvalidInput(format!(
            "invalid property key start: {key}"
        )));
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return Err(TrackdockError::InvalidInput(format!(
            "invalid characters in property key: {key}"
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StandardColumn {
    Name,
    Source,
    ProfileId,
    DeviceId,
    SessionId,
    Path,
    Origin,
    Referrer,
    Channel,
    AiEngine,
    UtmSource,
    UtmMedium,
    UtmCampaign,
    Country,
    Region,
    City,
    Asn,
    NetworkProvider,
    Device,
    Browser,
    Os,
    Revenue,
    Currency,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOp {
    Eq,
    Neq,
    Contains,
    NotContains,
    StartsWith,
    Gt,
    Gte,
    Lt,
    Lte,
    In,
    NotIn,
    IsSet,
    IsNotSet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilterRule {
    pub field: FieldRef,
    pub op: FilterOp,
    pub value: Option<Value>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MetricAgg {
    Count,
    UniqueUsers,
    UniqueSessions,
    Sum,
    Avg,
    Min,
    Max,
    P95,
    EventsPerUser,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeriesSpec {
    pub id: String,
    pub event_name: Option<String>,
    pub agg: MetricAgg,
    pub agg_field: Option<FieldRef>,
    #[serde(default)]
    pub filters: Vec<FilterRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetricsQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    #[serde(default)]
    pub filters: Vec<FilterRule>,
    #[serde(default)]
    pub compare_previous: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MetricsResult {
    pub total_events: u64,
    pub unique_visitors: u64,
    pub total_sessions: u64,
    pub pageviews: u64,
    pub bounce_rate: f64,
    pub avg_session_duration_ms: f64,
    /// Compatibility scalar for a single currency only. Use the map for mixed periods.
    pub total_revenue: f64,
    pub revenue_by_currency: std::collections::BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<Box<MetricsResult>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub bucket: TimeBucket,
    pub series: Vec<SeriesSpec>,
    pub breakdown: Option<FieldRef>,
    #[serde(default = "default_breakdown_limit")]
    pub breakdown_limit: u32,
}

fn default_breakdown_limit() -> u32 {
    10
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TrendPoint {
    pub bucket_ms: i64,
    pub value: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TrendSeriesResult {
    pub id: String,
    pub breakdown_value: Option<String>,
    pub points: Vec<TrendPoint>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TrendResult {
    pub series: Vec<TrendSeriesResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunnelStep {
    pub label: String,
    pub event_name: String,
    #[serde(default)]
    pub filters: Vec<FilterRule>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FunnelOrder {
    Loose,
    Strict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunnelQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub steps: Vec<FunnelStep>,
    pub window_seconds: u64,
    #[serde(default = "default_loose")]
    pub order: FunnelOrder,
    pub breakdown: Option<FieldRef>,
}

fn default_loose() -> FunnelOrder {
    FunnelOrder::Loose
}

impl FunnelQuery {
    pub fn validate(&self) -> TrackdockResult<()> {
        self.range.validate()?;
        if !(2..=8).contains(&self.steps.len()) {
            return Err(TrackdockError::InvalidInput(
                "funnel requires between 2 and 8 steps".into(),
            ));
        }
        for step in &self.steps {
            for f in &step.filters {
                f.field.validate()?;
            }
        }
        if let Some(b) = &self.breakdown {
            b.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunnelStepResult {
    pub label: String,
    pub users: u64,
    pub conversion_rate: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FunnelResult {
    pub steps: Vec<FunnelStepResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetentionQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub start_event: FunnelStep,
    pub return_event: Option<FunnelStep>,
    pub period: TimeBucket,
    pub periods: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RetentionCohortRow {
    pub cohort_ms: i64,
    pub cohort_size: u64,
    pub retained: Vec<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RetentionResult {
    pub cohorts: Vec<RetentionCohortRow>,
}

/// Computes the effective observation cutoff timestamp for a retention query.
///
/// - For live ranges (`range.end_ms ≈ now`), the cutoff is `now` so cohorts that have not yet
///   reached period `k` do not emit misleading `0` retention cells.
/// - For historical ranges (`scan_end <= now`), all `periods` after `range.end_ms` have already
///   elapsed, so `scan_end` allows full cohort maturity.
pub fn retention_observation_cutoff_ms(range_end_ms: i64, scan_end_ms: i64, now_ms: i64) -> i64 {
    now_ms.max(range_end_ms).min(scan_end_ms)
}

/// Returns how many retention periods (`1..=periods`) have started for `cohort_ms` as of
/// `as_of_ms`. Period 0 is always mature; period `k` becomes mature once `cohort_ms + k * period_ms <= as_of_ms`.
pub fn mature_retention_periods(
    cohort_ms: i64,
    period_ms: i64,
    periods: usize,
    as_of_ms: i64,
) -> usize {
    if periods == 0 || period_ms <= 0 {
        return 0;
    }
    if as_of_ms <= cohort_ms {
        return 1;
    }
    let elapsed = ((as_of_ms - cohort_ms) / period_ms) as usize;
    (elapsed + 1).min(periods)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BreakdownQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub event_name: Option<String>,
    pub dimension: FieldRef,
    pub agg: MetricAgg,
    #[serde(default)]
    pub agg_field: Option<FieldRef>,
    #[serde(default)]
    pub filters: Vec<FilterRule>,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BreakdownRow {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<u64>,
    pub value: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BreakdownResult {
    pub rows: Vec<BreakdownRow>,
}

fn default_pages_limit() -> u32 {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PagesQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    #[serde(default = "default_pages_limit")]
    pub limit: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PageStatRow {
    pub path: String,
    pub title: Option<String>,
    pub views: u64,
    pub sessions: u64,
    pub prev_sessions: u64,
    pub entries: u64,
    pub exits: u64,
    pub bounce_rate: f64,
    pub avg_duration_ms: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PagesResult {
    pub pages: Vec<PageStatRow>,
}

fn default_geo_pages_limit() -> u32 {
    50
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoPagesQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    #[serde(default = "default_geo_pages_limit")]
    pub limit: u32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GeoPageStatus {
    /// High crawler error ratio (>= 20% of crawler hits returned 4xx/5xx).
    Blocked,
    /// Actively crawled by AI bots and driving AI search referral sessions.
    Performing,
    /// Repeatedly crawled (>= 3 hits) without any AI search referral sessions yet.
    CrawledNoReferrals,
    /// Driving AI search referrals despite zero recorded crawler hits in the window.
    UnderCrawled,
    #[default]
    Observed,
}

impl GeoPageStatus {
    /// Deterministic page-level GEO diagnosis shared across all storage engines.
    pub fn classify(crawler_hits: u64, crawler_error_hits: u64, ai_sessions: u64) -> Self {
        // Use exact integer arithmetic (`>= 20%`) so SQLite, PG, and ClickHouse agree identically.
        if crawler_hits > 0 && crawler_error_hits.saturating_mul(5) >= crawler_hits {
            Self::Blocked
        } else if crawler_hits > 0 && ai_sessions > 0 {
            Self::Performing
        } else if crawler_hits >= 3 && ai_sessions == 0 {
            Self::CrawledNoReferrals
        } else if crawler_hits == 0 && ai_sessions > 0 {
            Self::UnderCrawled
        } else {
            Self::Observed
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoPageRow {
    pub path: String,
    pub crawler_hits: u64,
    pub search_index_hits: u64,
    pub live_fetch_hits: u64,
    pub training_hits: u64,
    pub crawler_error_hits: u64,
    pub avg_crawler_latency_ms: f64,
    pub ai_sessions: u64,
    pub ai_visitors: u64,
    pub ai_bounce_rate: f64,
    pub ai_avg_duration_ms: f64,
    pub ai_revenue_events: u64,
    /// Compatibility scalar for a single currency only (0.0 when mixed currencies exist).
    pub ai_revenue: f64,
    pub ai_revenue_by_currency: std::collections::BTreeMap<String, f64>,
    pub top_ai_engine: String,
    pub top_bot: String,
    pub status: GeoPageStatus,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoPagesResult {
    pub pages: Vec<GeoPageRow>,
}

/// Normalizes an empty path to `"/"` to align `ai_crawler_hits.path` and `sessions.entry_path`.
pub fn normalize_geo_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Shared cross-engine assembler for [`GeoPagesResult`] so status classification,
/// single-currency revenue scalar rules, and deterministic sorting stay identical
/// across SQLite, PostgreSQL, and ClickHouse.
pub struct GeoPagesAssembler {
    rows: std::collections::HashMap<String, GeoPageRow>,
    top_bot_hits: std::collections::HashMap<String, u64>,
    top_engine_sessions: std::collections::HashMap<String, u64>,
}

impl Default for GeoPagesAssembler {
    fn default() -> Self {
        Self::new()
    }
}

impl GeoPagesAssembler {
    pub fn new() -> Self {
        Self {
            rows: std::collections::HashMap::new(),
            top_bot_hits: std::collections::HashMap::new(),
            top_engine_sessions: std::collections::HashMap::new(),
        }
    }

    pub fn record_crawl(
        &mut self,
        path: &str,
        crawler_hits: u64,
        search_index_hits: u64,
        live_fetch_hits: u64,
        training_hits: u64,
        crawler_error_hits: u64,
        avg_crawler_latency_ms: f64,
    ) {
        let key = normalize_geo_path(path);
        let row = self.rows.entry(key.clone()).or_insert_with(|| GeoPageRow {
            path: key,
            ..Default::default()
        });
        row.crawler_hits = crawler_hits;
        row.search_index_hits = search_index_hits;
        row.live_fetch_hits = live_fetch_hits;
        row.training_hits = training_hits;
        row.crawler_error_hits = crawler_error_hits;
        row.avg_crawler_latency_ms = avg_crawler_latency_ms.max(0.0);
    }

    pub fn record_top_bot(&mut self, path: &str, bot_name: &str, hits: u64) {
        if bot_name.is_empty() || hits == 0 {
            return;
        }
        let key = normalize_geo_path(path);
        let replace = match (self.top_bot_hits.get(&key), self.rows.get(&key)) {
            (Some(&best), Some(row)) => hits > best || (hits == best && bot_name < row.top_bot.as_str()),
            _ => true,
        };
        if replace {
            self.top_bot_hits.insert(key.clone(), hits);
            let row = self.rows.entry(key.clone()).or_insert_with(|| GeoPageRow {
                path: key,
                ..Default::default()
            });
            row.top_bot = bot_name.to_string();
        }
    }

    pub fn record_ai_sessions(
        &mut self,
        path: &str,
        ai_sessions: u64,
        ai_visitors: u64,
        bounces: u64,
        avg_duration_ms: f64,
    ) {
        let key = normalize_geo_path(path);
        let row = self.rows.entry(key.clone()).or_insert_with(|| GeoPageRow {
            path: key,
            ..Default::default()
        });
        row.ai_sessions = ai_sessions;
        row.ai_visitors = ai_visitors;
        row.ai_bounce_rate = if ai_sessions > 0 {
            (bounces as f64 / ai_sessions as f64) * 100.0
        } else {
            0.0
        };
        row.ai_avg_duration_ms = avg_duration_ms.max(0.0);
    }

    pub fn record_top_engine(&mut self, path: &str, ai_engine: &str, sessions: u64) {
        if ai_engine.is_empty() || sessions == 0 {
            return;
        }
        let key = normalize_geo_path(path);
        let replace = match (self.top_engine_sessions.get(&key), self.rows.get(&key)) {
            (Some(&best), Some(row)) => {
                sessions > best || (sessions == best && ai_engine < row.top_ai_engine.as_str())
            }
            _ => true,
        };
        if replace {
            self.top_engine_sessions.insert(key.clone(), sessions);
            let row = self.rows.entry(key.clone()).or_insert_with(|| GeoPageRow {
                path: key,
                ..Default::default()
            });
            row.top_ai_engine = ai_engine.to_string();
        }
    }

    pub fn record_revenue(&mut self, path: &str, currency: &str, amount: f64, events: u64) {
        if events == 0 && amount <= 0.0 {
            return;
        }
        let key = normalize_geo_path(path);
        let row = self.rows.entry(key.clone()).or_insert_with(|| GeoPageRow {
            path: key,
            ..Default::default()
        });
        row.ai_revenue_events = row.ai_revenue_events.saturating_add(events);
        let code = currency.trim().to_ascii_uppercase();
        let code = if code.is_empty() {
            "XXX".to_string()
        } else {
            code
        };
        *row.ai_revenue_by_currency.entry(code).or_insert(0.0) += amount;
    }

    pub fn finish(self, limit: u32) -> GeoPagesResult {
        let mut pages: Vec<GeoPageRow> = self
            .rows
            .into_values()
            .map(|mut row| {
                row.status = GeoPageStatus::classify(
                    row.crawler_hits,
                    row.crawler_error_hits,
                    row.ai_sessions,
                );
                // Compatibility scalar is populated only when a single currency is present.
                row.ai_revenue = if row.ai_revenue_by_currency.len() == 1 {
                    row.ai_revenue_by_currency.values().next().copied().unwrap_or(0.0)
                } else {
                    0.0
                };
                row
            })
            .collect();
        pages.sort_by(|a, b| {
            let a_total = a.ai_sessions.saturating_add(a.crawler_hits);
            let b_total = b.ai_sessions.saturating_add(b.crawler_hits);
            b_total
                .cmp(&a_total)
                .then_with(|| b.ai_sessions.cmp(&a.ai_sessions))
                .then_with(|| b.crawler_hits.cmp(&a.crawler_hits))
                .then_with(|| a.path.cmp(&b.path))
        });
        // Allow internal callers (e.g. GEO site audit correlating large sitemaps) to fetch
        // up to 50,000 crawled paths; public HTTP/MCP endpoints clamp `q.limit` to 200.
        pages.truncate(limit.clamp(1, 50_000) as usize);
        GeoPagesResult { pages }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoTrendsQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub bucket: TimeBucket,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoTrendsResult {
    pub search_index_hits: Vec<TrendPoint>,
    pub live_fetch_hits: Vec<TrendPoint>,
    pub training_hits: Vec<TrendPoint>,
    pub crawler_error_hits: Vec<TrendPoint>,
    pub ai_sessions: Vec<TrendPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoPathDetailQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub path: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoStatusCodeStat {
    pub status_code: u16,
    pub hits: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoEngineStat {
    pub ai_engine: String,
    pub sessions: u64,
    pub visitors: u64,
    pub bounce_rate: f64,
    pub avg_duration_ms: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoPathEventStat {
    pub event_name: String,
    pub count: u64,
    pub unique_users: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoPathDetailResult {
    pub path: String,
    pub bots: Vec<crate::CrawlerSourceStat>,
    pub status_codes: Vec<GeoStatusCodeStat>,
    pub engines: Vec<GeoEngineStat>,
    pub events: Vec<GeoPathEventStat>,
}

fn matches_domain(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn matches_brand_tld(host: &str, prefixes: &[&str]) -> bool {
    let suffix = prefixes.iter().find_map(|prefix| host.strip_prefix(prefix));
    matches!(
        suffix,
        Some(tld) if !tld.is_empty() && tld.chars().all(|c| c.is_ascii_lowercase() || c == '.')
    )
}

fn is_google_search_host(host: &str) -> bool {
    // Match Google Search country domains (`google.com`, `www.google.co.jp`, `m.google.com.hk`,
    // `scholar.google.com`, etc.) while excluding product subdomains such as OAuth (`accounts.`),
    // Gmail (`mail.`), Docs (`docs.`), Cloud (`console.cloud.`), and Gemini (`gemini.`).
    matches_brand_tld(
        host,
        &[
            "google.",
            "www.google.",
            "m.google.",
            "search.google.",
            "news.google.",
            "scholar.google.",
            "images.google.",
            "cse.google.",
            "lens.google.",
        ],
    )
}

/// Maps an organic search engine referrer URL or host into its canonical engine key
/// (`google`, `bing`, `duckduckgo`, `baidu`, `yahoo`, `yandex`, `brave`, `ecosia`,
/// `kagi`, `naver`, `sogou`, `360`, `qwant`, `startpage`, `seznam`).
pub fn classify_search_engine(referrer: &str) -> Option<&'static str> {
    let lc = referrer.trim().to_ascii_lowercase();
    if lc.is_empty() {
        return None;
    }
    // Extract host portion so query params like `?q=google.com` never misclassify.
    let without_scheme = lc
        .split_once("://")
        .map(|(_, rest)| rest)
        .or_else(|| lc.strip_prefix("//"))
        .unwrap_or(&lc);
    let authority = without_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.split(':').next().unwrap_or("").trim_end_matches('.');
    if host.is_empty() {
        return None;
    }
    if is_google_search_host(host) {
        return Some("google");
    }
    if matches_domain(host, "bing.com")
        || matches_brand_tld(host, &["bing.", "www.bing.", "cn.bing.", "m.bing."])
    {
        return Some("bing");
    }
    if matches_domain(host, "duckduckgo.com") {
        return Some("duckduckgo");
    }
    if matches_domain(host, "baidu.com") {
        return Some("baidu");
    }
    if matches_domain(host, "yahoo.com")
        || matches_brand_tld(
            host,
            &["search.yahoo.", "yahoo.co.", "www.yahoo.co.", "r.search.yahoo."],
        )
    {
        return Some("yahoo");
    }
    if matches_brand_tld(host, &["yandex.", "www.yandex.", "ya.ru"]) || host == "ya.ru" {
        return Some("yandex");
    }
    let exact_domains: &[(&str, &[&str])] = &[
        ("brave", &["search.brave.com"]),
        ("ecosia", &["ecosia.org"]),
        ("kagi", &["kagi.com"]),
        ("naver", &["naver.com"]),
        ("sogou", &["sogou.com"]),
        // Exact/subdomain match avoids false positives like `also.com` or `espresso.com`.
        ("360", &["so.com"]),
        ("qwant", &["qwant.com"]),
        ("startpage", &["startpage.com"]),
        ("seznam", &["seznam.cz"]),
    ];
    for (engine, domains) in exact_domains {
        if domains.iter().any(|d| matches_domain(host, d)) {
            return Some(engine);
        }
    }
    None
}

/// Maps a campaign `utm_source` alias or host into `(category, canonical_engine)` so
/// UTM-only organic and AI visits align with session entry attribution.
pub fn classify_utm_search_or_ai(utm_source: &str) -> Option<(&'static str, &'static str)> {
    let raw = utm_source.trim().to_ascii_lowercase();
    if raw.is_empty() {
        return None;
    }
    let without_scheme = raw
        .split_once("://")
        .map(|(_, rest)| rest)
        .or_else(|| raw.strip_prefix("//"))
        .unwrap_or(&raw);
    let host = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.');
    let host = host.strip_prefix("www.").filter(|r| !r.is_empty()).unwrap_or(host);
    if host.is_empty() {
        return None;
    }
    let ai_aliases: &[(&str, &[&str])] = &[
        ("chatgpt", &["chatgpt", "chatgpt.com", "chat.openai.com", "openai", "openai.com", "gpt"]),
        ("perplexity", &["perplexity", "perplexity.ai"]),
        ("claude", &["claude", "claude.ai"]),
        ("gemini", &["gemini", "gemini.google.com", "bard.google.com"]),
        ("notebooklm", &["notebooklm", "notebooklm.google.com"]),
        ("copilot", &["copilot", "copilot.microsoft.com"]),
        ("grok", &["grok", "grok.com", "x.ai"]),
        ("deepseek", &["deepseek", "deepseek.com"]),
        ("kimi", &["kimi", "kimi.moonshot.cn", "kimi.ai"]),
        ("qwen", &["qwen", "chat.qwen.ai", "qwen.ai"]),
        ("zhipu", &["zhipu", "chatglm.cn", "chat.z.ai"]),
        ("doubao", &["doubao", "doubao.com"]),
        ("yuanbao", &["yuanbao", "yuanbao.tencent.com"]),
        ("poe", &["poe", "poe.com"]),
        ("phind", &["phind", "phind.com"]),
        ("meta_ai", &["meta_ai", "meta.ai"]),
    ];
    for (engine, aliases) in ai_aliases {
        if aliases.iter().any(|a| matches_domain(host, a)) {
            return Some(("ai_search", engine));
        }
    }
    if let Some(eng) = classify_search_engine(host) {
        return Some(("organic_search", eng));
    }
    match host {
        "google" => Some(("organic_search", "google")),
        "bing" => Some(("organic_search", "bing")),
        "duckduckgo" => Some(("organic_search", "duckduckgo")),
        "baidu" => Some(("organic_search", "baidu")),
        "yahoo" => Some(("organic_search", "yahoo")),
        "yandex" => Some(("organic_search", "yandex")),
        "brave" => Some(("organic_search", "brave")),
        "ecosia" => Some(("organic_search", "ecosia")),
        "kagi" => Some(("organic_search", "kagi")),
        "naver" => Some(("organic_search", "naver")),
        "sogou" => Some(("organic_search", "sogou")),
        "360" => Some(("organic_search", "360")),
        "qwant" => Some(("organic_search", "qwant")),
        "startpage" => Some(("organic_search", "startpage")),
        "seznam" => Some(("organic_search", "seznam")),
        _ => None,
    }
}

fn default_search_engines_limit() -> u32 {
    25
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchEnginesQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    #[serde(default = "default_search_engines_limit")]
    pub limit: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SearchEngineStat {
    pub engine: String,
    /// `"organic_search"` or `"ai_search"`.
    pub category: String,
    pub sessions: u64,
    pub visitors: u64,
    pub bounce_rate: f64,
    pub avg_duration_ms: f64,
    pub revenue_events: u64,
    /// Compatibility scalar for a single currency only (0.0 when mixed currencies exist).
    pub revenue: f64,
    pub revenue_by_currency: std::collections::BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SearchEnginesResult {
    pub total_organic_sessions: u64,
    pub total_ai_sessions: u64,
    pub engines: Vec<SearchEngineStat>,
}

/// Shared cross-engine assembler for [`SearchEnginesResult`] that folds `(ai_engine, referrer)`
/// rows into canonical organic + AI search engine buckets with identical bounce, duration,
/// multi-currency revenue scalar, and deterministic sorting across SQLite, PG, and ClickHouse.
pub struct SearchEnginesAssembler {
    rows: std::collections::HashMap<(String, String), SearchEngineAccum>,
}

#[derive(Default)]
struct SearchEngineAccum {
    sessions: u64,
    visitors: u64,
    bounces: u64,
    dur_sum_ms: f64,
    dur_count: u64,
    revenue_events: u64,
    revenue_by_currency: std::collections::BTreeMap<String, f64>,
}

impl Default for SearchEnginesAssembler {
    fn default() -> Self {
        Self::new()
    }
}

impl SearchEnginesAssembler {
    pub fn new() -> Self {
        Self {
            rows: std::collections::HashMap::new(),
        }
    }

    fn resolve_key(
        ai_engine: &str,
        referrer: &str,
        utm_source: &str,
        channel: &str,
    ) -> Option<(String, String)> {
        // Respect session entry attribution precedence: explicit `utm_source` overrides referrer.
        if let Some((cat, eng)) = classify_utm_search_or_ai(utm_source) {
            return Some((cat.to_string(), eng.to_string()));
        }
        let ai = ai_engine.trim().to_ascii_lowercase();
        if !ai.is_empty() {
            return Some(("ai_search".to_string(), ai));
        }
        if let Some(eng) = classify_search_engine(referrer) {
            return Some(("organic_search".to_string(), eng.to_string()));
        }
        if channel == "organic_search" {
            return Some(("organic_search".to_string(), "other".to_string()));
        }
        None
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_sessions(
        &mut self,
        ai_engine: &str,
        referrer: &str,
        utm_source: &str,
        channel: &str,
        sessions: u64,
        visitors: u64,
        bounces: u64,
        dur_sum_ms: f64,
        dur_count: u64,
    ) {
        let Some(key) = Self::resolve_key(ai_engine, referrer, utm_source, channel) else {
            return;
        };
        let acc = self.rows.entry(key).or_default();
        acc.sessions = acc.sessions.saturating_add(sessions);
        acc.visitors = acc.visitors.saturating_add(visitors);
        acc.bounces = acc.bounces.saturating_add(bounces);
        acc.dur_sum_ms += dur_sum_ms.max(0.0);
        acc.dur_count = acc.dur_count.saturating_add(dur_count);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_revenue(
        &mut self,
        ai_engine: &str,
        referrer: &str,
        utm_source: &str,
        channel: &str,
        currency: &str,
        amount: f64,
        events: u64,
    ) {
        if events == 0 && amount <= 0.0 {
            return;
        }
        let Some(key) = Self::resolve_key(ai_engine, referrer, utm_source, channel) else {
            return;
        };
        let acc = self.rows.entry(key).or_default();
        acc.revenue_events = acc.revenue_events.saturating_add(events);
        let code = currency.trim().to_ascii_uppercase();
        let code = if code.is_empty() {
            "XXX".to_string()
        } else {
            code
        };
        *acc.revenue_by_currency.entry(code).or_insert(0.0) += amount;
    }

    pub fn finish(self, limit: u32) -> SearchEnginesResult {
        let mut total_organic_sessions = 0u64;
        let mut total_ai_sessions = 0u64;
        let mut engines: Vec<SearchEngineStat> = self
            .rows
            .into_iter()
            .map(|((category, engine), acc)| {
                if category == "ai_search" {
                    total_ai_sessions = total_ai_sessions.saturating_add(acc.sessions);
                } else {
                    total_organic_sessions = total_organic_sessions.saturating_add(acc.sessions);
                }
                let bounce_rate = if acc.sessions > 0 {
                    (acc.bounces as f64 / acc.sessions as f64) * 100.0
                } else {
                    0.0
                };
                let avg_duration_ms = if acc.dur_count > 0 {
                    acc.dur_sum_ms / acc.dur_count as f64
                } else {
                    0.0
                };
                let revenue = if acc.revenue_by_currency.len() == 1 {
                    acc.revenue_by_currency.values().next().copied().unwrap_or(0.0)
                } else {
                    0.0
                };
                SearchEngineStat {
                    engine,
                    category,
                    sessions: acc.sessions,
                    visitors: acc.visitors,
                    bounce_rate,
                    avg_duration_ms,
                    revenue_events: acc.revenue_events,
                    revenue,
                    revenue_by_currency: acc.revenue_by_currency,
                }
            })
            .collect();
        engines.sort_by(|a, b| {
            b.sessions
                .cmp(&a.sessions)
                .then_with(|| a.category.cmp(&b.category))
                .then_with(|| a.engine.cmp(&b.engine))
        });
        engines.truncate(limit.clamp(1, 100) as usize);
        SearchEnginesResult {
            total_organic_sessions,
            total_ai_sessions,
            engines,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventListQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub event_name: Option<String>,
    pub profile_id: Option<String>,
    #[serde(default)]
    pub filters: Vec<FilterRule>,
    pub cursor: Option<(i64, Uuid)>,
    pub limit: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EventPage {
    pub events: Vec<EnrichedEvent>,
    pub next_cursor: Option<(i64, Uuid)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileTimelineQuery {
    pub project_id: Uuid,
    pub profile_id: String,
    pub include_anonymous_history: bool,
    pub cursor: Option<(i64, Uuid)>,
    pub limit: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TimelinePage {
    pub events: Vec<EnrichedEvent>,
    pub counters: Vec<(String, f64)>,
    pub next_cursor: Option<(i64, Uuid)>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionDimension {
    EntryPath,
    ExitPath,
    Referrer,
    Channel,
    AiEngine,
    Country,
    Device,
    Browser,
    Os,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionBreakdownQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    pub dimension: SessionDimension,
    #[serde(default)]
    pub filters: Vec<FilterRule>,
    pub limit: u32,
}

/// OpenPanel-aligned bounce definition:
/// - Sessions with pageviews bounce when `pageview_count <= 1` (passive custom events like
///   impressions do not clear bounce on a single-page visit).
/// - Custom-event-only sessions (`pageview_count == 0`) fall back to `event_count <= 1`.
pub fn is_bounced_session(pageview_count: u32, event_count: u32) -> bool {
    if pageview_count > 0 {
        pageview_count <= 1
    } else {
        event_count <= 1
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionListQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub range: DateRange,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub bounce: Option<bool>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub browser: Option<String>,
    #[serde(default = "default_session_limit")]
    pub limit: u32,
    #[serde(default)]
    pub offset: u32,
}

fn default_session_limit() -> u32 {
    50
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionListRow {
    pub session_id: String,
    pub profile_id: String,
    pub device_id: String,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub duration_ms: u64,
    pub event_count: u32,
    pub pageview_count: u32,
    pub is_bounce: bool,
    pub entry_path: String,
    pub exit_path: String,
    pub referrer: String,
    pub channel: String,
    pub ai_engine: String,
    pub utm_source: String,
    pub country: String,
    pub device: String,
    pub browser: String,
    pub os: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionListPage {
    pub sessions: Vec<SessionListRow>,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProfileListQuery {
    #[serde(default)]
    pub project_id: Uuid,
    pub search: Option<String>,
    pub limit: u32,
    pub offset: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_sql_injection_in_property_key() {
        assert!(validate_prop_key("plan").is_ok());
        assert!(validate_prop_key("billing.tier-v2").is_ok());
        assert!(validate_prop_key("plan'; DROP TABLE events; --").is_err());
        assert!(validate_prop_key("").is_err());
        assert!(validate_prop_key(".leading_dot").is_err());
    }

    #[test]
    fn rejects_invalid_date_range() {
        let bad = DateRange {
            start_ms: 1000,
            end_ms: 1000,
            timezone: "UTC".into(),
        };
        assert!(bad.validate().is_err());
    }

    #[test]
    fn coarsens_overly_fine_buckets_on_long_date_ranges() {
        let base = 1_750_000_000_000_i64;
        let range_1d = DateRange {
            start_ms: base,
            end_ms: base + 86_400_000,
            timezone: "UTC".into(),
        };
        let range_7d = DateRange {
            start_ms: base,
            end_ms: base + 7 * 86_400_000,
            timezone: "UTC".into(),
        };
        let range_90d = DateRange {
            start_ms: base,
            end_ms: base + 90 * 86_400_000,
            timezone: "UTC".into(),
        };

        assert_eq!(range_1d.effective_bucket(TimeBucket::Minute), TimeBucket::Minute);
        assert_eq!(range_7d.effective_bucket(TimeBucket::Minute), TimeBucket::Hour);
        assert_eq!(range_7d.effective_bucket(TimeBucket::Hour), TimeBucket::Hour);
        assert_eq!(range_90d.effective_bucket(TimeBucket::Hour), TimeBucket::Day);
        assert_eq!(range_90d.effective_bucket(TimeBucket::Minute), TimeBucket::Day);
        assert_eq!(range_90d.effective_bucket(TimeBucket::Week), TimeBucket::Week);
    }

    #[test]
    fn mature_retention_periods_excludes_immature_future_buckets() {
        let day = 86_400_000_i64;
        let today = 20_000 * day;
        let now = today + 10 * 3_600_000; // 10:00 UTC today

        // Live 7d range ending now: today's cohort only has D0 mature; 2-day-old cohort has D0..D2.
        let live_cutoff = retention_observation_cutoff_ms(now, now + 7 * day, now);
        assert_eq!(mature_retention_periods(today, day, 7, live_cutoff), 1);
        assert_eq!(mature_retention_periods(today - day, day, 7, live_cutoff), 2);
        assert_eq!(mature_retention_periods(today - 2 * day, day, 7, live_cutoff), 3);
        assert_eq!(mature_retention_periods(today - 6 * day, day, 7, live_cutoff), 7);

        // Historical range from 30 days ago: all 7 periods have already elapsed.
        let hist_end = today - 30 * day;
        let hist_cutoff = retention_observation_cutoff_ms(hist_end, hist_end + 7 * day, now);
        assert_eq!(mature_retention_periods(hist_end - day, day, 7, hist_cutoff), 7);
    }

    #[test]
    fn geo_page_status_and_assembler_handle_all_states_and_multi_currency() {
        assert_eq!(GeoPageStatus::classify(10, 2, 5), GeoPageStatus::Blocked);
        assert_eq!(GeoPageStatus::classify(10, 1, 5), GeoPageStatus::Performing);
        assert_eq!(
            GeoPageStatus::classify(3, 0, 0),
            GeoPageStatus::CrawledNoReferrals
        );
        assert_eq!(GeoPageStatus::classify(0, 0, 4), GeoPageStatus::UnderCrawled);
        assert_eq!(GeoPageStatus::classify(2, 0, 0), GeoPageStatus::Observed);

        let mut asm = GeoPagesAssembler::new();
        asm.record_crawl("/docs", 10, 6, 3, 1, 0, 42.5);
        asm.record_top_bot("/docs", "OAI-SearchBot", 6);
        asm.record_ai_sessions("/docs", 5, 4, 1, 90_000.0);
        asm.record_top_engine("/docs", "chatgpt", 3);
        asm.record_revenue("/docs", "usd", 29.0, 1);
        asm.record_revenue("/docs", "eur", 19.0, 1);

        asm.record_crawl("/pricing", 5, 2, 2, 1, 2, 15.0);
        asm.record_revenue("/pricing", "USD", 99.0, 1);

        let out = asm.finish(50);
        assert_eq!(out.pages.len(), 2);
        assert_eq!(out.pages[0].path, "/docs");
        assert_eq!(out.pages[0].status, GeoPageStatus::Performing);
        assert_eq!(out.pages[0].ai_revenue, 0.0); // mixed currencies -> scalar 0.0
        assert_eq!(out.pages[0].ai_revenue_by_currency.get("USD"), Some(&29.0));
        assert_eq!(out.pages[0].ai_revenue_by_currency.get("EUR"), Some(&19.0));
        assert_eq!(out.pages[0].ai_revenue_events, 2);

        assert_eq!(out.pages[1].path, "/pricing");
        assert_eq!(out.pages[1].status, GeoPageStatus::Blocked);
        assert!((out.pages[1].ai_revenue - 99.0).abs() < 1e-9);
    }

    #[test]
    fn classifies_organic_search_engines_from_host_only() {
        assert_eq!(classify_search_engine("https://www.google.co.jp/search?q=rust"), Some("google"));
        assert_eq!(classify_search_engine("https://google.com/"), Some("google"));
        assert_eq!(classify_search_engine("https://m.google.com.hk/"), Some("google"));
        assert_eq!(classify_search_engine("https://scholar.google.com/"), Some("google"));
        assert_eq!(classify_search_engine("https://www.bing.com/"), Some("bing"));
        assert_eq!(classify_search_engine("https://search.brave.com/search?q=geo"), Some("brave"));
        assert_eq!(classify_search_engine("https://www.baidu.com/link"), Some("baidu"));
        assert_eq!(classify_search_engine("https://kagi.com/search"), Some("kagi"));
        // Query string mentioning google.com on another host must not misclassify.
        assert_eq!(classify_search_engine("https://news.example.test/?ref=google.com"), None);
        // Non-search Google product subdomains (OAuth, Gmail, Docs, Gemini, Cloud) must not count as Google Search.
        assert_eq!(classify_search_engine("https://accounts.google.com/"), None);
        assert_eq!(classify_search_engine("https://accounts.google.co.id/"), None);
        assert_eq!(classify_search_engine("https://mail.google.com/"), None);
        assert_eq!(classify_search_engine("https://docs.google.com/"), None);
        assert_eq!(classify_search_engine("https://gemini.google.com/"), None);
        assert_eq!(classify_search_engine("https://console.cloud.google.com/"), None);
        // Substring traps must never match unrelated hosts (e.g. `so.com` inside `also.com` / `espresso.com`).
        assert_eq!(classify_search_engine("https://also.com/"), None);
        assert_eq!(classify_search_engine("https://espresso.com/"), None);
        assert_eq!(classify_search_engine("https://notbing.example.test/"), None);
        assert_eq!(classify_search_engine("https://mybaidu.com/"), None);
        assert_eq!(classify_search_engine("https://www.so.com/s?q=rust"), Some("360"));
        assert_eq!(classify_search_engine("https://so.com/"), Some("360"));
        assert_eq!(classify_utm_search_or_ai("google"), Some(("organic_search", "google")));
        assert_eq!(classify_utm_search_or_ai("openai"), Some(("ai_search", "chatgpt")));
    }
}
