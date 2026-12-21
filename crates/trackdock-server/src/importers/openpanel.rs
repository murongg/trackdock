use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use anyhow::Result;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};
use tracing::info;
use trackdock_core::{
    EnrichedEvent, EventSource, EventStore, MetadataStore, ProfileMutation, SessionDelta,
};
use uuid::Uuid;

use super::{
    build_owner_memberships, enrich_channel_and_ai, escape_ch_literal, existing_owner_user_ids,
    normalize_device, now_ms, parse_or_deterministic_uuid, unique_slug, value_to_f64, value_to_i64,
    value_to_u64, ImportReport, SourceClickHouse, NS_OPENPANEL,
};

#[derive(Debug, Clone)]
pub struct OpenPanelImportOptions {
    pub pg_url: String,
    pub ch_url: String,
    pub days: i64,
    pub project_filter: Option<String>,
    pub dry_run: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct OpenPanelChEventRow {
    id: String,
    name: String,
    #[serde(default)]
    sdk_name: String,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    profile_id: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    origin: String,
    #[serde(default)]
    referrer: String,
    #[serde(default)]
    referrer_type: String,
    #[serde(default)]
    revenue: Value,
    #[serde(default)]
    properties: HashMap<String, String>,
    created_at_ms: Value,
    #[serde(default)]
    country: String,
    #[serde(default)]
    region: String,
    #[serde(default)]
    city: String,
    #[serde(default)]
    os: String,
    #[serde(default)]
    browser: String,
    #[serde(default)]
    device: String,
}

#[derive(Debug, Deserialize)]
struct OpenPanelChSessionRow {
    id: String,
    #[serde(default)]
    profile_id: String,
    #[serde(default)]
    device_id: String,
    started_at_ms: Value,
    ended_at_ms: Value,
    #[serde(default)]
    duration_sec: Value,
    #[serde(default)]
    event_count: Value,
    #[serde(default)]
    screen_view_count: Value,
    #[serde(default)]
    entry_path: String,
    #[serde(default)]
    exit_path: String,
    #[serde(default)]
    referrer: String,
    #[serde(default)]
    referrer_type: String,
    #[serde(default)]
    utm_source: String,
    #[serde(default)]
    utm_medium: String,
    #[serde(default)]
    utm_campaign: String,
    #[serde(default)]
    country: String,
    #[serde(default)]
    device: String,
    #[serde(default)]
    browser: String,
    #[serde(default)]
    os: String,
}

#[derive(Debug, Deserialize)]
struct OpenPanelChProfileRow {
    profile_id: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    first_name: Option<String>,
    #[serde(default)]
    last_name: Option<String>,
    #[serde(default)]
    avatar: Option<String>,
    #[serde(default)]
    properties: HashMap<String, String>,
    #[serde(default)]
    updated_at_ms: Value,
}

#[derive(Debug, Deserialize)]
struct OpenPanelChAliasRow {
    profile_id: String,
    alias: String,
    #[serde(default)]
    created_at_ms: Value,
}

pub(crate) fn infer_openpanel_event_source(sdk_name: &str, project_type: &str) -> EventSource {
    let sdk = sdk_name.trim().to_ascii_lowercase();
    if sdk.contains("electron") || sdk.contains("tauri") || sdk.contains("desktop") {
        return EventSource::Desktop;
    }
    if sdk.contains("react-native") || sdk.contains("expo") || sdk.contains("ios") || sdk.contains("android") || sdk.contains("flutter") {
        return EventSource::Mobile;
    }
    if sdk.contains("node") || sdk.contains("python") || sdk.contains("go") || sdk.contains("server") || sdk.contains("backend") {
        return EventSource::Server;
    }
    match project_type {
        "app" => EventSource::Mobile,
        "backend" => EventSource::Server,
        _ => EventSource::Web,
    }
}

/// Converts an OpenPanel ClickHouse event row into a Trackdock `EnrichedEvent`,
/// normalizing `Map(String, String)` properties to JSON and auto-enriching AI search channels.
pub(crate) fn map_openpanel_event(
    project_id: Uuid,
    project_type: &str,
    row: OpenPanelChEventRow,
) -> EnrichedEvent {
    let utm_source = row.properties.get("utm_source").cloned().unwrap_or_default();
    let utm_medium = row.properties.get("utm_medium").cloned().unwrap_or_default();
    let utm_campaign = row
        .properties
        .get("utm_campaign")
        .cloned()
        .unwrap_or_default();
    let (channel, ai_engine) = enrich_channel_and_ai(&row.referrer, &utm_source, &row.referrer_type);

    let rev_val = value_to_f64(&row.revenue);
    let revenue = if rev_val != 0.0 { Some(rev_val) } else { None };
    let currency = revenue.map(|_| {
        row.properties
            .get("currency")
            .cloned()
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| "USD".to_string())
    });

