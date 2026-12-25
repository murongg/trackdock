use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Value};
use trackdock_core::{
    AlertRuleRecord, DateRange, EnrichedEvent, EventStore, FieldRef, FilterOp, FilterRule,
    FunnelOrder, FunnelQuery, FunnelStep, MetadataStore, MetricsQuery, StandardColumn,
};
use uuid::Uuid;

/// Hot-reloadable in-memory evaluator for `event_realtime` alert rules.
/// Keeps a lock-free-friendly snapshot of enabled rules and per-rule cooldown timestamps
/// so workers never hit the metadata database on every incoming event.
#[derive(Clone, Default)]
pub struct AlertEngine {
    rules_by_project: Arc<RwLock<HashMap<Uuid, Vec<AlertRuleRecord>>>>,
    last_fired_ms: Arc<RwLock<HashMap<Uuid, i64>>>,
}

#[derive(Debug, Clone)]
pub struct TriggeredAlert {
    pub alert_id: Uuid,
    pub project_id: Uuid,
    pub alert_name: String,
    pub event_name: String,
    pub message: String,
    pub channels_spec: Value,
}

impl AlertEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// Replaces the in-memory rule snapshot (called at startup and after any alert CRUD mutation).
    pub fn replace_rules(&self, rules: Vec<AlertRuleRecord>) {
        let mut grouped: HashMap<Uuid, Vec<AlertRuleRecord>> = HashMap::new();
        for rule in rules {
            if rule.enabled && rule.kind == "event_realtime" {
                grouped.entry(rule.project_id).or_default().push(rule);
            }
        }
        if let Ok(mut guard) = self.rules_by_project.write() {
            *guard = grouped;
        }
    }

    /// Evaluates an incoming event against enabled `event_realtime` rules for its project
    /// using server wall-clock time for cooldowns (preventing client timestamp skew manipulation).
    pub fn evaluate_event(&self, ev: &EnrichedEvent) -> Vec<TriggeredAlert> {
        self.evaluate_event_at(ev, Utc::now().timestamp_millis())
    }

    pub fn evaluate_event_at(&self, ev: &EnrichedEvent, now_ms: i64) -> Vec<TriggeredAlert> {
        let candidates = {
            let Ok(guard) = self.rules_by_project.read() else {
                return Vec::new();
            };
            match guard.get(&ev.project_id) {
                Some(list) if !list.is_empty() => list.clone(),
                _ => return Vec::new(),
            }
        };

        let mut fired = Vec::new();
        for rule in candidates {
            if !rule_matches_event(&rule.condition_spec, ev) {
                continue;
            }
            if self.try_claim_cooldown(rule.id, rule.cooldown_seconds, now_ms) {
                let rev_suffix = ev
                    .revenue
                    .map(|r| format!(" ({} {r:.2})", ev.currency.as_deref().unwrap_or("XXX")))
                    .unwrap_or_default();
                fired.push(TriggeredAlert {
                    alert_id: rule.id,
                    project_id: ev.project_id,
                    alert_name: rule.name.clone(),
                    event_name: ev.name.clone(),
                    message: format!(
                        "Alert '{}' triggered by '{}' for profile '{}'{}",
                        rule.name, ev.name, ev.profile_id, rev_suffix
                    ),
                    channels_spec: rule.channels_spec.clone(),
                });
            }
        }
        fired
    }

    /// Atomically checks and updates the per-rule cooldown timestamp.
    pub fn try_claim_cooldown(&self, rule_id: Uuid, cooldown_seconds: u32, now_ms: i64) -> bool {
        let cooldown_ms = (cooldown_seconds as i64).saturating_mul(1000);
        let Ok(mut guard) = self.last_fired_ms.write() else {
            return false;
        };
        match guard.get(&rule_id).copied() {
            Some(prev) if cooldown_ms > 0 && now_ms.saturating_sub(prev) < cooldown_ms => false,
            _ => {
                guard.insert(rule_id, now_ms);
                true
            }
        }
    }
}

