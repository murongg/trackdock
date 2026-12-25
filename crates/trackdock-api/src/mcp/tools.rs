use std::collections::BTreeSet;
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use trackdock_core::{
    BreakdownQuery, ChartReportRecord, DateRange, EventListQuery, EventStore, FieldRef, FilterOp,
    FilterRule, FunnelOrder, FunnelQuery, FunnelStep, MetadataStore, MetricAgg, MetricsQuery,
    ProfileListQuery, ProfileTimelineQuery, RetentionQuery, SeriesSpec, SessionBreakdownQuery,
    SessionDimension, SessionListQuery, StandardColumn, TimeBucket, TrackdockError, TrendQuery,
};
use trackdock_worker::validate_outbound_webhook_url;
use uuid::Uuid;

use crate::auth::hash_password;

use super::{list_accessible_projects, resolve_target_project, McpContext};

fn range_from_args(args: &Value, default_hours: i64) -> Result<DateRange, TrackdockError> {
    if let Some(v) = args.get("range") {
        let r: DateRange = serde_json::from_value(v.clone())
            .map_err(|e| TrackdockError::InvalidInput(format!("invalid range: {e}")))?;
        r.validate()?;
        return Ok(r);
    }
    let now = Utc::now().timestamp_millis();
    if let (Some(start_ms), Some(end_ms)) = (
        args.get("start_ms").and_then(Value::as_i64),
        args.get("end_ms").and_then(Value::as_i64),
    ) {
        let r = DateRange {
            start_ms,
            end_ms,
            timezone: args
                .get("timezone")
                .and_then(Value::as_str)
                .unwrap_or("UTC")
                .to_string(),
        };
        r.validate()?;
        return Ok(r);
    }
    let hours = args
        .get("hours")
        .and_then(Value::as_i64)
        .unwrap_or(default_hours)
        .clamp(1, 24 * 365);
    Ok(DateRange {
        start_ms: now - hours * 3_600_000,
        end_ms: now,
        timezone: "UTC".into(),
    })
}

fn parse_field_ref(raw: &str) -> Result<FieldRef, TrackdockError> {
    let trimmed = raw.trim();
    if let Some(prop) = trimmed.strip_prefix("props.") {
        let f = FieldRef::Prop(prop.to_string());
        f.validate()?;
        return Ok(f);
    }
    let col = match trimmed.to_ascii_lowercase().as_str() {
        "name" | "event" | "event_name" => StandardColumn::Name,
        "source" => StandardColumn::Source,
        "profile_id" => StandardColumn::ProfileId,
        "device_id" => StandardColumn::DeviceId,
        "session_id" => StandardColumn::SessionId,
        "path" => StandardColumn::Path,
        "origin" => StandardColumn::Origin,
        "referrer" => StandardColumn::Referrer,
        "channel" => StandardColumn::Channel,
        "ai_engine" => StandardColumn::AiEngine,
        "utm_source" => StandardColumn::UtmSource,
        "utm_medium" => StandardColumn::UtmMedium,
        "utm_campaign" => StandardColumn::UtmCampaign,
        "country" => StandardColumn::Country,
        "region" => StandardColumn::Region,
        "city" => StandardColumn::City,
        "asn" => StandardColumn::Asn,
        "network_provider" => StandardColumn::NetworkProvider,
        "device" => StandardColumn::Device,
        "browser" => StandardColumn::Browser,
        "os" => StandardColumn::Os,
        "revenue" => StandardColumn::Revenue,
        "currency" => StandardColumn::Currency,
        _ => {
            let f = FieldRef::Prop(trimmed.to_string());
            f.validate()?;
            return Ok(f);
        }
    };
    Ok(FieldRef::Column(col))
}

fn parse_metric_agg(raw: Option<&str>, default: MetricAgg) -> MetricAgg {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("count") => MetricAgg::Count,
        Some("unique_users" | "users" | "visitors") => MetricAgg::UniqueUsers,
        Some("unique_sessions" | "sessions") => MetricAgg::UniqueSessions,
        Some("sum") => MetricAgg::Sum,
        Some("avg") => MetricAgg::Avg,
        Some("min") => MetricAgg::Min,
        Some("max") => MetricAgg::Max,
        Some("p95") => MetricAgg::P95,
        Some("events_per_user") => MetricAgg::EventsPerUser,
        _ => default,
    }
}

fn parse_time_bucket(raw: Option<&str>, default: TimeBucket) -> TimeBucket {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("minute") => TimeBucket::Minute,
        Some("hour") => TimeBucket::Hour,
        Some("day") => TimeBucket::Day,
        Some("week") => TimeBucket::Week,
        Some("month") => TimeBucket::Month,
        _ => default,
    }
}

fn parse_filters(args: &Value) -> Result<Vec<FilterRule>, TrackdockError> {
    match args.get("filters") {
        Some(v) if !v.is_null() => serde_json::from_value(v.clone())
            .map_err(|e| TrackdockError::InvalidInput(format!("invalid filters: {e}"))),
        _ => Ok(Vec::new()),
    }
}

fn require_write(ctx: &McpContext, tool_name: &str) -> Result<(), TrackdockError> {
    if !ctx.can_write {
        return Err(TrackdockError::Unauthorized(format!(
            "tool '{tool_name}' requires a Root API client or Write/Admin/Owner workspace role"
        )));
    }
    Ok(())
}

fn require_uuid(args: &Value, key: &str) -> Result<Uuid, TrackdockError> {
    let raw = args
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| TrackdockError::InvalidInput(format!("{key} is required")))?;
    Uuid::parse_str(raw.trim())
        .map_err(|_| TrackdockError::InvalidInput(format!("invalid UUID for {key}: {raw}")))
}

fn slugify_dashboard(name: &str, id: Uuid) -> String {
    let id_str = id.to_string();
    let tail = &id_str[id_str.len().saturating_sub(6)..];
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in name.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        format!("dashboard-{tail}")
    } else {
        format!("{trimmed}-{tail}")
    }
}

fn range_key_to_hours(key: &str) -> i64 {
    match key {
        "24h" => 24,
        "7d" => 24 * 7,
        "30d" => 24 * 30,
        "90d" => 24 * 90,
        _ => 24 * 7,
    }
}

fn window_key_to_seconds(key: &str) -> u64 {
    match key {
        "1h" => 3_600,
        "24h" => 86_400,
        "30d" => 30 * 86_400,
        _ => 7 * 86_400,
    }
}

