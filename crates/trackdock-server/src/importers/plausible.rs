use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use anyhow::Result;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use tracing::info;
use trackdock_core::{EnrichedEvent, EventSource, EventStore, MetadataStore, SessionDelta};
use uuid::Uuid;

use super::{
    build_owner_memberships, deterministic_uuid, enrich_channel_and_ai, existing_owner_user_ids,
    normalize_device, now_ms, unique_slug, value_to_f64, value_to_i64, value_to_u64, ImportReport,
    SourceClickHouse, NS_PLAUSIBLE,
};

#[derive(Debug, Clone)]
pub struct PlausibleImportOptions {
    pub pg_url: String,
    pub ch_url: String,
    pub days: i64,
    pub domain_filter: Option<String>,
    pub dry_run: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct PlausibleChEventRow {
    ts_sec: Value,
    name: String,
    user_id: Value,
    session_id: Value,
    #[serde(default)]
    hostname: String,
    #[serde(default)]
    pathname: String,
    #[serde(default)]
    referrer: String,
    #[serde(default)]
    country_code: String,
    #[serde(default)]
    screen_size: String,
    #[serde(default)]
    operating_system: String,
    #[serde(default)]
    browser: String,
    #[serde(default)]
    utm_source: String,
    #[serde(default)]
    utm_medium: String,
    #[serde(default)]
    utm_campaign: String,
    #[serde(default)]
    meta_keys: Vec<String>,
    #[serde(default)]
    meta_vals: Vec<String>,
    #[serde(default)]
    channel: String,
    #[serde(default)]
    revenue_amount: Value,
    #[serde(default)]
    revenue_currency: String,
}

#[derive(Debug, Deserialize)]
struct PlausibleChSessionRow {
    session_id: Value,
    user_id: Value,
    start_sec: Value,
    end_sec: Value,
    #[serde(default)]
    duration_sec: Value,
    #[serde(default)]
    events: Value,
    #[serde(default)]
    pageviews: Value,
    #[serde(default)]
    entry_page: String,
    #[serde(default)]
    exit_page: String,
    #[serde(default)]
    referrer: String,
    #[serde(default)]
    utm_source: String,
    #[serde(default)]
    utm_medium: String,
    #[serde(default)]
    utm_campaign: String,
    #[serde(default)]
    country_code: String,
    #[serde(default)]
    screen_size: String,
    #[serde(default)]
    browser: String,
    #[serde(default)]
    operating_system: String,
    #[serde(default)]
    channel: String,
}

pub(crate) fn map_plausible_event(
    project_id: Uuid,
    site_id: i64,
    row_seq: u64,
    row: PlausibleChEventRow,
) -> EnrichedEvent {
    let ts_sec = value_to_i64(&row.ts_sec);
    let ts_ms = ts_sec.saturating_mul(1000);
    let uid = value_to_u64(&row.user_id);
    let sid = value_to_u64(&row.session_id);
    let name = if row.name.is_empty() || row.name == "pageview" {
        "screen_view".to_string()
    } else {
        row.name
    };
    let (channel, ai_engine) = enrich_channel_and_ai(&row.referrer, &row.utm_source, &row.channel);

    let mut props = Map::new();
    for (k, v) in row.meta_keys.into_iter().zip(row.meta_vals.into_iter()) {
        if !k.is_empty() {
            props.insert(k, Value::String(v));
        }
    }

    // Plausible events_v2 has no per-event UUID column, so derive a stable deterministic UUID
    // from (site_id, ts_sec, session_id, user_id, name, pathname, seq) to keep re-imports idempotent.
    let ev_key = format!(
        "{site_id}:{ts_sec}:{sid}:{uid}:{name}:{}:{row_seq}",
        row.pathname
    );
    let event_id = deterministic_uuid(NS_PLAUSIBLE, "event", &ev_key);
    let origin = if row.hostname.is_empty() {
        String::new()
    } else {
        format!("https://{}", row.hostname)
    };

    let rev_val = value_to_f64(&row.revenue_amount);
    let revenue = if rev_val != 0.0 { Some(rev_val) } else { None };
    let rev_curr = row.revenue_currency.trim().trim_end_matches('\0');
    let currency = revenue.map(|_| {
        if rev_curr.is_empty() {
            "USD".to_string()
        } else {
            rev_curr.to_string()
        }
    });

    EnrichedEvent {
        event_id,
        project_id,
        name,
        source: EventSource::Web,
        profile_id: format!("plausible_u_{uid}"),
        device_id: format!("plausible_u_{uid}"),
        session_id: format!("plausible_s_{sid}"),
        created_at_ms: ts_ms,
        path: row.pathname,
        origin,
        referrer: row.referrer,
        channel,
        ai_engine,
        utm_source: row.utm_source,
        utm_medium: row.utm_medium,
        utm_campaign: row.utm_campaign,
        country: row.country_code.trim().trim_end_matches('\0').to_string(),
        region: String::new(),
        city: String::new(),
        asn: String::new(),
        network_provider: String::new(),
        device: normalize_device(&row.screen_size),
        browser: row.browser,
        os: row.operating_system,
        revenue,
        currency,
        properties: Value::Object(props),
    }
}

pub async fn import_plausible(
    meta: &Arc<dyn MetadataStore>,
    events_store: &Arc<dyn EventStore>,
    opts: &PlausibleImportOptions,
) -> Result<ImportReport> {
    let pg = PgPool::connect(&opts.pg_url).await?;
    let ch = SourceClickHouse::from_url(&opts.ch_url, "plausible_events_db")?;
    let now = now_ms();

    let site_rows = sqlx::query("SELECT id, domain FROM sites ORDER BY id ASC")
        .fetch_all(&pg)
        .await?;

    let org_id = deterministic_uuid(NS_PLAUSIBLE, "org", "plausible_import");
    let org_models = vec![json!({
        "id": org_id,
        "name": "Plausible Import",
        "slug": "plausible-import",
        "plan": "self_hosted",
        "created_at": now,
        "updated_at": now,
    })];

    let mut site_map: HashMap<i64, (Uuid, String)> = HashMap::new();
    let mut used_slugs: HashSet<String> = HashSet::new();
    let mut proj_models: Vec<Value> = Vec::new();
    let mut client_models: Vec<Value> = Vec::new();

    for r in &site_rows {
        let site_id: i64 = r.get("id");
        let domain: String = r.get("domain");
        if let Some(ref filter) = opts.domain_filter {
            if !domain.eq_ignore_ascii_case(filter) {
                continue;
            }
        }
        let td_proj_id = deterministic_uuid(NS_PLAUSIBLE, "site", &site_id.to_string());
        let slug = unique_slug(&domain, "site", &site_id.to_string(), &mut used_slugs);
        let client_rec_id = deterministic_uuid(NS_PLAUSIBLE, "client", &site_id.to_string());
        let client_pub_id = format!("td_pub_pl_{}", &td_proj_id.simple().to_string()[..12]);

        site_map.insert(site_id, (td_proj_id, domain.clone()));
        proj_models.push(json!({
            "id": td_proj_id,
            "org_id": org_id,
            "slug": slug,
            "name": domain,
            "project_type": "web",
            "domain": domain,
            "cors_origins": [],
            "retention_days": 365,
            "settings": {},
            "created_at": now,
            "updated_at": now,
        }));
        client_models.push(json!({
            "id": client_rec_id,
            "project_id": td_proj_id,
            "name": "Plausible Migrated Web Client",
            "client_id": client_pub_id,
            "secret_hash": "",
            "mode": "write",
            "cors_origins": [],
            "revoked_at": Value::Null,
            "created_at": now,
        }));
    }

    let mut report = ImportReport {
        source: "plausible",
        organizations: if proj_models.is_empty() { 0 } else { 1 },
        projects: proj_models.len(),
        clients: client_models.len(),
        ..Default::default()
    };

    if opts.dry_run || proj_models.is_empty() {
        info!(
            projects = report.projects,
            clients = report.clients,
            days = opts.days,
            dry_run = opts.dry_run,
            "Plausible import plan ready"
        );
        return Ok(report);
    }

    let owner_ids = existing_owner_user_ids(meta).await;
    let memberships = build_owner_memberships(&[org_id], &owner_ids, now);
    meta.import_metadata_snapshot(&json!({
        "organizations": org_models,
        "org_members": memberships,
        "projects": proj_models,
        "clients": client_models,
    }))
    .await?;

    let cutoff_sec = Utc::now().timestamp() - opts.days.max(1) * 86_400;
    let has_sessions = ch.table_exists("sessions_v2").await.unwrap_or(false);

    for (site_id, (td_proj_id, _domain)) in &site_map {
        // Stream events_v2 in deterministic order
        let mut offset = 0u64;
        loop {
            let rows = ch
                .query_ndjson::<PlausibleChEventRow>(&format!(
                    "SELECT toUnixTimestamp(timestamp) AS ts_sec, name, user_id, session_id, \
                            hostname, pathname, referrer, toString(country_code) AS country_code, \
                            screen_size, operating_system, browser, utm_source, utm_medium, utm_campaign, \
                            `meta.key` AS meta_keys, `meta.value` AS meta_vals, channel, \
                            coalesce(toFloat64(revenue_reporting_amount), 0) AS revenue_amount, \
                            toString(revenue_reporting_currency) AS revenue_currency \
                     FROM events_v2 \
                     WHERE site_id = {site_id} AND toUnixTimestamp(timestamp) >= {cutoff_sec} \
                     ORDER BY ts_sec ASC, session_id ASC, user_id ASC, name ASC, pathname ASC \
                     LIMIT 1000 OFFSET {offset}"
                ))
                .await;
            let rows = match rows {
                Ok(r) => r,
                Err(_) => {
                    // Fallback for older Plausible schemas without revenue_reporting_* columns
                    ch.query_ndjson::<PlausibleChEventRow>(&format!(
                        "SELECT toUnixTimestamp(timestamp) AS ts_sec, name, user_id, session_id, \
                                hostname, pathname, referrer, toString(country_code) AS country_code, \
                                screen_size, operating_system, browser, utm_source, utm_medium, utm_campaign, \
                                `meta.key` AS meta_keys, `meta.value` AS meta_vals, channel \
                         FROM events_v2 \
                         WHERE site_id = {site_id} AND toUnixTimestamp(timestamp) >= {cutoff_sec} \
                         ORDER BY ts_sec ASC, session_id ASC, user_id ASC, name ASC, pathname ASC \
                         LIMIT 1000 OFFSET {offset}"
                    ))
                    .await?
                }
            };
            if rows.is_empty() {
                break;
            }
            let batch_len = rows.len() as u64;
            let batch: Vec<EnrichedEvent> = rows
                .into_iter()
                .enumerate()
                .map(|(idx, r)| map_plausible_event(*td_proj_id, *site_id, offset + idx as u64, r))
                .collect();
            events_store.insert_events(&batch, true).await?;
            report.events += batch_len;
            if batch_len < 1000 {
                break;
            }
            offset += batch_len;
        }

        // Stream sessions_v2 FINAL
        if has_sessions {
            let mut s_offset = 0u64;
            loop {
                let rows = ch
                    .query_ndjson::<PlausibleChSessionRow>(&format!(
                        "SELECT session_id, user_id, toUnixTimestamp(start) AS start_sec, \
                                toUnixTimestamp(timestamp) AS end_sec, duration AS duration_sec, \
                                events, pageviews, entry_page, exit_page, referrer, \
                                utm_source, utm_medium, utm_campaign, toString(country_code) AS country_code, \
                                screen_size, browser, operating_system, channel \
                         FROM sessions_v2 FINAL \
                         WHERE site_id = {site_id} AND toUnixTimestamp(start) >= {cutoff_sec} \
                         ORDER BY start_sec ASC, session_id ASC LIMIT 1000 OFFSET {s_offset}"
                    ))
                    .await?;
                if rows.is_empty() {
                    break;
                }
                let batch_len = rows.len() as u64;
                let deltas: Vec<SessionDelta> = rows
                    .into_iter()
                    .map(|r| {
                        let st_ms = value_to_i64(&r.start_sec).saturating_mul(1000);
                        let en_ms = value_to_i64(&r.end_sec).saturating_mul(1000).max(st_ms);
                        let dur_ms = value_to_u64(&r.duration_sec).saturating_mul(1000);
                        let uid = value_to_u64(&r.user_id);
                        let sid = value_to_u64(&r.session_id);
                        let (channel, ai_engine) =
                            enrich_channel_and_ai(&r.referrer, &r.utm_source, &r.channel);
                        SessionDelta {
                            project_id: *td_proj_id,
                            session_id: format!("plausible_s_{sid}"),
                            profile_id: format!("plausible_u_{uid}"),
                            device_id: format!("plausible_u_{uid}"),
                            started_at_ms: st_ms,
                            ended_at_ms: en_ms,
                            duration_ms: if dur_ms > 0 {
                                dur_ms
                            } else {
                                (en_ms - st_ms).max(0) as u64
                            },
                            event_count: value_to_u64(&r.events).max(1) as u32,
                            pageview_count: value_to_u64(&r.pageviews) as u32,
                            entry_path: r.entry_page,
                            exit_path: r.exit_page,
                            referrer: r.referrer,
                            channel,
                            ai_engine,
                            utm_source: r.utm_source,
                            utm_medium: r.utm_medium,
                            utm_campaign: r.utm_campaign,
                            country: r.country_code.trim().trim_end_matches('\0').to_string(),
                            device: normalize_device(&r.screen_size),
                            browser: r.browser,
                            os: r.operating_system,
                            updated_at_ms: en_ms,
                        }
                    })
                    .collect();
                events_store.upsert_sessions(&deltas).await?;
                report.sessions += batch_len;
                if batch_len < 1000 {
                    break;
                }
                s_offset += batch_len;
            }
        }
    }

    info!(
        source = report.source,
        projects = report.projects,
        events = report.events,
        sessions = report.sessions,
        "completed Plausible CE migration into Trackdock"
    );
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_plausible_pageview_meta_props_and_ai_referrer() {
        let row = PlausibleChEventRow {
            ts_sec: json!(1_760_000_000i64),
            name: "pageview".into(),
            user_id: json!(42u64),
            session_id: json!(108u64),
            hostname: "example.test".into(),
            pathname: "/pricing".into(),
            referrer: "https://claude.ai/chat/abc".into(),
            country_code: "DE".into(),
            screen_size: "Desktop".into(),
            operating_system: "macOS".into(),
            browser: "Safari".into(),
            utm_source: String::new(),
            utm_medium: String::new(),
            utm_campaign: String::new(),
            meta_keys: vec!["plan".into(), "tier".into()],
            meta_vals: vec!["pro".into(), "annual".into()],
            channel: "Referral".into(),
            revenue_amount: json!(29.5),
            revenue_currency: "EUR".into(),
        };
        let pid = Uuid::now_v7();
        let ev1 = map_plausible_event(pid, 2, 0, row);
        assert_eq!(ev1.name, "screen_view");
        assert_eq!(ev1.channel, "ai_search");
        assert_eq!(ev1.ai_engine, "claude");
        assert_eq!(ev1.device, "desktop");
        assert_eq!(ev1.revenue, Some(29.5));
        assert_eq!(ev1.currency.as_deref(), Some("EUR"));
        assert_eq!(ev1.properties["plan"], "pro");
        assert_eq!(ev1.properties["tier"], "annual");
        assert_eq!(ev1.origin, "https://example.test");
    }
}