/// Evaluates a `geo_crawler_error_spike` rule against a crawler summary snapshot.
pub fn evaluate_geo_crawler_error_spike(
    rule_name: &str,
    cond: &Value,
    summary: &trackdock_core::CrawlerSummaryResult,
    window_minutes: i64,
) -> Option<String> {
    let bot_filter = cond
        .get("bot_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "*" && *s != "$all");
    let (hits, error_hits, label) = if let Some(target_bot) = bot_filter {
        let mut h = 0u64;
        let mut e = 0u64;
        for b in &summary.by_bot {
            if b.bot_name.eq_ignore_ascii_case(target_bot) {
                h = h.saturating_add(b.hits);
                e = e.saturating_add(b.error_hits);
            }
        }
        (h, e, target_bot.to_string())
    } else {
        (summary.total_hits, summary.error_hits, "all AI crawlers".to_string())
    };
    let min_hits = cond
        .get("min_hits")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .max(1);
    if hits < min_hits {
        return None;
    }
    let threshold_pct = cond
        .get("max_error_rate_pct")
        .or_else(|| cond.get("threshold"))
        .and_then(Value::as_f64)
        .unwrap_or(20.0)
        .clamp(1.0, 100.0);
    let actual_pct = (error_hits as f64 / hits as f64) * 100.0;
    if actual_pct >= threshold_pct {
        Some(format!(
            "GEO crawler error spike '{}': {} error rate reached {:.1}% ({}/{} hits >= {:.1}%) over last {}m",
            rule_name, label, actual_pct, error_hits, hits, threshold_pct, window_minutes
        ))
    } else {
        None
    }
}

/// Evaluates a `geo_referral_drop` rule comparing current vs previous sessions for
/// `ai_search` or `organic_search`.
pub fn evaluate_geo_referral_drop(
    rule_name: &str,
    cond: &Value,
    channel: &str,
    metrics: &trackdock_core::MetricsResult,
    window_minutes: i64,
) -> Option<String> {
    let prev_sessions = metrics.previous.as_ref().map(|p| p.total_sessions).unwrap_or(0);
    let min_prev = cond
        .get("min_previous_sessions")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .max(1);
    if prev_sessions < min_prev {
        return None;
    }
    let curr_sessions = metrics.total_sessions;
    if curr_sessions >= prev_sessions {
        return None;
    }
    let drop_pct = ((prev_sessions - curr_sessions) as f64 / prev_sessions as f64) * 100.0;
    let threshold_pct = cond
        .get("drop_pct")
        .or_else(|| cond.get("threshold"))
        .and_then(Value::as_f64)
        .unwrap_or(40.0)
        .clamp(1.0, 100.0);
    if drop_pct >= threshold_pct {
        Some(format!(
            "GEO/SEO traffic drop '{}': {} sessions fell {:.1}% ({} vs {} previous) over last {}m",
            rule_name, channel, drop_pct, curr_sessions, prev_sessions, window_minutes
        ))
    } else {
        None
    }
}

/// Builds an HTTP client safe for outbound alert webhooks (no redirects to prevent SSRF bypasses).
pub fn build_safe_webhook_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Extracts event-name, `property_equals`, and explicit `filters` rules from a
/// `metric_threshold` alert's `condition_spec` so alerts on distinct events (e.g. `signup` vs
/// `login`) evaluate only matching events instead of project-wide totals.
pub fn build_metric_alert_filters(cond: &Value) -> Vec<FilterRule> {
    let mut filters = Vec::new();
    if let Some(ev) = cond.get("event_name").and_then(Value::as_str).map(str::trim) {
        if !ev.is_empty() && ev != "*" && ev != "$all" {
            filters.push(FilterRule {
                field: FieldRef::Column(StandardColumn::Name),
                op: FilterOp::Eq,
                value: Some(Value::String(ev.to_string())),
            });
        }
    }
    if let Some(prop_map) = cond.get("property_equals").and_then(Value::as_object) {
        for (k, v) in prop_map {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            filters.push(FilterRule {
                field: FieldRef::Prop(key.to_string()),
                op: FilterOp::Eq,
                value: Some(v.clone()),
            });
        }
    }
    if let Some(raw_filters) = cond.get("filters") {
        if let Ok(parsed) = serde_json::from_value::<Vec<FilterRule>>(raw_filters.clone()) {
            filters.extend(parsed);
        }
    }
    filters
}

/// Evaluates all enabled scheduled alerts (`metric_threshold`, `funnel_drop`, `digest`) once
/// and dispatches notifications for any rule whose condition holds outside its cooldown window.
pub async fn evaluate_scheduled_alerts(
    meta: &Arc<dyn MetadataStore>,
    events: &Arc<dyn EventStore>,
    engine: &AlertEngine,
    http: &reqwest::Client,
) {
    let Ok(rules) = meta.list_all_enabled_alerts().await else {
        return;
    };
    // Keep in-memory realtime rules synchronized across multi-node clusters.
    engine.replace_rules(rules.clone());

    let now_ms = Utc::now().timestamp_millis();
    for rule in rules {
        if rule.kind == "event_realtime" {
            continue;
        }
        let cond = &rule.condition_spec;
        let window_minutes = cond
            .get("window_minutes")
            .and_then(Value::as_i64)
            .unwrap_or(if rule.kind == "digest" { 24 * 60 } else { 60 })
            .clamp(5, 24 * 60 * 30);
        let range = DateRange {
            start_ms: now_ms - window_minutes * 60_000,
            end_ms: now_ms,
            timezone: "UTC".into(),
        };

        let triggered_msg: Option<String> = match rule.kind.as_str() {
            "metric_threshold" => {
                let filters = build_metric_alert_filters(cond);
                let Ok(m) = events
                    .query_metrics(&MetricsQuery {
                        project_id: rule.project_id,
                        range,
                        filters,
                        compare_previous: false,
                    })
                    .await
                else {
                    continue;
                };
                let metric_name = cond
                    .get("metric")
                    .and_then(Value::as_str)
                    .unwrap_or("total_events");
                let actual = match metric_name {
                    "unique_visitors" | "visitors" => m.unique_visitors as f64,
                    "total_sessions" | "sessions" => m.total_sessions as f64,
                    "pageviews" => m.pageviews as f64,
                    "bounce_rate" => m.bounce_rate,
                    "total_revenue" | "revenue" if m.revenue_by_currency.len() > 1 => continue,
                    "total_revenue" | "revenue" => m.total_revenue,
                    _ => m.total_events as f64,
                };
                let op = cond.get("op").and_then(Value::as_str).unwrap_or("gt");
                let threshold = cond
                    .get("threshold")
                    .or_else(|| cond.get("min_revenue"))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let matched = match op {
                    "lt" => actual < threshold,
                    "lte" => actual <= threshold,
                    "gte" => actual >= threshold,
                    _ => actual > threshold,
                };
                if matched {
                    let event_label = cond
                        .get("event_name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && *s != "*" && *s != "$all")
                        .map(|s| format!(" ({s})"))
                        .unwrap_or_default();
                    Some(format!(
                        "Metric alert '{}': {}{} is {:.2} ({} {:.2}) over last {}m",
                        rule.name, metric_name, event_label, actual, op, threshold, window_minutes
                    ))
                } else {
                    None
                }
            }
            "funnel_drop" => {
                let steps: Vec<FunnelStep> = cond
                    .get("steps")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|s| {
                                let name = s
                                    .get("event_name")
                                    .and_then(Value::as_str)
                                    .or_else(|| s.as_str())?;
                                Some(FunnelStep {
                                    label: s
                                        .get("label")
                                        .and_then(Value::as_str)
                                        .unwrap_or(name)
                                        .to_string(),
                                    event_name: name.to_string(),
                                    filters: vec![],
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if steps.len() < 2 {
                    continue;
                }
                let Ok(res) = events
                    .query_funnel(&FunnelQuery {
                        project_id: rule.project_id,
                        range,
                        steps,
                        window_seconds: cond
                            .get("window_seconds")
                            .and_then(Value::as_u64)
                            .unwrap_or(86_400),
                        order: FunnelOrder::Loose,
                        breakdown: None,
                    })
                    .await
                else {
                    continue;
                };
                let final_rate = res.steps.last().map(|s| s.conversion_rate).unwrap_or(100.0);
                let first_users = res.steps.first().map(|s| s.users).unwrap_or(0);
                let min_rate = cond
                    .get("min_conversion_rate")
                    .or_else(|| cond.get("threshold"))
                    .and_then(Value::as_f64)
                    .unwrap_or(10.0);
                if first_users > 0 && final_rate < min_rate {
                    Some(format!(
                        "Funnel drop alert '{}': conversion fell to {:.1}% (below {:.1}%)",
                        rule.name, final_rate, min_rate
                    ))
                } else {
                    None
                }
            }
            "digest" => {
                let Ok(m) = events
                    .query_metrics(&MetricsQuery {
                        project_id: rule.project_id,
                        range,
                        filters: vec![],
                        compare_previous: false,
                    })
                    .await
                else {
                    continue;
                };
                Some(format!(
                    "Scheduled digest '{}': {} visitors, {} events, {} sessions, {} revenue ({}m window)",
                    rule.name, m.unique_visitors, m.total_events, m.total_sessions, if m.revenue_by_currency.is_empty() {"0".to_string()} else {m.revenue_by_currency.iter().map(|(unit,amount)|format!("{unit} {amount:.2}")).collect::<Vec<_>>().join(", ")}, window_minutes
                ))
            }
            "geo_crawler_error_spike" => {
                let Ok(summary) = events.query_crawler_summary(rule.project_id, &range).await else {
                    continue;
                };
                evaluate_geo_crawler_error_spike(&rule.name, cond, &summary, window_minutes)
            }
            "geo_referral_drop" => {
                let channel = cond
                    .get("channel")
                    .and_then(Value::as_str)
                    .filter(|c| matches!(*c, "ai_search" | "organic_search"))
                    .unwrap_or("ai_search");
                let Ok(m) = events
                    .query_metrics(&MetricsQuery {
                        project_id: rule.project_id,
                        range,
                        filters: vec![FilterRule {
                            field: FieldRef::Session(trackdock_core::SessionField::Channel),
                            op: FilterOp::Eq,
                            value: Some(Value::String(channel.to_string())),
                        }],
                        compare_previous: true,
                    })
                    .await
                else {
                    continue;
                };
                evaluate_geo_referral_drop(&rule.name, cond, channel, &m, window_minutes)
            }
            _ => None,
        };

        let Some(message) = triggered_msg else {
            continue;
        };
        let effective_cooldown = if rule.kind == "digest" {
            rule.cooldown_seconds.max(3600)
        } else {
            rule.cooldown_seconds.max(60)
        };
        if !engine.try_claim_cooldown(rule.id, effective_cooldown, now_ms) {
            continue;
        }
        let item = TriggeredAlert {
            alert_id: rule.id,
            project_id: rule.project_id,
            alert_name: rule.name.clone(),
            event_name: format!("${}", rule.kind),
            message,
            channels_spec: rule.channels_spec.clone(),
        };
        let (status, delivery_msg) = dispatch_alert_channels(http, &item).await;
        let _ = meta
            .record_alert_delivery(rule.id, rule.project_id, &item.event_name, &status, &delivery_msg)
            .await;
    }
}

/// Dispatches a triggered alert to configured Slack, Discord, or generic JSON Webhook channels.
/// Returns `(delivery_status, summary_message)` where `delivery_status` is one of
/// `"delivered"`, `"failed"`, or `"triggered"` (when no live HTTP endpoints are configured).
pub async fn dispatch_alert_channels(
    client: &reqwest::Client,
    item: &TriggeredAlert,
) -> (String, String) {
    dispatch_alert_channels_inner(client, item, false).await
}

async fn dispatch_alert_channels_inner(
    client: &reqwest::Client,
    item: &TriggeredAlert,
    allow_private_for_test: bool,
) -> (String, String) {
    let Some(channels) = item.channels_spec.as_array() else {
        return ("triggered".into(), item.message.clone());
    };

    let mut targets: Vec<(&str, &str)> = Vec::new();
    let mut blocked_errors: Vec<String> = Vec::new();
    for ch in channels {
        let Some(url) = ch.get("url").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !is_valid_outbound_url(url) || is_rfc2606_test_host(url) {
            continue;
        }
        if !allow_private_for_test {
            if let Err(reason) = validate_outbound_webhook_url(url).await {
                blocked_errors.push(format!("blocked: {reason}"));
                continue;
            }
        }
        let kind = ch
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("webhook");
        targets.push((kind, url));
    }

    if targets.is_empty() {
        if !blocked_errors.is_empty() {
            return (
                "failed".into(),
                format!("{} ({})", item.message, blocked_errors.join("; ")),
            );
        }
        return ("triggered".into(), item.message.clone());
    }

    let mut delivered = 0usize;
    let mut errors: Vec<String> = blocked_errors;

    for (kind, url) in targets {
        let payload = build_channel_payload(kind, item);
        match send_with_retry(client, url, &payload).await {
            Ok(_) => delivered += 1,
            Err(err) => errors.push(format!("{kind}: {err}")),
        }
    }

    if errors.is_empty() {
        (
            "delivered".into(),
            format!("{} (delivered to {} channel(s))", item.message, delivered),
        )
    } else if delivered > 0 {
        (
            "delivered".into(),
            format!(
                "{} (delivered={}, errors: {})",
                item.message,
                delivered,
                errors.join("; ")
            ),
        )
    } else {
        (
            "failed".into(),
            format!("{} (delivery failed: {})", item.message, errors.join("; ")),
        )
    }
}

fn is_valid_outbound_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// Validates that a webhook URL is HTTP(S) and does not target loopback, RFC1918 private networks,
/// link-local/cloud metadata (`169.254.169.254`), or internal service names.
pub async fn validate_outbound_webhook_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("invalid webhook URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("webhook URL must use http:// or https://".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "webhook URL missing host".to_string())?;
    if is_rfc2606_test_host(url) {
        return Ok(());
    }
    let lower_host = host.to_ascii_lowercase();
    if lower_host == "localhost"
        || lower_host.ends_with(".localhost")
        || lower_host.ends_with(".internal")
        || lower_host.ends_with(".local")
    {
        return Err(format!("refusing private/local webhook host '{host}'"));
    }

    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if is_private_or_reserved_ip(ip) {
            return Err(format!("refusing non-public webhook IP '{ip}'"));
        }
        return Ok(());
    }

    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| format!("failed to resolve webhook host '{host}': {e}"))?;
    let mut resolved_any = false;
    for sock in addrs {
        resolved_any = true;
        if is_private_or_reserved_ip(sock.ip()) {
            return Err(format!(
                "webhook host '{host}' resolved to private/reserved IP '{}'",
                sock.ip()
            ));
        }
    }
    if !resolved_any {
        return Err(format!("webhook host '{host}' resolved to no addresses"));
    }
    Ok(())
}

fn is_private_or_reserved_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_or_reserved_v4(v4),
        IpAddr::V6(v6) => is_private_or_reserved_v6(v6),
    }
}

fn is_private_or_reserved_v4(v4: Ipv4Addr) -> bool {
    let oct = v4.octets();
    v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        // Carrier-grade NAT 100.64.0.0/10
        || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64)
}

