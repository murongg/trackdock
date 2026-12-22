use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use trackdock_core::{
    BreakdownQuery, DateRange, FieldRef, FilterOp, FilterRule, MetricAgg, MetricsQuery,
    ProjectWidgetRecord, StandardColumn, TrackdockError, TrackdockResult, WidgetOptions,
    WidgetType,
};

use crate::auth::{resolve_read_project, resolve_write_project};
use crate::{ApiError, AppState};

const DEFAULT_ACCENT_HEX: &str = "#10b981";
const THIRTY_DAYS_MS: i64 = 30 * 86_400_000;
const THIRTY_MINUTES_MS: i64 = 30 * 60_000;
const FIVE_MINUTES_MS: i64 = 5 * 60_000;
const TEN_SECONDS_MS: i64 = 10_000;
const FIVE_SECONDS_MS: i64 = 5_000;

pub async fn list_widgets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let widgets = state.meta.list_project_widgets(project_id).await?;
    Ok(Json(json!({ "widgets": widgets })))
}

#[derive(Debug, Deserialize)]
pub struct UpsertWidgetRequest {
    pub enabled: bool,
    #[serde(default)]
    pub options: Option<WidgetOptions>,
}

pub async fn upsert_widget(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(raw_type): Path<String>,
    Json(req): Json<UpsertWidgetRequest>,
) -> Result<Json<ProjectWidgetRecord>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let widget_type = WidgetType::from_str_opt(&raw_type).ok_or_else(|| {
        TrackdockError::InvalidInput(format!("unsupported widget type: {raw_type}"))
    })?;

    // Preserve existing options when a caller only toggles enabled without sending options.
    let options = match req.options {
        Some(opts) => opts,
        None => state
            .meta
            .list_project_widgets(project_id)
            .await?
            .into_iter()
            .find(|w| w.widget_type == widget_type)
            .map(|w| w.options)
            .unwrap_or_default(),
    };

    let updated = state
        .meta
        .upsert_project_widget(project_id, widget_type, req.enabled, options)
        .await?;
    Ok(Json(updated))
}

async fn resolve_enabled_widget(
    state: &AppState,
    token: &str,
    expected_type: WidgetType,
) -> Result<(ProjectWidgetRecord, String, String, String), ApiError> {
    let widget = state
        .meta
        .resolve_project_widget(token)
        .await?
        .filter(|w| w.enabled && w.widget_type == expected_type)
        .ok_or_else(|| TrackdockError::NotFound("widget not found".into()))?;
    let project = state.meta.get_project(widget.project_id).await?;
    let project_name = project
        .as_ref()
        .map(|p| p.name.clone())
        .unwrap_or_else(|| "Trackdock".to_string());
    let project_domain = project
        .as_ref()
        .map(|p| p.domain.clone())
        .unwrap_or_default();
    let timezone = project
        .as_ref()
        .map(|p| p.timezone.clone())
        .unwrap_or_else(trackdock_core::default_utc);
    Ok((widget, project_name, project_domain, timezone))
}

fn json_with_cache(body: Value, max_age_secs: u32) -> Response {
    let mut resp = Json(body).into_response();
    if let Ok(val) = HeaderValue::from_str(&format!("public, max-age={max_age_secs}")) {
        resp.headers_mut().insert(header::CACHE_CONTROL, val);
    }
    resp
}

