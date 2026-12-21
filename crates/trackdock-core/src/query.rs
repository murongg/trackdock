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
}
