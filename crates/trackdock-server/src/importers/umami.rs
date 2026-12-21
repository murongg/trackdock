use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use tracing::info;
use trackdock_core::{EnrichedEvent, EventSource, EventStore, MetadataStore, SessionDelta};
use uuid::Uuid;

use super::{
    build_owner_memberships, deterministic_uuid, enrich_channel_and_ai, existing_owner_user_ids,
    normalize_device, now_ms, unique_slug, ImportReport, NS_UMAMI,
};

#[derive(Debug, Clone)]
pub struct UmamiImportOptions {
    pub pg_url: String,
    pub days: i64,
    pub domain_filter: Option<String>,
    pub dry_run: bool,
}

#[derive(Debug, Clone)]
struct UmamiSessionMeta {
    browser: String,
    os: String,
    device: String,
    country: String,
    region: String,
    city: String,
    distinct_id: String,
}

pub async fn import_umami(
    meta: &Arc<dyn MetadataStore>,
    events_store: &Arc<dyn EventStore>,
    opts: &UmamiImportOptions,
) -> Result<ImportReport> {
    let pg = PgPool::connect(&opts.pg_url).await?;
    let now = now_ms();

    let site_rows = sqlx::query(
        "SELECT website_id, name, COALESCE(domain, '') AS domain \
         FROM website WHERE deleted_at IS NULL ORDER BY created_at ASC",
    )
    .fetch_all(&pg)
    .await?;

    let org_id = deterministic_uuid(NS_UMAMI, "org", "umami_import");
    let org_models = vec![json!({
        "id": org_id,
        "name": "Umami Import",
        "slug": "umami-import",
        "plan": "self_hosted",
        "created_at": now,
        "updated_at": now,
    })];

    let mut websites: Vec<(Uuid, String, String)> = Vec::new();
    let mut used_slugs: HashSet<String> = HashSet::new();
    let mut proj_models: Vec<Value> = Vec::new();
    let mut client_models: Vec<Value> = Vec::new();

    for r in &site_rows {
        let wid: Uuid = r.get("website_id");
        let name: String = r.get("name");
        let domain: String = r.get("domain");
        if let Some(ref filter) = opts.domain_filter {
            if !domain.eq_ignore_ascii_case(filter) && !name.eq_ignore_ascii_case(filter) {
                continue;
            }
        }
        let slug_src = if domain.is_empty() { &name } else { &domain };
        let slug = unique_slug(slug_src, "umami", &wid.to_string(), &mut used_slugs);
        let client_rec_id = deterministic_uuid(NS_UMAMI, "client", &wid.to_string());
        let client_pub_id = format!("td_pub_um_{}", &wid.simple().to_string()[..12]);

        websites.push((wid, name.clone(), domain.clone()));
        proj_models.push(json!({
            "id": wid,
            "org_id": org_id,
            "slug": slug,
            "name": name,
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
            "project_id": wid,
            "name": "Umami Migrated Web Client",
            "client_id": client_pub_id,
            "secret_hash": "",
            "mode": "write",
            "cors_origins": [],
            "revoked_at": Value::Null,
            "created_at": now,
        }));
    }

    let mut report = ImportReport {
        source: "umami",
        organizations: if proj_models.is_empty() { 0 } else { 1 },
        projects: proj_models.len(),
        clients: client_models.len(),
        ..Default::default()
    };

    if opts.dry_run || websites.is_empty() {
        info!(
            projects = report.projects,
            clients = report.clients,
            days = opts.days,
            dry_run = opts.dry_run,
            "Umami import plan ready"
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

    let cutoff_dt: DateTime<Utc> = Utc::now() - Duration::days(opts.days.max(1));

    for (wid, _name, domain) in &websites {
        // Stream website_event with keyset cursor (created_at ASC, event_id ASC)
        // Session metadata is batch-fetched per event chunk via `session_id = ANY($2)` so
        // returning visitors whose session was created before `cutoff_dt` keep full geo/device/distinct_id
        // without loading millions of historical sessions into memory.
        let mut cursor_ts: Option<DateTime<Utc>> = None;
        let mut cursor_id: Option<Uuid> = None;
        let mut sessions_acc: HashMap<String, SessionDelta> = HashMap::new();

        loop {
            let rows = match (cursor_ts, cursor_id) {
                (None, _) => {
                    sqlx::query(
                        "SELECT event_id, session_id, visit_id, created_at, \
                                COALESCE(url_path, '/') AS url_path, \
                                COALESCE(referrer_domain, '') AS referrer_domain, \
                                event_type, COALESCE(event_name, '') AS event_name, \
                                COALESCE(utm_source, '') AS utm_source, \
                                COALESCE(utm_medium, '') AS utm_medium, \
                                COALESCE(utm_campaign, '') AS utm_campaign, \
                                COALESCE(hostname, '') AS hostname \
                         FROM website_event \
                         WHERE website_id = $1 AND created_at >= $2 \
                         ORDER BY created_at ASC, event_id ASC LIMIT 1000",
                    )
                    .bind(wid)
                    .bind(cutoff_dt)
                    .fetch_all(&pg)
                    .await?
                }
                (Some(cts), Some(cid)) => {
                    sqlx::query(
                        "SELECT event_id, session_id, visit_id, created_at, \
                                COALESCE(url_path, '/') AS url_path, \
                                COALESCE(referrer_domain, '') AS referrer_domain, \
                                event_type, COALESCE(event_name, '') AS event_name, \
                                COALESCE(utm_source, '') AS utm_source, \
                                COALESCE(utm_medium, '') AS utm_medium, \
                                COALESCE(utm_campaign, '') AS utm_campaign, \
                                COALESCE(hostname, '') AS hostname \
                         FROM website_event \
                         WHERE website_id = $1 AND (created_at > $2 OR (created_at = $2 AND event_id > $3)) \
                         ORDER BY created_at ASC, event_id ASC LIMIT 1000",
                    )
                    .bind(wid)
                    .bind(cts)
                    .bind(cid)
                    .fetch_all(&pg)
                    .await?
                }
                _ => break,
            };

            if rows.is_empty() {
                break;
            }

            let ev_ids: Vec<Uuid> = rows.iter().map(|r| r.get::<Uuid, _>("event_id")).collect();
            let batch_sids: Vec<Uuid> = rows
                .iter()
                .map(|r| r.get::<Uuid, _>("session_id"))
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();

            let sess_rows = sqlx::query(
                "SELECT session_id, COALESCE(browser, '') AS browser, COALESCE(os, '') AS os, \
                        COALESCE(device, '') AS device, COALESCE(country, '') AS country, \
                        COALESCE(region, '') AS region, COALESCE(city, '') AS city, \
                        COALESCE(distinct_id, '') AS distinct_id \
                 FROM session WHERE website_id = $1 AND session_id = ANY($2)",
            )
            .bind(wid)
            .bind(&batch_sids)
            .fetch_all(&pg)
            .await?;

            let mut sess_meta: HashMap<Uuid, UmamiSessionMeta> = HashMap::with_capacity(sess_rows.len());
            for sr in sess_rows {
                let sid: Uuid = sr.get("session_id");
                sess_meta.insert(
                    sid,
                    UmamiSessionMeta {
                        browser: sr.get("browser"),
                        os: sr.get("os"),
                        device: normalize_device(sr.get::<String, _>("device").as_str()),
                        country: sr.get::<String, _>("country").trim().to_string(),
                        region: sr.get("region"),
                        city: sr.get("city"),
                        distinct_id: sr.get("distinct_id"),
                    },
                );
            }

            let mut props_by_event: HashMap<Uuid, Map<String, Value>> = HashMap::new();

            // Batch-fetch event_data custom properties (string/number/bool/date) in 1 query
            let ed_rows = sqlx::query(
                "SELECT website_event_id, data_key, string_value, \
                        number_value::double precision AS num_val, \
                        date_value, data_type \
                 FROM event_data \
                 WHERE website_id = $1 AND website_event_id = ANY($2)",
            )
            .bind(wid)
            .bind(&ev_ids)
            .fetch_all(&pg)
            .await
            .unwrap_or_default();

            for ed in ed_rows {
                let eid: Uuid = ed.get("website_event_id");
                let key: String = ed.get("data_key");
                let s_val: Option<String> = ed.get("string_value");
                let n_val: Option<f64> = ed.get("num_val");
                let d_val: Option<DateTime<Utc>> = ed.get("date_value");
                let dtype: i32 = ed.get("data_type");
                let val = match dtype {
                    2 => n_val
                        .and_then(serde_json::Number::from_f64)
                        .map(Value::Number)
                        .unwrap_or_else(|| Value::String(s_val.unwrap_or_default())),
                    3 => Value::Bool(
                        s_val
                            .as_deref()
                            .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1"))
                            .unwrap_or(false),
                    ),
                    4 => Value::String(
                        d_val
                            .map(|d| d.to_rfc3339())
                            .or(s_val)
                            .unwrap_or_default(),
                    ),
                    _ => Value::String(s_val.unwrap_or_default()),
                };
                props_by_event.entry(eid).or_default().insert(key, val);
            }

            let mut batch: Vec<EnrichedEvent> = Vec::with_capacity(rows.len());
            for r in &rows {
                let event_id: Uuid = r.get("event_id");
                let session_uuid: Uuid = r.get("session_id");
                let visit_uuid: Uuid = r.get("visit_id");
                let created_at: DateTime<Utc> = r.get("created_at");
                let created_ms = created_at.timestamp_millis();
                cursor_ts = Some(created_at);
                cursor_id = Some(event_id);

                let url_path: String = r.get("url_path");
                let ref_dom: String = r.get("referrer_domain");
                let ev_type: i32 = r.get("event_type");
                let ev_name: String = r.get("event_name");
                let utm_source: String = r.get("utm_source");
                let utm_medium: String = r.get("utm_medium");
                let utm_campaign: String = r.get("utm_campaign");
                let hostname: String = r.get("hostname");

                let name = if ev_type == 1 || ev_name.is_empty() {
                    "screen_view".to_string()
                } else {
                    ev_name
                };
                let referrer = if ref_dom.is_empty() {
                    String::new()
                } else if ref_dom.starts_with("http://") || ref_dom.starts_with("https://") {
                    ref_dom
                } else {
                    format!("https://{ref_dom}")
                };
                let (channel, ai_engine) = enrich_channel_and_ai(&referrer, &utm_source, "");
                let sm = sess_meta.get(&session_uuid);
                let device_id = session_uuid.to_string();
                let profile_id = sm
                    .map(|s| s.distinct_id.as_str())
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| device_id.clone());
                let visit_key = visit_uuid.to_string();
                let origin_host = if hostname.is_empty() { domain } else { &hostname };
                let origin = if origin_host.is_empty() {
                    String::new()
                } else {
                    format!("https://{origin_host}")
                };

                let props = props_by_event
                    .remove(&event_id)
                    .map(Value::Object)
                    .unwrap_or_else(|| json!({}));

                let ev = EnrichedEvent {
                    event_id,
                    project_id: *wid,
                    name: name.clone(),
                    source: EventSource::Web,
                    profile_id: profile_id.clone(),
                    device_id: device_id.clone(),
                    session_id: visit_key.clone(),
                    created_at_ms: created_ms,
                    path: url_path.clone(),
                    origin,
                    referrer: referrer.clone(),
                    channel: channel.clone(),
                    ai_engine: ai_engine.clone(),
                    utm_source: utm_source.clone(),
                    utm_medium: utm_medium.clone(),
                    utm_campaign: utm_campaign.clone(),
                    country: sm.map(|s| s.country.clone()).unwrap_or_default(),
                    region: sm.map(|s| s.region.clone()).unwrap_or_default(),
                    city: sm.map(|s| s.city.clone()).unwrap_or_default(),
                    asn: String::new(),
                    network_provider: String::new(),
                    device: sm.map(|s| s.device.clone()).unwrap_or_default(),
                    browser: sm.map(|s| s.browser.clone()).unwrap_or_default(),
                    os: sm.map(|s| s.os.clone()).unwrap_or_default(),
                    revenue: None,
                    currency: None,
                    properties: props,
                };

                let is_pv = u32::from(name == "screen_view");
                sessions_acc
                    .entry(visit_key.clone())
                    .and_modify(|s| {
                        if created_ms < s.started_at_ms {
                            s.started_at_ms = created_ms;
                            s.entry_path = url_path.clone();
                        }
                        if created_ms > s.ended_at_ms {
                            s.ended_at_ms = created_ms;
                            s.exit_path = url_path.clone();
                        }
                        s.duration_ms = (s.ended_at_ms - s.started_at_ms).max(0) as u64;
                        s.event_count += 1;
                        s.pageview_count += is_pv;
                        s.updated_at_ms = s.updated_at_ms.max(created_ms);
                    })
                    .or_insert_with(|| SessionDelta {
                        project_id: *wid,
                        session_id: visit_key,
                        profile_id,
                        device_id,
                        started_at_ms: created_ms,
                        ended_at_ms: created_ms,
                        duration_ms: 0,
                        event_count: 1,
                        pageview_count: is_pv,
                        entry_path: url_path,
                        exit_path: ev.path.clone(),
                        referrer,
                        channel,
                        ai_engine,
                        utm_source,
                        utm_medium,
                        utm_campaign,
                        country: ev.country.clone(),
                        device: ev.device.clone(),
                        browser: ev.browser.clone(),
                        os: ev.os.clone(),
                        updated_at_ms: created_ms,
                    });

                batch.push(ev);
            }

            events_store.insert_events(&batch, true).await?;
            report.events += batch.len() as u64;
            if rows.len() < 1000 {
                break;
            }
        }

        if !sessions_acc.is_empty() {
            let all_sessions: Vec<SessionDelta> = sessions_acc.into_values().collect();
            for chunk in all_sessions.chunks(250) {
                events_store.upsert_sessions(chunk).await?;
                report.sessions += chunk.len() as u64;
            }
        }
    }

    info!(
        source = report.source,
        projects = report.projects,
        events = report.events,
        sessions = report.sessions,
        "completed Umami migration into Trackdock"
    );
    Ok(report)
}