    let mut props_map = Map::with_capacity(row.properties.len());
    for (k, v) in row.properties {
        // Parse numeric/bool property strings back when clean so P95/SUM queries work naturally.
        let parsed = if let Ok(i) = v.parse::<i64>() {
            Value::from(i)
        } else if let Ok(f) = v.parse::<f64>() {
            serde_json::Number::from_f64(f)
                .map(Value::Number)
                .unwrap_or(Value::String(v))
        } else if v == "true" {
            Value::Bool(true)
        } else if v == "false" {
            Value::Bool(false)
        } else {
            Value::String(v)
        };
        props_map.insert(k, parsed);
    }

    let profile_id = if row.profile_id.is_empty() {
        row.device_id.clone()
    } else {
        row.profile_id
    };
    let device_id = if row.device_id.is_empty() {
        profile_id.clone()
    } else {
        row.device_id
    };

    let source = infer_openpanel_event_source(&row.sdk_name, project_type);

    EnrichedEvent {
        event_id: parse_or_deterministic_uuid(NS_OPENPANEL, "event", &row.id),
        project_id,
        name: if row.name.is_empty() {
            "screen_view".to_string()
        } else {
            row.name
        },
        source,
        profile_id,
        device_id,
        session_id: row.session_id,
        created_at_ms: value_to_i64(&row.created_at_ms),
        path: row.path,
        origin: row.origin,
        referrer: row.referrer,
        channel,
        ai_engine,
        utm_source,
        utm_medium,
        utm_campaign,
        country: row.country.trim().trim_end_matches('\0').to_string(),
        region: row.region,
        city: row.city,
        asn: String::new(),
        network_provider: String::new(),
        device: normalize_device(&row.device),
        browser: row.browser,
        os: row.os,
        revenue,
        currency,
        properties: Value::Object(props_map),
    }
}

/// Converts OpenPanel's `clients.secret` (`<salt>.<hex>`) into Trackdock's compatible
/// `openpanel_scrypt:<salt>.<hex>` format so existing SDK secrets keep working without rotation.
pub(crate) fn wrap_openpanel_secret(raw_secret: Option<String>) -> String {
    match raw_secret.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(s) if s.contains('.') => format!("openpanel_scrypt:{s}"),
        _ => String::new(),
    }
}

pub(crate) fn map_openpanel_client_mode(raw_type: &str) -> &'static str {
    match raw_type.trim().to_ascii_lowercase().as_str() {
        "read" => "read",
        "root" => "root",
        _ => "write",
    }
}

pub(crate) fn map_openpanel_project_type(types: &[String]) -> &'static str {
    if types.iter().any(|t| t.eq_ignore_ascii_case("mobile") || t.eq_ignore_ascii_case("app")) {
        "app"
    } else if types.iter().any(|t| t.eq_ignore_ascii_case("api") || t.eq_ignore_ascii_case("backend")) {
        "backend"
    } else {
        "web"
    }
}