fn is_private_or_reserved_v6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_private_or_reserved_v4(mapped);
    }
    let seg0 = v6.segments()[0];
    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        // Unique local fc00::/7
        || (seg0 & 0xfe00) == 0xfc00
        // Link-local fe80::/10
        || (seg0 & 0xffc0) == 0xfe80
}

/// Avoids real DNS/network calls against RFC 2606 reserved synthetic test domains (`.test`, `.example`, `.invalid`).
fn is_rfc2606_test_host(url: &str) -> bool {
    let without_scheme = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or(url);
    let host_port = without_scheme.split('/').next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("").to_ascii_lowercase();
    host.ends_with(".test")
        || host.ends_with(".invalid")
        || host.ends_with(".example")
        || host == "example.com"
}

fn build_channel_payload(kind: &str, item: &TriggeredAlert) -> Value {
    match kind {
        "slack" => json!({
            "text": item.message,
            "blocks": [
                {
                    "type": "section",
                    "text": {
                        "type": "mrkdwn",
                        "text": format!("*Trackdock Alert · {}*\n{}", item.alert_name, item.message)
                    }
                }
            ]
        }),
        "discord" => json!({
            "content": item.message,
            "embeds": [
                {
                    "title": format!("Trackdock Alert · {}", item.alert_name),
                    "description": item.message,
                    "color": 3899894
                }
            ]
        }),
        _ => json!({
            "event": "alert.triggered",
            "alert_id": item.alert_id,
            "project_id": item.project_id,
            "alert_name": item.alert_name,
            "event_name": item.event_name,
            "message": item.message,
            "timestamp_ms": Utc::now().timestamp_millis(),
        }),
    }
}