pub(crate) async fn execute_tool(
    events: &Arc<dyn EventStore>,
    meta: &Arc<dyn MetadataStore>,
    ctx: &McpContext,
    name: &str,
    args: Value,
) -> Result<Value, TrackdockError> {
    match name {
        // =====================================================================
        // A. Workspace & Project Discovery
        // =====================================================================
        "list_projects" => {
            let projects = list_accessible_projects(meta, ctx).await?;
            Ok(json!({
                "count": projects.len(),
                "default_project_id": ctx.default_project_id,
                "can_write": ctx.can_write,
                "projects": projects,
            }))
        }
        "get_project_info" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let now = Utc::now().timestamp_millis();
            let range = DateRange {
                start_ms: now - 30 * 24 * 3_600_000,
                end_ms: now,
                timezone: "UTC".into(),
            };
            let top_events = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::Name),
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![],
                    limit: 25,
                })
                .await?;
            let dashboards = meta.list_dashboards(project.id).await?;
            let alerts = meta.list_alerts(project.id).await?;
            Ok(json!({
                "project": project,
                "engine": events.engine_name(),
                "dashboard_count": dashboards.len(),
                "alert_count": alerts.len(),
                "top_events_30d": top_events.rows,
            }))
        }
        "get_dashboard_urls" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let org_slug = meta
                .get_org(project.org_id)
                .await?
                .map(|o| o.slug)
                .unwrap_or_else(|| "default".into());
            let base = args
                .get("base_url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.trim_end_matches('/').to_string())
                .or_else(|| ctx.base_url.clone())
                .unwrap_or_else(|| "http://127.0.0.1:3000".into());
            let prefix = format!("{base}/{org_slug}/{}", project.slug);
            let dashboards = meta.list_dashboards(project.id).await?;
            let dashboard_links: Vec<Value> = dashboards
                .iter()
                .map(|d| {
                    let slug = slugify_dashboard(&d.name, d.id);
                    json!({
                        "id": d.id,
                        "name": d.name,
                        "is_default": d.is_default,
                        "url": format!("{prefix}/dashboards/{slug}")
                    })
                })
                .collect();
            Ok(json!({
                "project_id": project.id,
                "project_slug": project.slug,
                "org_slug": org_slug,
                "urls": {
                    "overview": prefix,
                    "dashboards": format!("{prefix}/dashboards"),
                    "report_studio": format!("{prefix}/reports"),
                    "pages": format!("{prefix}/pages"),
                    "realtime": format!("{prefix}/realtime"),
                    "funnels": format!("{prefix}/funnels"),
                    "retention": format!("{prefix}/retention"),
                    "revenue": format!("{prefix}/revenue"),
                    "events": format!("{prefix}/events"),
                    "sessions": format!("{prefix}/sessions"),
                    "profiles": format!("{prefix}/profiles"),
                    "replays": format!("{prefix}/replays"),
                    "ai_geo": format!("{prefix}/geo"),
                    "alerts": format!("{prefix}/alerts"),
                    "settings": format!("{prefix}/settings"),
                },
                "dashboards": dashboard_links,
            }))
        }

        // =====================================================================
        // B. Core Analytics & Traffic
        // =====================================================================
        "query_metrics" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 24)?;
            let filters = parse_filters(&args)?;
            let compare_previous = args
                .get("compare_previous")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let res = events
                .query_metrics(&MetricsQuery {
                    project_id: project.id,
                    range,
                    filters,
                    compare_previous,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_live_stats" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let now = Utc::now().timestamp_millis();
            let stats = events.query_live_stats(project.id, now).await?;
            let range_30m = DateRange {
                start_ms: now - 30 * 60_000,
                end_ms: now,
                timezone: "UTC".into(),
            };
            let active_pages = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range_30m.clone(),
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::Path),
                    agg: MetricAgg::UniqueUsers,
                    agg_field: None,
                    filters: vec![],
                    limit: 10,
                })
                .await?;
            let active_countries = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range_30m,
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::Country),
                    agg: MetricAgg::UniqueUsers,
                    agg_field: None,
                    filters: vec![],
                    limit: 10,
                })
                .await?;
            Ok(json!({
                "online_visitors": stats.online_visitors,
                "ai_online_visitors": stats.ai_online_visitors,
                "active_sessions": stats.active_sessions,
                "per_minute": stats.per_minute,
                "active_pages_30m": active_pages.rows,
                "active_countries_30m": active_countries.rows,
            }))
        }
        "get_top_pages" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let mode = args.get("mode").and_then(Value::as_str).unwrap_or("top");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(15).clamp(1, 100) as u32;
            let rows = match mode {
                "entry" => events
                    .query_session_breakdown(&SessionBreakdownQuery {
                        project_id: project.id,
                        range,
                        dimension: SessionDimension::EntryPath,
                        filters: vec![],
                        limit,
                    })
                    .await?
                    .rows,
                "exit" => events
                    .query_session_breakdown(&SessionBreakdownQuery {
                        project_id: project.id,
                        range,
                        dimension: SessionDimension::ExitPath,
                        filters: vec![],
                        limit,
                    })
                    .await?
                    .rows,
                _ => events
                    .query_breakdown(&BreakdownQuery {
                        project_id: project.id,
                        range,
                        event_name: Some("screen_view".into()),
                        dimension: FieldRef::Column(StandardColumn::Path),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                        limit,
                    })
                    .await?
                    .rows,
            };
            Ok(json!({ "mode": mode, "rows": rows }))
        }
        "get_top_referrers" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let dim_str = args
                .get("dimension")
                .and_then(Value::as_str)
                .unwrap_or("referrer");
            let dimension = parse_field_ref(dim_str)?;
            let agg = parse_metric_agg(args.get("agg").and_then(Value::as_str), MetricAgg::UniqueSessions);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(15).clamp(1, 100) as u32;
            let res = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name: None,
                    dimension,
                    agg,
                    agg_field: None,
                    filters: vec![],
                    limit,
                })
                .await?;
            Ok(json!({ "dimension": dim_str, "rows": res.rows }))
        }
        "get_geo_breakdown" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let level = args.get("level").and_then(Value::as_str).unwrap_or("country");
            let col = match level {
                "region" => StandardColumn::Region,
                "city" => StandardColumn::City,
                _ => StandardColumn::Country,
            };
            let agg = parse_metric_agg(args.get("agg").and_then(Value::as_str), MetricAgg::UniqueUsers);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100) as u32;
            let res = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name: None,
                    dimension: FieldRef::Column(col),
                    agg,
                    agg_field: None,
                    filters: vec![],
                    limit,
                })
                .await?;
            Ok(json!({ "level": level, "rows": res.rows }))
        }
        "get_tech_breakdown" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let dim = args
                .get("dimension")
                .and_then(Value::as_str)
                .unwrap_or("browser");
            let col = match dim {
                "device" => StandardColumn::Device,
                "os" => StandardColumn::Os,
                "source" => StandardColumn::Source,
                _ => StandardColumn::Browser,
            };
            let agg = parse_metric_agg(args.get("agg").and_then(Value::as_str), MetricAgg::UniqueUsers);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(15).clamp(1, 100) as u32;
            let res = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name: None,
                    dimension: FieldRef::Column(col),
                    agg,
                    agg_field: None,
                    filters: vec![],
                    limit,
                })
                .await?;
            Ok(json!({ "dimension": dim, "rows": res.rows }))
        }
        "list_event_names" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 720)?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 100) as u32;
            let res = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::Name),
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![],
                    limit,
                })
                .await?;
            Ok(json!({ "events": res.rows }))
        }
        "query_trends" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let mut q = if let Some(raw_q) = args.get("query") {
                serde_json::from_value::<TrendQuery>(raw_q.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid TrendQuery: {e}")))?
            } else if args.get("series").is_some() && args.get("range").is_some() {
                serde_json::from_value::<TrendQuery>(args.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid TrendQuery: {e}")))?
            } else {
                let range = range_from_args(&args, 168)?;
                let bucket = parse_time_bucket(args.get("bucket").and_then(Value::as_str), TimeBucket::Day);
                let agg = parse_metric_agg(args.get("agg").and_then(Value::as_str), MetricAgg::UniqueUsers);
                let filters = parse_filters(&args)?;
                let agg_field = match args.get("agg_field").and_then(Value::as_str) {
                    Some(f) if !f.is_empty() => Some(parse_field_ref(f)?),
                    _ => None,
                };
                let event_list: Vec<String> = args
                    .get("events")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToOwned::to_owned)
                            .collect()
                    })
                    .filter(|v: &Vec<String>| !v.is_empty())
                    .unwrap_or_else(|| vec!["$all".into()]);
                let series = event_list
                    .into_iter()
                    .enumerate()
                    .map(|(idx, ev)| SeriesSpec {
                        id: format!("s{}", idx + 1),
                        event_name: if ev == "$all" { None } else { Some(ev) },
                        agg,
                        agg_field: agg_field.clone(),
                        filters: filters.clone(),
                    })
                    .collect();
                let breakdown = match args.get("breakdown").and_then(Value::as_str) {
                    Some(b) if !b.is_empty() && b != "none" => Some(parse_field_ref(b)?),
                    _ => None,
                };
                TrendQuery {
                    project_id: project.id,
                    range,
                    bucket,
                    series,
                    breakdown,
                    breakdown_limit: args
                        .get("breakdown_limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(8)
                        .clamp(1, 25) as u32,
                }
            };
            q.project_id = project.id;
            q.range.timezone = project.timezone;
            let res = events.query_trends(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_breakdown" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let mut q = if let Some(raw_q) = args.get("query") {
                serde_json::from_value::<BreakdownQuery>(raw_q.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid BreakdownQuery: {e}")))?
            } else if args.get("range").is_some() && args.get("dimension").map(Value::is_object).unwrap_or(false) {
                serde_json::from_value::<BreakdownQuery>(args.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid BreakdownQuery: {e}")))?
            } else {
                let range = range_from_args(&args, 168)?;
                let dim_raw = args
                    .get("dimension")
                    .and_then(Value::as_str)
                    .unwrap_or("name");
                let dimension = parse_field_ref(dim_raw)?;
                let event_name = args
                    .get("event_name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && *s != "$all")
                    .map(ToOwned::to_owned);
                let agg = parse_metric_agg(args.get("agg").and_then(Value::as_str), MetricAgg::Count);
                let agg_field = match args.get("agg_field").and_then(Value::as_str) {
                    Some(f) if !f.is_empty() => Some(parse_field_ref(f)?),
                    _ => None,
                };
                let filters = parse_filters(&args)?;
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(15).clamp(1, 100) as u32;
                BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name,
                    dimension,
                    agg,
                    agg_field,
                    filters,
                    limit,
                }
            };
            q.project_id = project.id;
            let res = events.query_breakdown(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_session_breakdown" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let dim_str = args
                .get("dimension")
                .and_then(Value::as_str)
                .ok_or_else(|| TrackdockError::InvalidInput("dimension is required".into()))?;
            let dimension: SessionDimension = serde_json::from_value(Value::String(dim_str.into()))
                .map_err(|_| TrackdockError::InvalidInput(format!("invalid session dimension: {dim_str}")))?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(15).clamp(1, 100) as u32;
            let res = events
                .query_session_breakdown(&SessionBreakdownQuery {
                    project_id: project.id,
                    range,
                    dimension,
                    filters: vec![],
                    limit,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "list_sessions" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 200) as u32;
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as u32;
            let opt_str = |k: &str| {
                args.get(k)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            };
            let res = events
                .query_sessions(&SessionListQuery {
                    project_id: project.id,
                    range,
                    search: opt_str("search"),
                    bounce: args.get("bounce").and_then(Value::as_bool),
                    country: opt_str("country"),
                    channel: opt_str("channel"),
                    os: opt_str("os"),
                    browser: opt_str("browser"),
                    limit,
                    offset,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_funnel" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let mut q = if let Some(raw_q) = args.get("query") {
                serde_json::from_value::<FunnelQuery>(raw_q.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid FunnelQuery: {e}")))?
            } else if args.get("range").is_some() && args.get("window_seconds").is_some()
                && args
                    .get("steps")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .map(Value::is_object)
                    .unwrap_or(false)
            {
                serde_json::from_value::<FunnelQuery>(args.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid FunnelQuery: {e}")))?
            } else {
                let range = range_from_args(&args, 168)?;
                let raw_steps = args
                    .get("steps")
                    .and_then(Value::as_array)
                    .ok_or_else(|| TrackdockError::InvalidInput("steps array (2-8 events) is required".into()))?;
                let mut steps = Vec::with_capacity(raw_steps.len());
                for item in raw_steps {
                    if let Some(ev) = item.as_str() {
                        steps.push(FunnelStep {
                            label: ev.to_string(),
                            event_name: ev.to_string(),
                            filters: vec![],
                        });
                    } else {
                        let step: FunnelStep = serde_json::from_value(item.clone())
                            .map_err(|e| TrackdockError::InvalidInput(format!("invalid funnel step: {e}")))?;
                        steps.push(step);
                    }
                }
                let window_seconds = args
                    .get("window_seconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(7 * 86_400);
                let order = match args.get("order").and_then(Value::as_str) {
                    Some("strict") => FunnelOrder::Strict,
                    _ => FunnelOrder::Loose,
                };
                FunnelQuery {
                    project_id: project.id,
                    range,
                    steps,
                    window_seconds,
                    order,
                    breakdown: None,
                }
            };
            q.project_id = project.id;
            q.validate()?;
            let res = events.query_funnel(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_retention" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let mut q = if let Some(raw_q) = args.get("query") {
                serde_json::from_value::<RetentionQuery>(raw_q.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid RetentionQuery: {e}")))?
            } else if args.get("start_event").map(Value::is_object).unwrap_or(false) {
                serde_json::from_value::<RetentionQuery>(args.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid RetentionQuery: {e}")))?
            } else {
                let range = range_from_args(&args, 14 * 24)?;
                let start_ev = args
                    .get("start_event")
                    .and_then(Value::as_str)
                    .unwrap_or("screen_view");
                let return_ev = args
                    .get("return_event")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && *s != "$all");
                let period = parse_time_bucket(args.get("period").and_then(Value::as_str), TimeBucket::Day);
                let periods = args
                    .get("periods")
                    .and_then(Value::as_u64)
                    .unwrap_or(7)
                    .clamp(1, 30) as u32;
                RetentionQuery {
                    project_id: project.id,
                    range,
                    start_event: FunnelStep {
                        label: start_ev.to_string(),
                        event_name: start_ev.to_string(),
                        filters: vec![],
                    },
                    return_event: return_ev.map(|ev| FunnelStep {
                        label: ev.to_string(),
                        event_name: ev.to_string(),
                        filters: vec![],
                    }),
                    period,
                    periods,
                }
            };
            q.project_id = project.id;
            q.range.timezone = project.timezone;
            let res = events.query_retention(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "list_recent_events" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 24)?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 200) as u32;
            let res = events
                .query_events(&EventListQuery {
                    project_id: project.id,
                    range,
                    event_name: args
                        .get("event_name")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    profile_id: args
                        .get("profile_id")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    filters: vec![],
                    cursor: None,
                    limit,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }

        // =====================================================================
        // C. Revenue & Attribution
        // =====================================================================
        "query_revenue_summary" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 720)?;
            let recent_limit = args
                .get("recent_limit")
                .and_then(Value::as_u64)
                .unwrap_or(15)
                .clamp(1, 50) as u32;
            let rev_filter = vec![FilterRule {
                field: FieldRef::Column(StandardColumn::Name),
                op: FilterOp::Eq,
                value: Some(Value::String("$revenue".into())),
            }];
            let metrics = events
                .query_metrics(&MetricsQuery {
                    project_id: project.id,
                    range: range.clone(),
                    filters: rev_filter,
                    compare_previous: true,
                })
                .await?;
            let single_currency = metrics.revenue_by_currency.len() <= 1;
            let agg_mode = if single_currency {
                MetricAgg::Sum
            } else {
                MetricAgg::Count
            };
            let agg_field = if single_currency {
                Some(FieldRef::Column(StandardColumn::Revenue))
            } else {
                None
            };
            let by_channel = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range.clone(),
                    event_name: Some("$revenue".into()),
                    dimension: FieldRef::Column(StandardColumn::Channel),
                    agg: agg_mode,
                    agg_field: agg_field.clone(),
                    filters: vec![],
                    limit: 10,
                })
                .await?;
            let by_country = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range.clone(),
                    event_name: Some("$revenue".into()),
                    dimension: FieldRef::Column(StandardColumn::Country),
                    agg: agg_mode,
                    agg_field: agg_field.clone(),
                    filters: vec![],
                    limit: 10,
                })
                .await?;
            let by_ai_engine = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range.clone(),
                    event_name: Some("$revenue".into()),
                    dimension: FieldRef::Column(StandardColumn::AiEngine),
                    agg: agg_mode,
                    agg_field: agg_field.clone(),
                    filters: vec![],
                    limit: 10,
                })
                .await?;
            let by_plan = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range.clone(),
                    event_name: Some("$revenue".into()),
                    dimension: FieldRef::Prop("plan".into()),
                    agg: agg_mode,
                    agg_field,
                    filters: vec![],
                    limit: 10,
                })
                .await?;
            let recent = events
                .query_events(&EventListQuery {
                    project_id: project.id,
                    range,
                    event_name: Some("$revenue".into()),
                    profile_id: None,
                    filters: vec![],
                    cursor: None,
                    limit: recent_limit,
                })
                .await?;
            let paying_customers = metrics.unique_visitors;
            let txn_count = metrics.total_events;
            let arpu = if paying_customers > 0 {
                metrics.total_revenue / paying_customers as f64
            } else {
                0.0
            };
            let aov = if txn_count > 0 {
                metrics.total_revenue / txn_count as f64
            } else {
                0.0
            };
            Ok(json!({
                "total_revenue": metrics.total_revenue,
                "revenue_by_currency": metrics.revenue_by_currency,
                "paying_customers": paying_customers,
                "transactions": txn_count,
                "arpu": (arpu * 100.0).round() / 100.0,
                "aov": (aov * 100.0).round() / 100.0,
                "breakdown_metric": if single_currency { "sum_revenue" } else { "transaction_count_mixed_currency" },
                "by_channel": by_channel.rows,
                "by_country": by_country.rows,
                "by_ai_engine": by_ai_engine.rows,
                "by_plan": by_plan.rows,
                "recent_transactions": recent.events.iter().map(|e| json!({
                    "event_id": e.event_id,
                    "profile_id": e.profile_id,
                    "revenue": e.revenue,
                    "currency": e.currency,
                    "channel": e.channel,
                    "ai_engine": e.ai_engine,
                    "country": e.country,
                    "plan": e.properties.get("plan"),
                    "created_at_ms": e.created_at_ms,
                })).collect::<Vec<_>>(),
            }))
        }

        // =====================================================================
        // D. Profiles & Session Replays
        // =====================================================================
        "list_profiles" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let search = args
                .get("search")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100) as u32;
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as u32;
            let res = events
                .query_profiles(&ProfileListQuery {
                    project_id: project.id,
                    search,
                    limit,
                    offset,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "get_profile_timeline" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let profile_id = args
                .get("profile_id")
                .and_then(Value::as_str)
                .ok_or_else(|| TrackdockError::InvalidInput("profile_id is required".into()))?
                .to_string();
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 200) as u32;
            let res = events
                .query_profile_timeline(&ProfileTimelineQuery {
                    project_id: project.id,
                    profile_id,
                    include_anonymous_history: true,
                    cursor: None,
                    limit,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "list_replay_sessions" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100) as u32;
            let sessions = events
                .list_replay_sessions(project.id, &range, limit)
                .await?;
            Ok(json!({ "count": sessions.len(), "sessions": sessions }))
        }
        "get_replay_session" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let session_id = args
                .get("session_id")
                .and_then(Value::as_str)
                .ok_or_else(|| TrackdockError::InvalidInput("session_id is required".into()))?;
            let include_payload = args
                .get("include_payload")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let segments = events.query_replay_segments(project.id, session_id).await?;
            let out: Vec<Value> = segments
                .into_iter()
                .map(|s| {
                    if include_payload {
                        serde_json::to_value(s).unwrap_or(Value::Null)
                    } else {
                        json!({
                            "segment_id": s.segment_id,
                            "session_id": s.session_id,
                            "profile_id": s.profile_id,
                            "seq": s.seq,
                            "started_at_ms": s.started_at_ms,
                            "ended_at_ms": s.ended_at_ms,
                            "event_count": s.event_count,
                            "created_at_ms": s.created_at_ms,
                        })
                    }
                })
                .collect();
            Ok(json!({ "session_id": session_id, "segment_count": out.len(), "segments": out }))
        }

        // =====================================================================
        // E. AI Search (GEO), Crawlers & LLM Observability
        // =====================================================================
        "query_ai_referrals" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let total = events
                .query_metrics(&MetricsQuery {
                    project_id: project.id,
                    range: range.clone(),
                    filters: vec![],
                    compare_previous: false,
                })
                .await?;
            let ai_filter = vec![FilterRule {
                field: FieldRef::Column(StandardColumn::AiEngine),
                op: FilterOp::IsSet,
                value: None,
            }];
            let ai_metrics = events
                .query_metrics(&MetricsQuery {
                    project_id: project.id,
                    range: range.clone(),
                    filters: ai_filter.clone(),
                    compare_previous: true,
                })
                .await?;
            let by_engine = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range: range.clone(),
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::AiEngine),
                    agg: MetricAgg::UniqueUsers,
                    agg_field: None,
                    filters: ai_filter.clone(),
                    limit: 15,
                })
                .await?;
            let top_landing_paths = events
                .query_breakdown(&BreakdownQuery {
                    project_id: project.id,
                    range,
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::Path),
                    agg: MetricAgg::UniqueUsers,
                    agg_field: None,
                    filters: ai_filter,
                    limit: 15,
                })
                .await?;
            let ai_share_pct = if total.unique_visitors > 0 {
                (ai_metrics.unique_visitors as f64 / total.unique_visitors as f64) * 100.0
            } else {
                0.0
            };
            Ok(json!({
                "total_visitors": total.unique_visitors,
                "ai_visitors": ai_metrics.unique_visitors,
                "ai_sessions": ai_metrics.total_sessions,
                "ai_revenue": ai_metrics.total_revenue,
                "ai_share_pct": (ai_share_pct * 10.0).round() / 10.0,
                "by_engine": by_engine.rows,
                "top_landing_paths": top_landing_paths.rows,
            }))
        }
        "query_crawler_summary" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let res = events.query_crawler_summary(project.id, &range).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_geo_pages" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200) as u32;
            let res = events
                .query_geo_pages(&trackdock_core::GeoPagesQuery {
                    project_id: project.id,
                    range,
                    limit,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_geo_trends" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let bucket = parse_time_bucket(args.get("bucket").and_then(Value::as_str), TimeBucket::Day);
            let res = events
                .query_geo_trends(&trackdock_core::GeoTrendsQuery {
                    project_id: project.id,
                    range,
                    bucket,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_geo_path_detail" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| TrackdockError::InvalidInput("missing required field: path".into()))?;
            let res = events
                .query_geo_path_detail(&trackdock_core::GeoPathDetailQuery {
                    project_id: project.id,
                    range,
                    path: path.to_string(),
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_search_engines" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(25)
                .clamp(1, 100) as u32;
            let res = events
                .query_search_engines(&trackdock_core::SearchEnginesQuery {
                    project_id: project.id,
                    range,
                    limit,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_gsc_overview" | "query_gsc_queries" | "query_gsc_pages" => {
            let runtime = ctx.gsc.as_ref().ok_or_else(|| {
                TrackdockError::InvalidInput(
                    "Google Search Console MCP queries require HTTP MCP server runtime".into(),
                )
            })?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 28 * 24)?;
            let report = crate::gsc::load_gsc_report_with_runtime(
                meta,
                events,
                runtime,
                project.id,
                &range,
                false,
            )
            .await?;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200) as usize;
            match name {
                "query_gsc_overview" => Ok(json!({
                    "site_url": report.site_url,
                    "start_date": report.start_date,
                    "end_date": report.end_date,
                    "overview": report.overview,
                    "branded_split": report.branded_split,
                    "daily": report.daily,
                    "devices": report.devices,
                    "countries": report.countries,
                })),
                "query_gsc_queries" => Ok(json!({
                    "site_url": report.site_url,
                    "start_date": report.start_date,
                    "end_date": report.end_date,
                    "branded_split": report.branded_split,
                    "queries": report.queries.into_iter().take(limit).collect::<Vec<_>>(),
                    "opportunities": report.opportunities,
                })),
                _ => Ok(json!({
                    "site_url": report.site_url,
                    "start_date": report.start_date,
                    "end_date": report.end_date,
                    "pages": report.pages.into_iter().take(limit).collect::<Vec<_>>(),
                })),
            }
        }
        "query_ai_observability" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 168)?;
            let res = events.query_ai_observability(project.id, &range).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }

        // =====================================================================
        // F. Dashboards & Saved Reports (Read + Execute)
        // =====================================================================
        "list_dashboards" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboards = meta.list_dashboards(project.id).await?;
            let mut out = Vec::with_capacity(dashboards.len());
            for d in dashboards {
                let charts = meta.list_charts(d.id).await?;
                let groups: BTreeSet<String> = charts
                    .iter()
                    .filter_map(|c| c.query_spec.get("group").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect();
                out.push(json!({
                    "id": d.id,
                    "name": d.name,
                    "description": d.description,
                    "is_default": d.is_default,
                    "chart_count": charts.len(),
                    "groups": groups.into_iter().collect::<Vec<_>>(),
                    "created_at_ms": d.created_at_ms,
                    "updated_at_ms": d.updated_at_ms,
                }));
            }
            Ok(json!({ "project_id": project.id, "dashboards": out }))
        }
        "get_dashboard" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboard_id = require_uuid(&args, "dashboard_id")?;
            let dashboards = meta.list_dashboards(project.id).await?;
            let dashboard = dashboards
                .into_iter()
                .find(|d| d.id == dashboard_id)
                .ok_or_else(|| TrackdockError::NotFound("dashboard not found in project".into()))?;
            let charts = meta.list_charts(dashboard.id).await?;
            Ok(json!({
                "dashboard": dashboard,
                "charts": charts,
            }))
        }
        "list_reports" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboards = meta.list_dashboards(project.id).await?;
            let filter_dash_id = args
                .get("dashboard_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| {
                    Uuid::parse_str(s.trim())
                        .map_err(|_| TrackdockError::InvalidInput(format!("invalid dashboard_id: {s}")))
                })
                .transpose()?;
            let mut reports = Vec::new();
            for d in dashboards {
                if let Some(target_id) = filter_dash_id {
                    if d.id != target_id {
                        continue;
                    }
                }
                let charts = meta.list_charts(d.id).await?;
                for c in charts {
                    reports.push(json!({
                        "id": c.id,
                        "dashboard_id": d.id,
                        "dashboard_name": d.name,
                        "name": c.name,
                        "chart_type": c.chart_type,
                        "group": c.query_spec.get("group").and_then(Value::as_str),
                        "query_spec": c.query_spec,
                    }));
                }
            }
            Ok(json!({ "count": reports.len(), "reports": reports }))
        }
        "get_report_data" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let chart_id = require_uuid(&args, "chart_id")?;
            let chart = find_project_chart(meta, project.id, chart_id).await?;
            let hours_override = args.get("hours").and_then(Value::as_i64);
            execute_saved_report(events, &chart, hours_override, project.timezone).await
        }

        // =====================================================================
        // G. Alerts & Public Shares (Read)
        // =====================================================================
        "list_alerts" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let delivery_limit = args
                .get("delivery_limit")
                .and_then(Value::as_u64)
                .unwrap_or(20)
                .clamp(1, 100) as u32;
            let alerts = meta.list_alerts(project.id).await?;
            let deliveries = meta.list_alert_deliveries(project.id, delivery_limit).await?;
            Ok(json!({
                "alert_count": alerts.len(),
                "alerts": alerts,
                "recent_deliveries": deliveries,
            }))
        }
        "list_share_links" => {
            let project = resolve_target_project(meta, ctx, &args).await?;
            let shares = meta.list_share_links(project.id).await?;
            Ok(json!({
                "count": shares.len(),
                "shares": shares,
            }))
        }

        // =====================================================================
        // H. Write / Management Tools (Root Client / Write+ Org Member / Stdio)
        // =====================================================================
        "create_dashboard" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let title = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 100)
                .ok_or_else(|| {
                    TrackdockError::InvalidInput("dashboard name must be 1..100 characters".into())
                })?;
            let desc = args
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let rec = meta.create_dashboard(project.id, title, desc).await?;
            Ok(json!({ "dashboard": rec }))
        }
        "update_dashboard" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboard_id = require_uuid(&args, "dashboard_id")?;
            let title = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 100)
                .ok_or_else(|| {
                    TrackdockError::InvalidInput("dashboard name must be 1..100 characters".into())
                })?;
            let desc = args
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let updated = meta
                .update_dashboard(project.id, dashboard_id, title, desc)
                .await?
                .ok_or_else(|| TrackdockError::NotFound("dashboard not found".into()))?;
            Ok(json!({ "dashboard": updated }))
        }
        "delete_dashboard" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboard_id = require_uuid(&args, "dashboard_id")?;
            let deleted = meta.delete_dashboard(project.id, dashboard_id).await?;
            if !deleted {
                return Err(TrackdockError::NotFound("dashboard not found".into()));
            }
            Ok(json!({ "deleted": true, "dashboard_id": dashboard_id }))
        }
        "create_report" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboards = meta.list_dashboards(project.id).await?;
            let dashboard_id = if let Some(did) = args.get("dashboard_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let parsed = Uuid::parse_str(did.trim())
                    .map_err(|_| TrackdockError::InvalidInput(format!("invalid dashboard_id: {did}")))?;
                if !dashboards.iter().any(|d| d.id == parsed) {
                    return Err(TrackdockError::NotFound("dashboard not found in project".into()));
                }
                parsed
            } else {
                dashboards
                    .iter()
                    .find(|d| d.is_default)
                    .or_else(|| dashboards.first())
                    .map(|d| d.id)
                    .ok_or_else(|| TrackdockError::NotFound("project has no dashboard; call create_dashboard first".into()))?
            };
            let title = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 120)
                .ok_or_else(|| TrackdockError::InvalidInput("report name must be 1..120 characters".into()))?;
            let chart_type = args
                .get("chart_type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| matches!(*s, "line" | "area" | "bar" | "donut" | "funnel" | "retention" | "metric" | "table"))
                .ok_or_else(|| {
                    TrackdockError::InvalidInput(
                        "chart_type must be one of line, area, bar, donut, funnel, retention, metric, table".into(),
                    )
                })?;
            let query_spec = build_chart_query_spec(title, chart_type, &args);
            let rec = meta
                .create_chart(dashboard_id, project.id, title, chart_type, &query_spec)
                .await?;
            Ok(json!({ "report": rec }))
        }
        "update_report" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let chart_id = require_uuid(&args, "chart_id")?;
            let existing = find_project_chart(meta, project.id, chart_id).await?;
            let new_name = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&existing.name)
                .to_string();
            let new_type = args
                .get("chart_type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&existing.chart_type)
                .to_string();
            let mut spec = args
                .get("query_spec")
                .cloned()
                .unwrap_or_else(|| existing.query_spec.clone());
            if let Some(obj) = spec.as_object_mut() {
                obj.insert("title".into(), Value::String(new_name.clone()));
                obj.insert("chartType".into(), Value::String(new_type.clone()));
                if let Some(g) = args.get("group").and_then(Value::as_str) {
                    let trimmed = g.trim();
                    if trimmed.is_empty() {
                        obj.remove("group");
                    } else {
                        obj.insert("group".into(), Value::String(trimmed.to_string()));
                    }
                }
            }
            let updated = meta
                .update_chart(project.id, chart_id, &new_name, &new_type, &spec)
                .await?
                .ok_or_else(|| TrackdockError::NotFound("chart not found".into()))?;
            Ok(json!({ "report": updated }))
        }
        "delete_report" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let chart_id = require_uuid(&args, "chart_id")?;
            let deleted = meta.delete_chart(project.id, chart_id).await?;
            if !deleted {
                return Err(TrackdockError::NotFound("chart not found".into()));
            }
            Ok(json!({ "deleted": true, "chart_id": chart_id }))
        }
        "create_alert" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let rule_name = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 120)
                .ok_or_else(|| TrackdockError::InvalidInput("alert name is required".into()))?;
            let kind = args
                .get("kind")
                .and_then(Value::as_str)
                .filter(|k| {
                    matches!(
                        *k,
                        "event_realtime"
                            | "metric_threshold"
                            | "funnel_drop"
                            | "digest"
                            | "geo_crawler_error_spike"
                            | "geo_referral_drop"
                    )
                })
                .ok_or_else(|| {
                    TrackdockError::InvalidInput(
                        "kind must be one of event_realtime, metric_threshold, funnel_drop, digest, geo_crawler_error_spike, geo_referral_drop".into(),
                    )
                })?;
            let condition_spec = args
                .get("condition_spec")
                .cloned()
                .ok_or_else(|| TrackdockError::InvalidInput("condition_spec is required".into()))?;
            let channels_spec = args.get("channels_spec").cloned().unwrap_or_else(|| json!([]));
            // Security invariant: validate every outbound webhook URL against SSRF rules before saving.
            if let Some(arr) = channels_spec.as_array() {
                for ch in arr {
                    if let Some(url) = ch.get("url").and_then(Value::as_str) {
                        validate_outbound_webhook_url(url)
                            .await
                            .map_err(TrackdockError::InvalidInput)?;
                    }
                }
            }
            let cooldown_seconds = args
                .get("cooldown_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(120)
                .clamp(10, 86_400 * 7) as u32;
            let rec = meta
                .create_alert(
                    project.id,
                    rule_name,
                    kind,
                    &condition_spec,
                    &channels_spec,
                    cooldown_seconds,
                )
                .await?;
            Ok(json!({ "alert": rec }))
        }
        "run_geo_site_audit" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let range = range_from_args(&args, 720)?;
            let origin = args.get("origin").and_then(Value::as_str);
            let res = crate::geo_audit::run_site_geo_audit(meta, events, project.id, &range, origin)
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "update_alert" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let alert_id = require_uuid(&args, "alert_id")?;
            let enabled = args.get("enabled").and_then(Value::as_bool);
            let alert_name = args.get("name").and_then(Value::as_str);
            let condition_spec = args.get("condition_spec");
            let channels_spec = args.get("channels_spec");
            if let Some(arr) = channels_spec.and_then(Value::as_array) {
                for ch in arr {
                    if let Some(url) = ch.get("url").and_then(Value::as_str) {
                        validate_outbound_webhook_url(url)
                            .await
                            .map_err(TrackdockError::InvalidInput)?;
                    }
                }
            }
            let cooldown_seconds = args
                .get("cooldown_seconds")
                .and_then(Value::as_u64)
                .map(|c| c.clamp(10, 86_400 * 7) as u32);
            let updated = meta
                .update_alert(
                    project.id,
                    alert_id,
                    enabled,
                    alert_name,
                    condition_spec,
                    channels_spec,
                    cooldown_seconds,
                )
                .await?
                .ok_or_else(|| TrackdockError::NotFound("alert not found".into()))?;
            Ok(json!({ "alert": updated }))
        }
        "delete_alert" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let alert_id = require_uuid(&args, "alert_id")?;
            let deleted = meta.delete_alert(project.id, alert_id).await?;
            if !deleted {
                return Err(TrackdockError::NotFound("alert not found".into()));
            }
            Ok(json!({ "deleted": true, "alert_id": alert_id }))
        }
        "create_share_link" => {
            require_write(ctx, name)?;
            let project = resolve_target_project(meta, ctx, &args).await?;
            let dashboard_id = args
                .get("dashboard_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| {
                    Uuid::parse_str(s.trim())
                        .map_err(|_| TrackdockError::InvalidInput(format!("invalid dashboard_id: {s}")))
                })
                .transpose()?;
            let password_hash = args
                .get("password")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(hash_password);
            let expires_at_ms = args
                .get("expires_in_hours")
                .and_then(Value::as_i64)
                .map(|h| Utc::now().timestamp_millis() + h.clamp(1, 24 * 365) * 3_600_000);
            let rec = meta
                .create_share_link(
                    project.id,
                    dashboard_id,
                    password_hash.as_deref(),
                    expires_at_ms,
                )
                .await?;
            let base = ctx
                .base_url
                .clone()
                .unwrap_or_else(|| "http://127.0.0.1:3000".into());
            Ok(json!({
                "share": rec,
                "url": format!("{base}/share/{}", rec.token),
            }))
        }

        other => Err(TrackdockError::NotFound(format!("unknown MCP tool: {other}"))),
    }
}