async fn fetch_visitors_30d(
    state: &AppState,
    project_id: uuid::Uuid,
    timezone: String,
) -> Result<u64, ApiError> {
    let now_ms = Utc::now().timestamp_millis();
    // Snap end_ms upward to 5-minute boundaries so burst badge embeds share one cache entry.
    let end_ms = ((now_ms + FIVE_MINUTES_MS - 1) / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
    let range = DateRange {
        start_ms: end_ms - THIRTY_DAYS_MS,
        end_ms,
        timezone,
    };
    let q = MetricsQuery {
        project_id,
        range: range.clone(),
        filters: vec![FilterRule {
            field: FieldRef::Prop(trackdock_ingest::BOT_PROP_KEY.to_string()),
            op: FilterOp::IsNotSet,
            value: None,
        }],
        compare_previous: false,
    };
    let metrics = crate::cache::cached_query(
        &state.cache,
        "widget_badge_30d",
        project_id,
        &q,
        &range,
        || state.events.query_metrics(&q),
    )
    .await?;
    Ok(metrics.unique_visitors)
}

pub async fn public_widget_counter(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Response, ApiError> {
    let (widget, project_name, project_domain, timezone) =
        resolve_enabled_widget(&state, &token, WidgetType::Counter).await?;
    let now_ms = Utc::now().timestamp_millis();
    let aligned = ((now_ms + FIVE_SECONDS_MS - 1) / FIVE_SECONDS_MS) * FIVE_SECONDS_MS;
    let cache_range = DateRange {
        start_ms: aligned - FIVE_SECONDS_MS,
        end_ms: aligned,
        timezone,
    };
    let live = crate::cache::cached_query(
        &state.cache,
        "widget_counter_live",
        widget.project_id,
        &aligned,
        &cache_range,
        || state.events.query_live_stats(widget.project_id, now_ms),
    )
    .await?;

    Ok(json_with_cache(
        json!({
            "online_visitors": live.online_visitors,
            "active_sessions": live.active_sessions,
            "project_name": project_name,
            "project_domain": project_domain,
            "show_branding": widget.options.show_branding,
        }),
        5,
    ))
}

pub async fn public_widget_badge(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Response, ApiError> {
    let (widget, project_name, project_domain, timezone) =
        resolve_enabled_widget(&state, &token, WidgetType::Badge).await?;
    let visitors_30d = fetch_visitors_30d(&state, widget.project_id, timezone).await?;

    Ok(json_with_cache(
        json!({
            "visitors_30d": visitors_30d,
            "project_name": project_name,
            "project_domain": project_domain,
            "show_branding": widget.options.show_branding,
        }),
        300,
    ))
}

async fn query_widget_breakdown(
    state: &AppState,
    project_id: uuid::Uuid,
    range: &DateRange,
    column: StandardColumn,
) -> TrackdockResult<Vec<Value>> {
    let q = BreakdownQuery {
        project_id,
        range: range.clone(),
        dimension: FieldRef::Column(column),
        event_name: None,
        agg: MetricAgg::UniqueUsers,
        agg_field: None,
        filters: vec![
            FilterRule {
                field: FieldRef::Column(column),
                op: FilterOp::IsSet,
                value: None,
            },
            FilterRule {
                field: FieldRef::Prop(trackdock_ingest::BOT_PROP_KEY.to_string()),
                op: FilterOp::IsNotSet,
                value: None,
            },
        ],
        limit: 10,
    };
    let res = crate::cache::cached_query(
        &state.cache,
        "widget_realtime_breakdown",
        project_id,
        &q,
        range,
        || state.events.query_breakdown(&q),
    )
    .await?;
    Ok(res
        .rows
        .into_iter()
        .filter(|r| !r.key.trim().is_empty() && r.key != "(none)" && r.key != "(direct)")
        .map(|r| json!({ "key": r.key, "value": r.value }))
        .collect())
}

pub async fn public_widget_realtime(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Response, ApiError> {
    let (widget, project_name, project_domain, timezone) =
        resolve_enabled_widget(&state, &token, WidgetType::Realtime).await?;
    let now_ms = Utc::now().timestamp_millis();
    let aligned = ((now_ms + TEN_SECONDS_MS - 1) / TEN_SECONDS_MS) * TEN_SECONDS_MS;
    let range = DateRange {
        start_ms: aligned - THIRTY_MINUTES_MS,
        end_ms: aligned,
        timezone,
    };

    let live_fut = crate::cache::cached_query(
        &state.cache,
        "widget_realtime_live",
        widget.project_id,
        &aligned,
        &range,
        || state.events.query_live_stats(widget.project_id, now_ms),
    );
    let countries_fut = async {
        if widget.options.show_countries {
            query_widget_breakdown(&state, widget.project_id, &range, StandardColumn::Country).await
        } else {
            Ok(vec![])
        }
    };
    let referrers_fut = async {
        if widget.options.show_referrers {
            query_widget_breakdown(&state, widget.project_id, &range, StandardColumn::Referrer).await
        } else {
            Ok(vec![])
        }
    };
    let paths_fut = async {
        if widget.options.show_paths {
            query_widget_breakdown(&state, widget.project_id, &range, StandardColumn::Path).await
        } else {
            Ok(vec![])
        }
    };

    let (live, countries, referrers, paths) =
        tokio::try_join!(live_fut, countries_fut, referrers_fut, paths_fut)?;

    Ok(json_with_cache(
        json!({
            "online_visitors": live.online_visitors,
            "active_sessions": live.active_sessions,
            "per_minute": live.per_minute,
            "countries": countries,
            "referrers": referrers,
            "paths": paths,
            "options": widget.options,
            "project_name": project_name,
            "project_domain": project_domain,
            "show_branding": widget.options.show_branding,
        }),
        10,
    ))
}

#[derive(Debug, Deserialize, Default)]
pub struct BadgeSvgQuery {
    pub style: Option<String>,
    pub theme: Option<String>,
    pub color: Option<String>,
    pub label: Option<String>,
}

pub async fn public_widget_badge_svg(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(query): Query<BadgeSvgQuery>,
) -> Result<Response, ApiError> {
    let (widget, project_name, project_domain, timezone) =
        resolve_enabled_widget(&state, &token, WidgetType::Badge).await?;
    let visitors_30d = fetch_visitors_30d(&state, widget.project_id, timezone).await?;

    let brand_label = if widget.options.show_branding {
        "Trackdock".to_string()
    } else if !project_domain.trim().is_empty() {
        project_domain
    } else {
        project_name
    };

    let svg = render_badge_svg(
        visitors_30d,
        query.style.as_deref().unwrap_or("card"),
        query.theme.as_deref().unwrap_or("dark"),
        query.color.as_deref(),
        query.label.as_deref(),
        &brand_label,
        widget.options.show_branding,
    );

    let mut resp = (StatusCode::OK, svg).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("image/svg+xml; charset=utf-8"),
    );
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    Ok(resp)
}

pub fn format_compact_number(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.1}B", n as f64 / 1_000_000_000.0)
    } else if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}K", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

pub fn sanitize_hex_color(raw: Option<&str>, fallback: &str) -> String {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return fallback.to_string();
    };
    let stripped = val.strip_prefix('#').unwrap_or(val);
    if stripped.len() == 6 && stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        format!("#{}", stripped.to_ascii_lowercase())
    } else {
        fallback.to_string()
    }
}