pub async fn import_openpanel(
    meta: &Arc<dyn MetadataStore>,
    events_store: &Arc<dyn EventStore>,
    opts: &OpenPanelImportOptions,
) -> Result<ImportReport> {
    let pg = PgPool::connect(&opts.pg_url).await?;
    let ch = SourceClickHouse::from_url(&opts.ch_url, "openpanel")?;
    let now = now_ms();

    // 1. Read organizations from OpenPanel PG
    let org_rows = sqlx::query(
        r#"SELECT id, name FROM organizations WHERE "deleteAt" IS NULL ORDER BY "createdAt" ASC"#,
    )
    .fetch_all(&pg)
    .await?;

    let mut org_id_map: HashMap<String, Uuid> = HashMap::new();
    let mut used_org_slugs: HashSet<String> = HashSet::new();
    let mut org_models: Vec<Value> = Vec::new();
    for r in &org_rows {
        let src_id: String = r.get("id");
        let name: String = r.get("name");
        let td_org_id = parse_or_deterministic_uuid(NS_OPENPANEL, "org", &src_id);
        let slug = unique_slug(&name, "org", &src_id, &mut used_org_slugs);
        org_id_map.insert(src_id, td_org_id);
        org_models.push(json!({
            "id": td_org_id,
            "name": name,
            "slug": slug,
            "plan": "self_hosted",
            "created_at": now,
            "updated_at": now,
        }));
    }

    // 2. Read projects from OpenPanel PG
    let proj_rows = sqlx::query(
        r#"SELECT id, name, "organizationId" AS org_id, COALESCE(domain, '') AS domain,
                  COALESCE(cors, ARRAY[]::text[]) AS cors,
                  COALESCE(types::text[], ARRAY[]::text[]) AS types
           FROM projects
           WHERE "deleteAt" IS NULL
           ORDER BY "createdAt" ASC"#,
    )
    .fetch_all(&pg)
    .await?;

    let mut proj_id_map: HashMap<String, Uuid> = HashMap::new();
    let mut proj_type_map: HashMap<String, &'static str> = HashMap::new();
    let mut proj_cors_map: HashMap<String, Vec<String>> = HashMap::new();
    let mut used_proj_slugs: HashSet<String> = HashSet::new();
    let mut proj_models: Vec<Value> = Vec::new();
    let mut imported_org_ids: HashSet<Uuid> = HashSet::new();

    for r in &proj_rows {
        let src_proj_id: String = r.get("id");
        if let Some(ref filter) = opts.project_filter {
            if src_proj_id != *filter {
                continue;
            }
        }
        let name: String = r.get("name");
        let src_org_id: String = r.get("org_id");
        let domain: String = r.get("domain");
        let cors: Vec<String> = r.get("cors");
        let types: Vec<String> = r.get("types");
        let ptype = map_openpanel_project_type(&types);

        let td_org_id = *org_id_map
            .entry(src_org_id.clone())
            .or_insert_with(|| parse_or_deterministic_uuid(NS_OPENPANEL, "org", &src_org_id));
        imported_org_ids.insert(td_org_id);

        let td_proj_id = parse_or_deterministic_uuid(NS_OPENPANEL, "project", &src_proj_id);
        let slug = unique_slug(&name, "project", &src_proj_id, &mut used_proj_slugs);
        proj_id_map.insert(src_proj_id.clone(), td_proj_id);
        proj_type_map.insert(src_proj_id.clone(), ptype);
        proj_cors_map.insert(src_proj_id, cors.clone());
        proj_models.push(json!({
            "id": td_proj_id,
            "org_id": td_org_id,
            "slug": slug,
            "name": name,
            "project_type": ptype,
            "domain": domain,
            "cors_origins": cors,
            "retention_days": 365,
            "settings": {},
            "created_at": now,
            "updated_at": now,
        }));
    }

    // Filter org_models down to orgs that have imported projects when --project is specified
    if opts.project_filter.is_some() {
        org_models.retain(|o| {
            o.get("id")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .map(|id| imported_org_ids.contains(&id))
                .unwrap_or(false)
        });
    }

    // 3. Read clients from OpenPanel PG, preserving exact client_id UUID & scrypt secret hash
    let client_rows = sqlx::query(
        r#"SELECT id::text AS id, name, secret, type::text AS ctype, "projectId" AS project_id
           FROM clients
           WHERE "projectId" IS NOT NULL"#,
    )
    .fetch_all(&pg)
    .await?;

    let mut client_models: Vec<Value> = Vec::new();
    for r in &client_rows {
        let src_proj_id: String = r.get("project_id");
        let Some(&td_proj_id) = proj_id_map.get(&src_proj_id) else {
            continue;
        };
        let src_client_id: String = r.get("id");
        let name: String = r.get("name");
        let secret: Option<String> = r.get("secret");
        let ctype: String = r.get("ctype");
        let rec_id = parse_or_deterministic_uuid(NS_OPENPANEL, "client", &src_client_id);
        let cors = proj_cors_map.get(&src_proj_id).cloned().unwrap_or_default();

        client_models.push(json!({
            "id": rec_id,
            "project_id": td_proj_id,
            "name": name,
            "client_id": src_client_id,
            "secret_hash": wrap_openpanel_secret(secret),
            "mode": map_openpanel_client_mode(&ctype),
            "cors_origins": cors,
            "revoked_at": Value::Null,
            "created_at": now,
        }));
    }

    // 4. Read dashboards from OpenPanel PG (best-effort; table exists in OpenPanel v2.x)
    let mut dashboard_models: Vec<Value> = Vec::new();
    if let Ok(dash_rows) = sqlx::query(
        r#"SELECT id, name, COALESCE("projectId", '') AS project_id FROM dashboards"#,
    )
    .fetch_all(&pg)
    .await
    {
        for r in &dash_rows {
            let src_proj_id: String = r.get("project_id");
            let Some(&td_proj_id) = proj_id_map.get(&src_proj_id) else {
                continue;
            };
            let src_dash_id: String = r.get("id");
            let name: String = r.get("name");
            dashboard_models.push(json!({
                "id": parse_or_deterministic_uuid(NS_OPENPANEL, "dashboard", &src_dash_id),
                "project_id": td_proj_id,
                "name": name,
                "description": "Imported from OpenPanel",
                "layout": [],
                "is_default": false,
                "created_at": now,
                "updated_at": now,
            }));
        }
    }

    let mut report = ImportReport {
        source: "openpanel",
        organizations: org_models.len(),
        projects: proj_models.len(),
        clients: client_models.len(),
        dashboards: dashboard_models.len(),
        ..Default::default()
    };

    if opts.dry_run {
        info!(
            organizations = report.organizations,
            projects = report.projects,
            clients = report.clients,
            dashboards = report.dashboards,
            days = opts.days,
            "OpenPanel import dry-run plan ready (no data written)"
        );
        return Ok(report);
    }

    // Persist metadata idempotently and link imported orgs to existing Trackdock Owner(s)
    let owner_ids = existing_owner_user_ids(meta).await;
    let org_uuids: Vec<Uuid> = org_models
        .iter()
        .filter_map(|o| o.get("id").and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok()))
        .collect();
    let memberships = build_owner_memberships(&org_uuids, &owner_ids, now);

    let snapshot = json!({
        "organizations": org_models,
        "org_members": memberships,
        "projects": proj_models,
        "clients": client_models,
        "dashboards": dashboard_models,
    });
    meta.import_metadata_snapshot(&snapshot).await?;

    // 5. Stream ClickHouse events, sessions FINAL, profiles FINAL, and profile_aliases per project
    let cutoff_ms = Utc::now().timestamp_millis() - opts.days.max(1) * 86_400_000;
    let has_sessions = ch.table_exists("sessions").await.unwrap_or(false);
    let has_profiles = ch.table_exists("profiles").await.unwrap_or(false);
    let has_aliases = ch.table_exists("profile_aliases").await.unwrap_or(false);

    for (src_proj_id, td_proj_id) in &proj_id_map {
        let pid_esc = escape_ch_literal(src_proj_id);
        let ptype = proj_type_map.get(src_proj_id).copied().unwrap_or("web");

        // 5a. Events keyset pagination by (created_at_ms ASC, id ASC)
        let mut cursor_ts = cutoff_ms - 1;
        let mut cursor_id = String::new();
        loop {
            let cursor_clause = if cursor_id.is_empty() {
                format!("toUnixTimestamp64Milli(created_at) >= {cutoff_ms}")
            } else {
                let cid_esc = escape_ch_literal(&cursor_id);
                format!(
                    "(toUnixTimestamp64Milli(created_at) > {cursor_ts} \
                      OR (toUnixTimestamp64Milli(created_at) = {cursor_ts} AND toString(id) > '{cid_esc}'))"
                )
            };
            let rows = ch
                .query_ndjson::<OpenPanelChEventRow>(&format!(
                    "SELECT toString(id) AS id, name, sdk_name, device_id, profile_id, session_id, \
                            path, origin, referrer, referrer_type, revenue, properties, \
                            toUnixTimestamp64Milli(created_at) AS created_at_ms, \
                            toString(country) AS country, region, city, os, browser, device \
                     FROM events \
                     WHERE project_id = '{pid_esc}' AND {cursor_clause} \
                     ORDER BY created_at_ms ASC, id ASC LIMIT 1000"
                ))
                .await?;
            if rows.is_empty() {
                break;
            }
            if let Some(last) = rows.last() {
                cursor_ts = value_to_i64(&last.created_at_ms);
                cursor_id = last.id.clone();
            }
            let batch: Vec<EnrichedEvent> = rows
                .into_iter()
                .map(|r| map_openpanel_event(*td_proj_id, ptype, r))
                .collect();
            events_store.insert_events(&batch, true).await?;
            report.events += batch.len() as u64;
        }

        // 5b. Sessions FINAL (collapses VersionedCollapsingMergeTree)
        if has_sessions {
            let mut s_offset = 0u64;
            loop {
                let rows = ch
                    .query_ndjson::<OpenPanelChSessionRow>(&format!(
                        "SELECT id, profile_id, device_id, \
                                toUnixTimestamp64Milli(created_at) AS started_at_ms, \
                                toUnixTimestamp64Milli(ended_at) AS ended_at_ms, \
                                duration AS duration_sec, event_count, screen_view_count, \
                                entry_path, exit_path, referrer, referrer_type, \
                                utm_source, utm_medium, utm_campaign, \
                                toString(country) AS country, device, browser, os \
                         FROM sessions FINAL \
                         WHERE project_id = '{pid_esc}' AND toUnixTimestamp64Milli(created_at) >= {cutoff_ms} \
                         ORDER BY started_at_ms ASC, id ASC LIMIT 1000 OFFSET {s_offset}"
                    ))
                    .await?;
                if rows.is_empty() {
                    break;
                }
                let batch_len = rows.len() as u64;
                let deltas: Vec<SessionDelta> = rows
                    .into_iter()
                    .map(|r| {
                        let started = value_to_i64(&r.started_at_ms);
                        let ended = value_to_i64(&r.ended_at_ms).max(started);
                        let dur_ms = value_to_u64(&r.duration_sec).saturating_mul(1000);
                        let (channel, ai_engine) =
                            enrich_channel_and_ai(&r.referrer, &r.utm_source, &r.referrer_type);
                        SessionDelta {
                            project_id: *td_proj_id,
                            session_id: r.id,
                            profile_id: if r.profile_id.is_empty() {
                                r.device_id.clone()
                            } else {
                                r.profile_id
                            },
                            device_id: r.device_id,
                            started_at_ms: started,
                            ended_at_ms: ended,
                            duration_ms: if dur_ms > 0 {
                                dur_ms
                            } else {
                                (ended - started).max(0) as u64
                            },
                            event_count: value_to_u64(&r.event_count).max(1) as u32,
                            pageview_count: value_to_u64(&r.screen_view_count) as u32,
                            entry_path: r.entry_path,
                            exit_path: r.exit_path,
                            referrer: r.referrer,
                            channel,
                            ai_engine,
                            utm_source: r.utm_source,
                            utm_medium: r.utm_medium,
                            utm_campaign: r.utm_campaign,
                            country: r.country.trim().trim_end_matches('\0').to_string(),
                            device: normalize_device(&r.device),
                            browser: r.browser,
                            os: r.os,
                            updated_at_ms: ended,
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

        // 5c. Profiles (OpenPanel v2.3.0 schema uses `id` + `last_seen_at`; older builds may use `profile_id` + `updated_at`)
        if has_profiles {
            let mut p_offset = 0u64;
            loop {
                let q_v23 = format!(
                    "SELECT id AS profile_id, email, first_name, last_name, avatar, properties, \
                            toUnixTimestamp64Milli(last_seen_at) AS updated_at_ms \
                     FROM profiles FINAL \
                     WHERE project_id = '{pid_esc}' \
                     ORDER BY id ASC LIMIT 500 OFFSET {p_offset}"
                );
                let rows = match ch.query_ndjson::<OpenPanelChProfileRow>(&q_v23).await {
                    Ok(r) => r,
                    Err(_) => {
                        let q_legacy = format!(
                            "SELECT profile_id, email, first_name, last_name, avatar, properties, \
                                    toUnixTimestamp64Milli(updated_at) AS updated_at_ms \
                             FROM profiles FINAL \
                             WHERE project_id = '{pid_esc}' \
                             ORDER BY profile_id ASC LIMIT 500 OFFSET {p_offset}"
                        );
                        match ch.query_ndjson::<OpenPanelChProfileRow>(&q_legacy).await {
                            Ok(r) => r,
                            Err(_) => break,
                        }
                    }
                };
                if rows.is_empty() {
                    break;
                }
                let batch_len = rows.len() as u64;
                let muts: Vec<ProfileMutation> = rows
                    .into_iter()
                    .filter(|r| !r.profile_id.is_empty())
                    .map(|r| {
                        let props = Value::Object(
                            r.properties
                                .into_iter()
                                .map(|(k, v)| (k, Value::String(v)))
                                .collect(),
                        );
                        ProfileMutation::Identify {
                            project_id: *td_proj_id,
                            profile_id: r.profile_id,
                            device_id: None,
                            email: r.email.filter(|s| !s.is_empty()),
                            first_name: r.first_name.filter(|s| !s.is_empty()),
                            last_name: r.last_name.filter(|s| !s.is_empty()),
                            avatar: r.avatar.filter(|s| !s.is_empty()),
                            properties: props,
                            seen_at_ms: value_to_i64(&r.updated_at_ms).max(1),
                        }
                    })
                    .collect();
                if !muts.is_empty() {
                    events_store.apply_profile_mutations(&muts).await?;
                    report.profiles += muts.len() as u64;
                }
                if batch_len < 500 {
                    break;
                }
                p_offset += batch_len;
            }
        }

        // 5d. Profile aliases (preserves anonymous device_id -> identified profile_id stitching)
        if has_aliases {
            let mut a_offset = 0u64;
            loop {
                let rows = ch
                    .query_ndjson::<OpenPanelChAliasRow>(&format!(
                        "SELECT profile_id, alias, toUnixTimestamp(created_at) * 1000 AS created_at_ms \
                         FROM profile_aliases \
                         WHERE project_id = '{pid_esc}' \
                         ORDER BY profile_id ASC, alias ASC LIMIT 500 OFFSET {a_offset}"
                    ))
                    .await;
                let Ok(rows) = rows else {
                    break;
                };
                if rows.is_empty() {
                    break;
                }
                let batch_len = rows.len() as u64;
                let muts: Vec<ProfileMutation> = rows
                    .into_iter()
                    .filter(|r| !r.profile_id.is_empty() && !r.alias.is_empty() && r.profile_id != r.alias)
                    .map(|r| ProfileMutation::Alias {
                        project_id: *td_proj_id,
                        device_id: r.alias,
                        profile_id: r.profile_id,
                        updated_at_ms: value_to_i64(&r.created_at_ms).max(1),
                    })
                    .collect();
                if !muts.is_empty() {
                    events_store.apply_profile_mutations(&muts).await?;
                }
                if batch_len < 500 {
                    break;
                }
                a_offset += batch_len;
            }
        }
    }

    info!(
        source = report.source,
        organizations = report.organizations,
        projects = report.projects,
        clients = report.clients,
        dashboards = report.dashboards,
        events = report.events,
        sessions = report.sessions,
        profiles = report.profiles,
        "completed OpenPanel migration into Trackdock"
    );
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use trackdock_ingest::verify_secret;

    #[test]
    fn maps_openpanel_event_properties_revenue_and_ai_channel() {
        let mut props = HashMap::new();
        props.insert("plan".into(), "pro".into());
        props.insert("latency_ms".into(), "42".into());
        props.insert("beta".into(), "true".into());
        let row = OpenPanelChEventRow {
            id: "11111111-1111-4111-8111-111111111111".into(),
            name: "purchase".into(),
            sdk_name: "@openpanel/sdk".into(),
            device_id: "dev_1".into(),
            profile_id: "usr_1".into(),
            session_id: "sess_1".into(),
            path: "/checkout".into(),
            origin: "https://example.test".into(),
            referrer: "https://perplexity.ai/search?q=analytics".into(),
            referrer_type: "referral".into(),
            revenue: json!(99),
            properties: props,
            created_at_ms: json!(1_760_000_000_000i64),
            country: "US\0".into(),
            region: "CA".into(),
            city: "SF".into(),
            os: "macOS".into(),
            browser: "Chrome".into(),
            device: "Desktop".into(),
        };

        let pid = Uuid::now_v7();
        let ev = map_openpanel_event(pid, "web", row);
        assert_eq!(ev.project_id, pid);
        assert_eq!(ev.source, EventSource::Web);
        assert_eq!(infer_openpanel_event_source("@openpanel/react-native", "web"), EventSource::Mobile);
        assert_eq!(infer_openpanel_event_source("@openpanel/node", "web"), EventSource::Server);
        assert_eq!(ev.event_id.to_string(), "11111111-1111-4111-8111-111111111111");
        assert_eq!(ev.channel, "ai_search");
        assert_eq!(ev.ai_engine, "perplexity");
        assert_eq!(ev.country, "US");
        assert_eq!(ev.device, "desktop");
        assert_eq!(ev.revenue, Some(99.0));
        assert_eq!(ev.currency.as_deref(), Some("USD"));
        assert_eq!(ev.properties["plan"], "pro");
        assert_eq!(ev.properties["latency_ms"], 42);
        assert_eq!(ev.properties["beta"], true);
    }

    #[test]
    fn wrapped_openpanel_scrypt_secret_passes_trackdock_verify_secret() {
        let wrapped = wrap_openpanel_secret(Some(
            "0123456789abcdef0123456789abcdef.0ec025b84ba378f8f5c6e9fe8d6acdd000f81f6da6847f1eb9a2a0deb34e3133".into(),
        ));
        assert!(wrapped.starts_with("openpanel_scrypt:"));
        assert!(verify_secret("sec_bench_root_1234567890", &wrapped));
        assert!(!verify_secret("wrong", &wrapped));
    }
}