async fn find_project_chart(
    meta: &Arc<dyn MetadataStore>,
    project_id: Uuid,
    chart_id: Uuid,
) -> Result<ChartReportRecord, TrackdockError> {
    let dashboards = meta.list_dashboards(project_id).await?;
    for d in dashboards {
        let charts = meta.list_charts(d.id).await?;
        if let Some(c) = charts.into_iter().find(|c| c.id == chart_id) {
            return Ok(c);
        }
    }
    Err(TrackdockError::NotFound(
        "chart not found in project".into(),
    ))
}

fn build_chart_query_spec(title: &str, chart_type: &str, args: &Value) -> Value {
    let mut spec = args
        .get("query_spec")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    spec.insert("title".into(), Value::String(title.to_string()));
    spec.insert("chartType".into(), Value::String(chart_type.to_string()));

    let range = args
        .get("range")
        .and_then(Value::as_str)
        .or_else(|| spec.get("range").and_then(Value::as_str))
        .unwrap_or("7d")
        .to_string();
    spec.insert("range".into(), Value::String(range.clone()));

    let bucket = args
        .get("bucket")
        .and_then(Value::as_str)
        .or_else(|| spec.get("bucket").and_then(Value::as_str))
        .unwrap_or(if range == "24h" { "hour" } else { "day" })
        .to_string();
    spec.insert("bucket".into(), Value::String(bucket));

    if let Some(span) = args.get("span").and_then(Value::as_u64) {
        spec.insert("span".into(), json!(if span == 2 { 2 } else { 1 }));
    } else if !spec.contains_key("span") {
        let default_span = if matches!(chart_type, "line" | "area" | "funnel" | "retention") {
            2
        } else {
            1
        };
        spec.insert("span".into(), json!(default_span));
    }

    if let Some(group) = args.get("group").and_then(Value::as_str).map(str::trim) {
        if !group.is_empty() {
            spec.insert("group".into(), Value::String(group.to_string()));
        }
    }

    if !spec.contains_key("series") {
        let agg = args
            .get("agg")
            .and_then(Value::as_str)
            .unwrap_or(if matches!(chart_type, "bar" | "donut" | "table") {
                "count"
            } else {
                "unique_users"
            });
        let events_arr: Vec<String> = args
            .get("events")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToOwned::to_owned).collect())
            .filter(|v: &Vec<String>| !v.is_empty())
            .unwrap_or_else(|| vec!["screen_view".into()]);
        let series_val: Vec<Value> = events_arr
            .into_iter()
            .enumerate()
            .map(|(i, ev)| json!({ "id": format!("s{}", i + 1), "event": ev, "agg": agg }))
            .collect();
        spec.insert("series".into(), Value::Array(series_val));
    }

    if let Some(bd) = args.get("breakdown").and_then(Value::as_str) {
        spec.insert("breakdown".into(), Value::String(bd.to_string()));
    } else if !spec.contains_key("breakdown") {
        let default_bd = if matches!(chart_type, "bar" | "donut" | "table") {
            "channel"
        } else {
            "none"
        };
        spec.insert("breakdown".into(), Value::String(default_bd.into()));
    }

    if let Some(fsteps) = args.get("funnel_steps").and_then(Value::as_array) {
        spec.insert("funnelSteps".into(), Value::Array(fsteps.clone()));
    }
    if !spec.contains_key("filters") {
        spec.insert("filters".into(), json!([]));
    }
    Value::Object(spec)
}