/// Computes WCAG relative luminance to select crisp black or white text on custom accent badges.
pub fn contrast_text_for_hex(hex: &str) -> &'static str {
    let stripped = hex.strip_prefix('#').unwrap_or(hex);
    if stripped.len() != 6 {
        return "#ffffff";
    }
    let parse_chan = |range: std::ops::Range<usize>| -> f64 {
        let v = u8::from_str_radix(&stripped[range], 16).unwrap_or(0) as f64 / 255.0;
        if v <= 0.03928 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    let lum = 0.2126 * parse_chan(0..2) + 0.7152 * parse_chan(2..4) + 0.0722 * parse_chan(4..6);
    if lum > 0.42 {
        "#09090b"
    } else {
        "#ffffff"
    }
}

pub fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn clamp_chars(input: &str, max_chars: usize) -> String {
    input.trim().chars().take(max_chars).collect()
}

pub fn render_badge_svg(
    visitors_30d: u64,
    style: &str,
    theme: &str,
    color: Option<&str>,
    label: Option<&str>,
    brand_title: &str,
    show_branding: bool,
) -> String {
    let accent = sanitize_hex_color(color, DEFAULT_ACCENT_HEX);
    let accent_fg = contrast_text_for_hex(&accent);
    let count_str = format_compact_number(visitors_30d);
    let sub_label = label
        .map(|s| clamp_chars(s, 24))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "30d visitors".to_string());
    let title_str = clamp_chars(brand_title, 20);
    let eyebrow = if show_branding {
        "VERIFIED BY"
    } else {
        "ANALYTICS"
    };

    let esc_count = xml_escape(&count_str);
    let esc_sub = xml_escape(&sub_label);
    let esc_title = xml_escape(&title_str);
    let esc_eyebrow = xml_escape(eyebrow);
    let aria_label = xml_escape(&format!("{title_str}: {count_str} {sub_label}"));

    if style.eq_ignore_ascii_case("flat") {
        let left_text = if show_branding {
            "Trackdock · 30d".to_string()
        } else {
            format!("{title_str} · 30d")
        };
        let right_text = format!("{count_str} {sub_label}");
        let esc_left = xml_escape(&clamp_chars(&left_text, 24));
        let esc_right = xml_escape(&clamp_chars(&right_text, 26));
        let left_w = (left_text.chars().count() as u32 * 6 + 22).max(86);
        let right_w = (right_text.chars().count() as u32 * 6 + 18).max(76);
        let total_w = left_w + right_w;
        let left_x = left_w / 2;
        let right_x = left_w + right_w / 2;

        let theme_css = match theme.to_ascii_lowercase().as_str() {
            "light" => ".bg-l{fill:#ffffff}.fg-l{fill:#18181b}.bd{stroke:#e4e4e7}".to_string(),
            "auto" => ".bg-l{fill:#ffffff}.fg-l{fill:#18181b}.bd{stroke:#e4e4e7}@media(prefers-color-scheme:dark){.bg-l{fill:#18181b}.fg-l{fill:#f4f4f5}.bd{stroke:#27272a}}".to_string(),
            _ => ".bg-l{fill:#18181b}.fg-l{fill:#f4f4f5}.bd{stroke:#27272a}".to_string(),
        };

        return format!(
            concat!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="{total_w}" height="22" viewBox="0 0 {total_w} 22" role="img" aria-label="{aria_label}">"#,
                r#"<style>{theme_css}.bg-r{{fill:{accent}}}.fg-r{{fill:{accent_fg}}}text{{font-family:Inter,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;font-size:11px;font-weight:600}}</style>"#,
                r#"<clipPath id="r"><rect width="{total_w}" height="22" rx="5"/></clipPath>"#,
                r#"<g clip-path="url(#r)">"#,
                r#"<rect class="bg-l" width="{left_w}" height="22"/>"#,
                r#"<rect class="bg-r" x="{left_w}" width="{right_w}" height="22"/>"#,
                r#"</g>"#,
                r#"<rect class="bd" x="0.5" y="0.5" width="{inner_w}" height="21" rx="4.5" fill="none"/>"#,
                r#"<text class="fg-l" x="{left_x}" y="14.5" text-anchor="middle">{esc_left}</text>"#,
                r#"<text class="fg-r" x="{right_x}" y="14.5" text-anchor="middle">{esc_right}</text>"#,
                r#"</svg>"#,
            ),
            total_w = total_w,
            inner_w = total_w - 1,
            left_w = left_w,
            right_w = right_w,
            left_x = left_x,
            right_x = right_x,
            aria_label = aria_label,
            theme_css = theme_css,
            accent = accent,
            accent_fg = accent_fg,
            esc_left = esc_left,
            esc_right = esc_right,
        );
    }

    // Default: Precision Telemetry 252x52 card badge.
    let theme_css = match theme.to_ascii_lowercase().as_str() {
        "light" => format!(
            ".card{{fill:#ffffff;stroke:#e4e4e7}}.logo-bg{{fill:#ffffff;stroke:#e4e4e7}}.fg{{fill:#09090b}}.muted{{fill:#71717a}}.sep{{fill:#e4e4e7}}.ring-o{{stroke:#09090b}}.ring-i{{stroke:#71717a}}.needle{{stroke:{accent}}}.dot{{fill:{accent}}}"
        ),
        "accent" => format!(
            ".card{{fill:{accent};stroke:rgba(255,255,255,0.2)}}.logo-bg{{fill:rgba(0,0,0,0.18);stroke:rgba(255,255,255,0.28)}}.fg{{fill:{accent_fg}}}.muted{{fill:{accent_fg};opacity:0.72}}.sep{{fill:{accent_fg};opacity:0.22}}.ring-o{{stroke:{accent_fg}}}.ring-i{{stroke:{accent_fg};opacity:0.55}}.needle{{stroke:{accent_fg}}}.dot{{fill:{accent_fg}}}"
        ),
        "auto" => format!(
            ".card{{fill:#ffffff;stroke:#e4e4e7}}.logo-bg{{fill:#ffffff;stroke:#e4e4e7}}.fg{{fill:#09090b}}.muted{{fill:#71717a}}.sep{{fill:#e4e4e7}}.ring-o{{stroke:#09090b}}.ring-i{{stroke:#71717a}}.needle{{stroke:{accent}}}.dot{{fill:{accent}}}@media(prefers-color-scheme:dark){{.card{{fill:#09090b;stroke:#27272a}}.logo-bg{{fill:#111114;stroke:#27272a}}.fg{{fill:#f4f4f5}}.muted{{fill:#8b8d98}}.sep{{fill:#27272a}}.ring-o{{stroke:#f4f4f5}}.ring-i{{stroke:#71717a}}}}"
        ),
        _ => format!(
            ".card{{fill:#09090b;stroke:#27272a}}.logo-bg{{fill:#111114;stroke:#27272a}}.fg{{fill:#f4f4f5}}.muted{{fill:#8b8d98}}.sep{{fill:#27272a}}.ring-o{{stroke:#f4f4f5}}.ring-i{{stroke:#71717a}}.needle{{stroke:{accent}}}.dot{{fill:{accent}}}"
        ),
    };

    format!(
        concat!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="252" height="52" viewBox="0 0 252 52" role="img" aria-label="{aria_label}">"#,
            r#"<style>{theme_css}.t-sans{{font-family:Inter,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif}}.t-mono{{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}}</style>"#,
            r#"<rect class="card" x="0.5" y="0.5" width="251" height="51" rx="11.5"/>"#,
            r#"<g transform="translate(12,11) scale(0.46875)">"#,
            r#"<rect class="logo-bg" x="1.5" y="1.5" width="61" height="61" rx="15" stroke-width="2.5"/>"#,
            r#"<path class="ring-o" d="M49.5 29.2A17.7 17.7 0 1 1 34.8 14.5" fill="none" stroke-width="4.2" stroke-linecap="round"/>"#,
            r#"<path class="ring-i" d="M41.8 33.4A10 10 0 1 1 30.6 22.2" fill="none" stroke-width="3.8" stroke-linecap="round"/>"#,
            r#"<path class="needle" d="M32 32L44.2 19.8" fill="none" stroke-width="4.2" stroke-linecap="round"/>"#,
            r#"<circle class="dot" cx="46.2" cy="17.8" r="4.2"/>"#,
            r#"<circle class="fg" cx="32" cy="32" r="4.4"/>"#,
            r#"</g>"#,
            r#"<text class="t-sans muted" x="52" y="21" font-size="8.5" font-weight="600" letter-spacing="0.8">{esc_eyebrow}</text>"#,
            r#"<text class="t-sans fg" x="52" y="37" font-size="13.5" font-weight="600">{esc_title}</text>"#,
            r#"<rect class="sep" x="162" y="13" width="1" height="26"/>"#,
            r#"<text class="t-mono fg" x="239" y="25" font-size="14" font-weight="700" text-anchor="end">{esc_count}</text>"#,
            r#"<text class="t-sans muted" x="239" y="38" font-size="9.5" font-weight="500" text-anchor="end">{esc_sub}</text>"#,
            r#"</svg>"#,
        ),
        aria_label = aria_label,
        theme_css = theme_css,
        esc_eyebrow = esc_eyebrow,
        esc_title = esc_title,
        esc_count = esc_count,
        esc_sub = esc_sub,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_compact_numbers_and_sanitizes_hex_colors() {
        assert_eq!(format_compact_number(0), "0");
        assert_eq!(format_compact_number(999), "999");
        assert_eq!(format_compact_number(1_250), "1.2K");
        assert_eq!(format_compact_number(24_100), "24.1K");
        assert_eq!(format_compact_number(2_500_000), "2.5M");

        assert_eq!(sanitize_hex_color(Some("#3B82F6"), DEFAULT_ACCENT_HEX), "#3b82f6");
        assert_eq!(sanitize_hex_color(Some("10b981"), DEFAULT_ACCENT_HEX), "#10b981");
        assert_eq!(sanitize_hex_color(Some("red;}</style>"), DEFAULT_ACCENT_HEX), DEFAULT_ACCENT_HEX);
        assert_eq!(sanitize_hex_color(None, DEFAULT_ACCENT_HEX), DEFAULT_ACCENT_HEX);

        assert_eq!(contrast_text_for_hex("#09090b"), "#ffffff");
        assert_eq!(contrast_text_for_hex("#facc15"), "#09090b");
    }

    #[test]
    fn renders_escaped_svg_badges_for_card_flat_and_auto_theme() {
        let auto_card = render_badge_svg(
            24_100,
            "card",
            "auto",
            Some("#3b82f6"),
            Some("30d <script>"),
            "Trackdock",
            true,
        );
        assert!(auto_card.contains("@media(prefers-color-scheme:dark)"));
        assert!(auto_card.contains("24.1K"));
        assert!(auto_card.contains("30d &lt;script&gt;"));
        assert!(!auto_card.contains("<script>"));

        let flat = render_badge_svg(420, "flat", "light", Some("#10b981"), None, "Trackdock", true);
        assert!(flat.contains("height=\"22\""));
        assert!(flat.contains("420 30d visitors"));
    }
}