async fn send_with_retry(
    client: &reqwest::Client,
    url: &str,
    payload: &Value,
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..2 {
        let res = client
            .post(url)
            .timeout(Duration::from_secs(4))
            .json(payload)
            .send()
            .await;
        match res {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) => {
                let code = resp.status();
                last_err = format!("HTTP {code}");
                if code.is_client_error() {
                    break;
                }
            }
            Err(err) => {
                last_err = err.without_url().to_string();
            }
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    Err(last_err)
}

fn rule_matches_event(cond: &Value, ev: &EnrichedEvent) -> bool {
    if let Some(target_name) = cond.get("event_name").and_then(Value::as_str) {
        if !target_name.is_empty() && target_name != "*" && ev.name != target_name {
            return false;
        }
    }
    if let Some(min_rev) = cond.get("min_revenue").and_then(Value::as_f64) {
        if ev.revenue.unwrap_or(0.0) < min_rev {
            return false;
        }
    }
    if let Some(channel) = cond.get("channel").and_then(Value::as_str) {
        if !channel.is_empty() && ev.channel != channel {
            return false;
        }
    }
    if let Some(prop_eq) = cond.get("property_equals").and_then(Value::as_object) {
        for (k, expected) in prop_eq {
            if ev.properties.get(k) != Some(expected) {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut buf = Vec::new();
        loop {
            assert!(socket.read_buf(&mut buf).await.unwrap() > 0 && buf.len() <= 65536);
            if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
                let size: usize = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .unwrap()
                    .trim()
                    .parse()
                    .unwrap();
                if buf.len() >= end + 4 + size {
                    return String::from_utf8(buf).unwrap();
                }
            }
        }
    }

    use trackdock_core::EventSource;

    fn sample_event(project_id: Uuid, name: &str, rev: Option<f64>, ts: i64) -> EnrichedEvent {
        EnrichedEvent {
            event_id: Uuid::now_v7(),
            project_id,
            name: name.into(),
            source: EventSource::Web,
            profile_id: "synth_u1".into(),
            device_id: "synth_d1".into(),
            session_id: "sess_1".into(),
            created_at_ms: ts,
            path: "/checkout".into(),
            origin: String::new(),
            referrer: String::new(),
            channel: "ai_search".into(),
            ai_engine: "chatgpt".into(),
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
            revenue: rev,
            currency: Some("USD".into()),
            properties: json!({ "plan": "enterprise" }),
        }
    }

    #[test]
    fn evaluates_realtime_alert_with_cooldown_deduplication() {
        let pid = Uuid::now_v7();
        let engine = AlertEngine::new();
        engine.replace_rules(vec![AlertRuleRecord {
            id: Uuid::now_v7(),
            project_id: pid,
            name: "High Value Revenue".into(),
            enabled: true,
            kind: "event_realtime".into(),
            condition_spec: json!({
                "event_name": "$revenue",
                "min_revenue": 100.0,
                "property_equals": { "plan": "enterprise" }
            }),
            channels_spec: json!([{ "type": "webhook", "url": "https://hooks.example.test/rev" }]),
            cooldown_seconds: 300,
            last_triggered_at_ms: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        }]);

        let t0 = 1_766_200_000_000_i64;
        assert!(engine.evaluate_event_at(&sample_event(pid, "$revenue", Some(29.0), t0), t0).is_empty());
        let fired = engine.evaluate_event_at(&sample_event(pid, "$revenue", Some(199.0), t0), t0);
        assert_eq!(fired.len(), 1);
        assert!(engine.evaluate_event_at(&sample_event(pid, "$revenue", Some(199.0), t0 + 60_000), t0 + 60_000).is_empty());
        assert_eq!(engine.evaluate_event_at(&sample_event(pid, "$revenue", Some(199.0), t0 + 301_000), t0 + 301_000).len(), 1);
    }

    #[tokio::test]
    async fn blocks_ssrf_targets_in_webhook_dispatch() {
        let client = build_safe_webhook_client();
        for bad_url in [
            "http://127.0.0.1:8123/",
            "http://169.254.169.254/latest/meta-data/",
            "http://localhost:5432/",
            "http://[::1]:3000/",
        ] {
            assert!(
                validate_outbound_webhook_url(bad_url).await.is_err(),
                "expected SSRF block for {bad_url}"
            );
            let item = TriggeredAlert {
                alert_id: Uuid::now_v7(),
                project_id: Uuid::now_v7(),
                alert_name: "SSRF Probe".into(),
                event_name: "$test".into(),
                message: "probe".into(),
                channels_spec: json!([{ "type": "webhook", "url": bad_url }]),
            };
            let (status, msg) = dispatch_alert_channels(&client, &item).await;
            assert_eq!(status, "failed");
            assert!(msg.contains("blocked"));
        }
    }

    #[tokio::test]
    async fn dispatches_real_http_webhook_to_local_mock_server() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req_text = read_request(&mut socket).await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .unwrap();
            req_text
        });

        let item = TriggeredAlert {
            alert_id: Uuid::now_v7(),
            project_id: Uuid::now_v7(),
            alert_name: "Enterprise Upgrade".into(),
            event_name: "$revenue".into(),
            message: "Synthetic upgrade alert".into(),
            channels_spec: json!([{
                "type": "slack",
                "url": format!("http://{addr}/slack")
            }]),
        };

        let client = build_safe_webhook_client();
        let (status, msg) = dispatch_alert_channels_inner(&client, &item, true).await;
        assert_eq!(status, "delivered");
        assert!(msg.contains("delivered to 1 channel(s)"));

        let received = server_task.await.unwrap();
        assert!(received.starts_with("POST /slack HTTP/1.1"));
        assert!(received.contains("Enterprise Upgrade"));
    }

    #[test]
    fn builds_distinct_metric_alert_filters_for_events_and_properties() {
        let signup_filters = build_metric_alert_filters(&json!({
            "metric": "total_events",
            "event_name": "signup_completed",
            "property_equals": { "plan": "pro" }
        }));
        let login_filters = build_metric_alert_filters(&json!({
            "metric": "total_events",
            "event_name": "login"
        }));
        let all_filters = build_metric_alert_filters(&json!({
            "metric": "total_events",
            "event_name": "$all"
        }));

        assert_eq!(signup_filters.len(), 2);
        assert!(matches!(
            signup_filters[0].field,
            FieldRef::Column(StandardColumn::Name)
        ));
        assert_eq!(signup_filters[0].value, Some(json!("signup_completed")));
        assert!(matches!(
            &signup_filters[1].field,
            FieldRef::Prop(k) if k == "plan"
        ));
        assert_eq!(signup_filters[1].value, Some(json!("pro")));

        assert_eq!(login_filters.len(), 1);
        assert_eq!(login_filters[0].value, Some(json!("login")));
        assert_ne!(signup_filters[0].value, login_filters[0].value);
        assert!(all_filters.is_empty());
    }

    #[test]
    fn evaluates_geo_crawler_error_spike_and_referral_drop_rules() {
        let summary = trackdock_core::CrawlerSummaryResult {
            total_hits: 20,
            error_hits: 6,
            by_bot: vec![
                trackdock_core::CrawlerBotStat {
                    bot_name: "OAI-SearchBot".into(),
                    bot_category: "search_index".into(),
                    hits: 10,
                    error_hits: 5,
                },
                trackdock_core::CrawlerBotStat {
                    bot_name: "GPTBot".into(),
                    bot_category: "training".into(),
                    hits: 10,
                    error_hits: 1,
                },
            ],
            by_source: vec![],
            top_paths: vec![],
        };

        let spike_msg = evaluate_geo_crawler_error_spike(
            "OAI 403 Spike",
            &json!({ "bot_name": "OAI-SearchBot", "threshold": 25, "min_hits": 5 }),
            &summary,
            60,
        );
        assert!(spike_msg.as_deref().is_some_and(|m| m.contains("50.0%")));

        // GPTBot only has 10% error rate -> should NOT fire at 25% threshold
        assert!(evaluate_geo_crawler_error_spike(
            "GPTBot Check",
            &json!({ "bot_name": "GPTBot", "threshold": 25, "min_hits": 5 }),
            &summary,
            60,
        )
        .is_none());

        // Min hits guard prevents noisy alerts on low volume
        assert!(evaluate_geo_crawler_error_spike(
            "High Min Hits",
            &json!({ "threshold": 10, "min_hits": 100 }),
            &summary,
            60,
        )
        .is_none());

        let metrics = trackdock_core::MetricsResult {
            total_sessions: 4,
            previous: Some(Box::new(trackdock_core::MetricsResult {
                total_sessions: 10,
                ..Default::default()
            })),
            ..Default::default()
        };
        let drop_msg = evaluate_geo_referral_drop(
            "AI Search Drop",
            &json!({ "channel": "ai_search", "threshold": 50, "min_previous_sessions": 5 }),
            "ai_search",
            &metrics,
            1440,
        );
        assert!(drop_msg.as_deref().is_some_and(|m| m.contains("60.0%")));

        // Below threshold (70% required vs 60% actual) -> no alert
        assert!(evaluate_geo_referral_drop(
            "Strict Drop",
            &json!({ "channel": "ai_search", "threshold": 70, "min_previous_sessions": 5 }),
            "ai_search",
            &metrics,
            1440,
        )
        .is_none());
    }
}