async fn execute_saved_report(
    events: &Arc<dyn EventStore>,
    chart: &ChartReportRecord,
    hours_override: Option<i64>,
    timezone: String,
) -> Result<Value, TrackdockError> {
    let q = &chart.query_spec;
    let chart_type = q
        .get("chartType")
        .and_then(Value::as_str)
        .unwrap_or(&chart.chart_type);
    let range_key = q.get("range").and_then(Value::as_str).unwrap_or("7d");
    let hours = hours_override
        .unwrap_or_else(|| range_key_to_hours(range_key))
        .clamp(1, 24 * 365);
    let now = Utc::now().timestamp_millis();
    let range = DateRange {
        start_ms: now - hours * 3_600_000,
        end_ms: now,
        timezone,
    };

    // Parse studio filters (`{field, op, value}`) into core FilterRule
    let mut filters: Vec<FilterRule> = Vec::new();
    if let Some(arr) = q.get("filters").and_then(Value::as_array) {
        for item in arr {
            if let (Some(field_str), Some(op_str)) = (
                item.get("field").and_then(Value::as_str),
                item.get("op").and_then(Value::as_str),
            ) {
                let field = parse_field_ref(field_str)?;
                let op: FilterOp = serde_json::from_value(Value::String(op_str.into()))
                    .unwrap_or(FilterOp::Eq);
                let val = item.get("value").cloned().filter(|v| !v.is_null());
                filters.push(FilterRule { field, op, value: val });
            }
        }
    }

    let series_arr = q.get("series").and_then(Value::as_array).cloned().unwrap_or_default();
    let primary_event = series_arr
        .first()
        .and_then(|s| s.get("event").and_then(Value::as_str))
        .unwrap_or("$all");
    let primary_agg = parse_metric_agg(
        series_arr.first().and_then(|s| s.get("agg").and_then(Value::as_str)),
        MetricAgg::Count,
    );
    let primary_num_field = series_arr
        .first()
        .and_then(|s| s.get("numericField").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(parse_field_ref)
        .transpose()?;

    let data = match chart_type {
        "funnel" => {
            let steps: Vec<FunnelStep> = q
                .get("funnelSteps")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(|ev| FunnelStep {
                            label: ev.to_string(),
                            event_name: if ev == "$all" { "screen_view".into() } else { ev.to_string() },
                            filters: filters.clone(),
                        })
                        .collect()
                })
                .unwrap_or_else(|| {
                    vec![
                        FunnelStep { label: "screen_view".into(), event_name: "screen_view".into(), filters: filters.clone() },
                        FunnelStep { label: "signup_completed".into(), event_name: "signup_completed".into(), filters: filters.clone() },
                    ]
                });
            let win_key = q.get("funnelWindow").and_then(Value::as_str).unwrap_or("7d");
            let order = match q.get("funnelOrder").and_then(Value::as_str) {
                Some("strict") => FunnelOrder::Strict,
                _ => FunnelOrder::Loose,
            };
            let res = events
                .query_funnel(&FunnelQuery {
                    project_id: chart.project_id,
                    range,
                    steps,
                    window_seconds: window_key_to_seconds(win_key),
                    order,
                    breakdown: None,
                })
                .await?;
            serde_json::to_value(res).unwrap_or(Value::Null)
        }
        "retention" => {
            let start_ev = if primary_event == "$all" { "screen_view" } else { primary_event };
            let ret_ev = q
                .get("retentionReturnEvent")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && *s != "$all");
            let period = parse_time_bucket(
                q.get("retentionPeriod").and_then(Value::as_str),
                TimeBucket::Day,
            );
            let periods = q
                .get("retentionPeriods")
                .and_then(Value::as_u64)
                .unwrap_or(7)
                .clamp(1, 30) as u32;
            let res = events
                .query_retention(&RetentionQuery {
                    project_id: chart.project_id,
                    range,
                    start_event: FunnelStep {
                        label: start_ev.into(),
                        event_name: start_ev.into(),
                        filters: filters.clone(),
                    },
                    return_event: ret_ev.map(|ev| FunnelStep {
                        label: ev.into(),
                        event_name: ev.into(),
                        filters: filters.clone(),
                    }),
                    period,
                    periods,
                })
                .await?;
            serde_json::to_value(res).unwrap_or(Value::Null)
        }
        "metric" => {
            let mut m_filters = filters;
            if primary_event != "$all" {
                m_filters.push(FilterRule {
                    field: FieldRef::Column(StandardColumn::Name),
                    op: FilterOp::Eq,
                    value: Some(Value::String(primary_event.into())),
                });
            }
            let res = events
                .query_metrics(&MetricsQuery {
                    project_id: chart.project_id,
                    range,
                    filters: m_filters,
                    compare_previous: true,
                })
                .await?;
            serde_json::to_value(res).unwrap_or(Value::Null)
        }
        "bar" | "donut" | "pie" | "table" => {
            let dim_str = q
                .get("breakdown")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && *s != "none")
                .unwrap_or("name");
            let dimension = parse_field_ref(dim_str)?;
            let res = events
                .query_breakdown(&BreakdownQuery {
                    project_id: chart.project_id,
                    range,
                    event_name: if primary_event == "$all" {
                        None
                    } else {
                        Some(primary_event.into())
                    },
                    dimension,
                    agg: primary_agg,
                    agg_field: primary_num_field,
                    filters,
                    limit: 15,
                })
                .await?;
            serde_json::to_value(res).unwrap_or(Value::Null)
        }
        _ => {
            // line / area / linear trend
            let bucket = parse_time_bucket(
                q.get("bucket").and_then(Value::as_str),
                if hours <= 48 { TimeBucket::Hour } else { TimeBucket::Day },
            );
            let series: Vec<SeriesSpec> = if series_arr.is_empty() {
                vec![SeriesSpec {
                    id: "s1".into(),
                    event_name: Some("screen_view".into()),
                    agg: MetricAgg::UniqueUsers,
                    agg_field: None,
                    filters: filters.clone(),
                }]
            } else {
                let mut out = Vec::with_capacity(series_arr.len());
                for (i, item) in series_arr.iter().enumerate() {
                    let ev = item.get("event").and_then(Value::as_str).unwrap_or("$all");
                    let agg = parse_metric_agg(
                        item.get("agg").and_then(Value::as_str),
                        MetricAgg::UniqueUsers,
                    );
                    let nf = item
                        .get("numericField")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(parse_field_ref)
                        .transpose()?;
                    out.push(SeriesSpec {
                        id: item
                            .get("id")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| format!("s{}", i + 1)),
                        event_name: if ev == "$all" { None } else { Some(ev.into()) },
                        agg,
                        agg_field: nf,
                        filters: filters.clone(),
                    });
                }
                out
            };
            let breakdown = q
                .get("breakdown")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && *s != "none")
                .map(parse_field_ref)
                .transpose()?;
            let res = events
                .query_trends(&TrendQuery {
                    project_id: chart.project_id,
                    range,
                    bucket,
                    series,
                    breakdown,
                    breakdown_limit: 8,
                })
                .await?;
            serde_json::to_value(res).unwrap_or(Value::Null)
        }
    };

    Ok(json!({
        "chart_id": chart.id,
        "dashboard_id": chart.dashboard_id,
        "name": chart.name,
        "chart_type": chart_type,
        "group": chart.query_spec.get("group").and_then(Value::as_str),
        "hours": hours,
        "data": data,
    }))
}
