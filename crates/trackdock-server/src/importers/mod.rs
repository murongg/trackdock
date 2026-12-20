pub mod openpanel;
pub mod plausible;
pub mod umami;

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use chrono::Utc;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use trackdock_core::{slugify, MetadataStore};
use trackdock_ingest::classify_traffic;
use url::Url;
use uuid::Uuid;

/// Stable namespace UUIDs for deterministic, idempotent re-imports across platforms.
pub const NS_OPENPANEL: Uuid = Uuid::from_u128(0x7a1c_0001_4b2e_8f3d_9c1a_0000_0000_0001);
pub const NS_PLAUSIBLE: Uuid = Uuid::from_u128(0x7a1c_0002_4b2e_8f3d_9c1a_0000_0000_0002);
pub const NS_UMAMI: Uuid = Uuid::from_u128(0x7a1c_0003_4b2e_8f3d_9c1a_0000_0000_0003);

#[derive(Debug, Default, Clone)]
pub struct ImportReport {
    pub source: &'static str,
    pub organizations: usize,
    pub projects: usize,
    pub clients: usize,
    pub dashboards: usize,
    pub events: u64,
    pub sessions: u64,
    pub profiles: u64,
}

/// Deterministic UUID v5 helper so re-running an import always resolves to the exact same
/// Trackdock organization/project/event UUIDs without creating duplicates.
pub fn deterministic_uuid(ns: Uuid, kind: &str, source_id: &str) -> Uuid {
    Uuid::new_v5(&ns, format!("{kind}:{source_id}").as_bytes())
}

/// Parses an existing UUID string if valid, otherwise falls back to a deterministic UUID v5.
pub fn parse_or_deterministic_uuid(ns: Uuid, kind: &str, raw: &str) -> Uuid {
    Uuid::parse_str(raw.trim()).unwrap_or_else(|_| deterministic_uuid(ns, kind, raw))
}

/// Computes a unique, collision-free slug within the current import batch.
pub fn unique_slug(name: &str, fallback_prefix: &str, id_hint: &str, used: &mut HashSet<String>) -> String {
    let base = slugify(name, fallback_prefix);
    if used.insert(base.clone()) {
        return base;
    }
    let suffix: String = id_hint
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(6)
        .collect::<String>()
        .to_ascii_lowercase();
    let candidate = format!("{base}-{}", if suffix.is_empty() { "imp".to_string() } else { suffix });
    if used.insert(candidate.clone()) {
        return candidate;
    }
    let mut n = 2u32;
    loop {
        let next = format!("{candidate}-{n}");
        if used.insert(next.clone()) {
            return next;
        }
        n += 1;
    }
}

/// Enriches traffic channel and AI search engine using Trackdock's built-in referrer classifier,
/// falling back to the source platform's channel string when Trackdock classifies as direct/referral.
pub fn enrich_channel_and_ai(referrer: &str, utm_source: &str, source_channel: &str) -> (String, String) {
    let (ch, ai) = classify_traffic(referrer, utm_source);
    if !ai.is_empty() {
        return (ch.to_string(), ai.to_string());
    }
    if ch != "direct" {
        return (ch.to_string(), String::new());
    }
    let norm = source_channel.trim().to_ascii_lowercase();
    let mapped = match norm.as_str() {
        "" | "direct" | "none" => "direct",
        s if s.contains("search") || s == "organic" => "organic",
        s if s.contains("social") => "social",
        s if s.contains("paid") || s.contains("cpc") || s.contains("display") => "paid",
        s if s.contains("email") => "email",
        s if s.contains("referral") => "referral",
        _ => "referral",
    };
    (mapped.to_string(), String::new())
}

/// Resolves existing Owner user IDs from the target Trackdock metadata store so newly imported
/// organizations are immediately visible in the Dashboard workspace switcher.
pub async fn existing_owner_user_ids(meta: &Arc<dyn MetadataStore>) -> Vec<Uuid> {
    let Ok(snap) = meta.export_metadata_snapshot().await else {
        return Vec::new();
    };
    let mut owners: HashSet<Uuid> = HashSet::new();
    if let Some(members) = snap.get("org_members").and_then(Value::as_array) {
        for m in members {
            if m.get("role").and_then(Value::as_str) == Some("owner") {
                if let Some(uid) = m.get("user_id").and_then(Value::as_str).and_then(|s| Uuid::parse_str(s).ok()) {
                    owners.insert(uid);
                }
            }
        }
    }
    if owners.is_empty() {
        if let Some(users) = snap.get("users").and_then(Value::as_array) {
            if let Some(first_uid) = users
                .first()
                .and_then(|u| u.get("id").and_then(Value::as_str))
                .and_then(|s| Uuid::parse_str(s).ok())
            {
                owners.insert(first_uid);
            }
        }
    }
    owners.into_iter().collect()
}

pub fn build_owner_memberships(org_ids: &[Uuid], owner_user_ids: &[Uuid], now_ms: i64) -> Vec<Value> {
    let mut out = Vec::new();
    for &org_id in org_ids {
        for &user_id in owner_user_ids {
            out.push(json!({
                "org_id": org_id,
                "user_id": user_id,
                "role": "owner",
                "created_at": now_ms,
            }));
        }
    }
    out
}

/// Lightweight ClickHouse HTTP client for reading source analytics tables (`FORMAT JSONEachRow`).
#[derive(Clone)]
pub struct SourceClickHouse {
    http: reqwest::Client,
    endpoint: String,
    database: String,
    username: Option<String>,
    password: Option<String>,
}

impl SourceClickHouse {
    pub fn from_url(raw_url: &str, default_db: &str) -> Result<Self> {
        let normalized = if let Some(rest) = raw_url.strip_prefix("clickhouse://") {
            format!("http://{rest}")
        } else {
            raw_url.to_string()
        };
        let parsed = Url::parse(&normalized)
            .map_err(|e| anyhow!("invalid source ClickHouse URL '{raw_url}': {e}"))?;
        let host = parsed
            .host_str()
            .ok_or_else(|| anyhow!("source ClickHouse URL missing host"))?;
        let port = parsed.port().unwrap_or(8123);
        let endpoint = format!("{}://{host}:{port}", parsed.scheme());
        let database = parsed
            .path()
            .trim_start_matches('/')
            .split('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(default_db)
            .to_string();
        let username = if parsed.username().is_empty() {
            None
        } else {
            Some(parsed.username().to_string())
        };
        let password = parsed.password().map(ToOwned::to_owned);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()?;
        Ok(Self {
            http,
            endpoint,
            database,
            username,
            password,
        })
    }

    pub async fn query_ndjson<T: DeserializeOwned>(&self, sql: &str) -> Result<Vec<T>> {
        let mut req = self
            .http
            .post(format!("{}/", self.endpoint))
            .query(&[("database", self.database.as_str())])
            .body(format!("{sql} FORMAT JSONEachRow"));
        if let Some(ref user) = self.username {
            req = req.basic_auth(user, self.password.as_deref());
        }
        let resp = req.send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            let snippet: String = text.chars().take(400).collect();
            bail!("source ClickHouse HTTP {status}: {snippet}");
        }
        let mut rows = Vec::new();
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            rows.push(serde_json::from_str::<T>(trimmed)?);
        }
        Ok(rows)
    }

    pub async fn table_exists(&self, table: &str) -> Result<bool> {
        #[derive(serde::Deserialize)]
        struct ExistsRow {
            cnt: Value,
        }
        let escaped = escape_ch_literal(table);
        let rows = self
            .query_ndjson::<ExistsRow>(&format!(
                "SELECT count() AS cnt FROM system.tables WHERE database = currentDatabase() AND name = '{escaped}'"
            ))
            .await?;
        Ok(rows
            .first()
            .map(|r| value_to_i64(&r.cnt) > 0)
            .unwrap_or(false))
    }
}

pub fn escape_ch_literal(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\'', "\\'")
}

pub fn value_to_i64(v: &Value) -> i64 {
    match v {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0),
        Value::String(s) => s.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

pub fn value_to_u64(v: &Value) -> u64 {
    value_to_i64(v).max(0) as u64
}

pub fn value_to_f64(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn normalize_device(raw: &str) -> String {
    let d = raw.trim().to_ascii_lowercase();
    match d.as_str() {
        "desktop" | "laptop" => "desktop".to_string(),
        "mobile" | "phone" => "mobile".to_string(),
        "tablet" => "tablet".to_string(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_uuids_are_stable_and_isolated_by_namespace() {
        let a1 = deterministic_uuid(NS_OPENPANEL, "project", "proj_123");
        let a2 = deterministic_uuid(NS_OPENPANEL, "project", "proj_123");
        let b1 = deterministic_uuid(NS_PLAUSIBLE, "project", "proj_123");
        assert_eq!(a1, a2);
        assert_ne!(a1, b1);
    }

    #[test]
    fn enriches_ai_search_referrers_during_import() {
        let (ch, ai) = enrich_channel_and_ai("https://chatgpt.com/c/123", "", "referral");
        assert_eq!(ch, "ai_search");
        assert_eq!(ai, "chatgpt");

        let (ch2, ai2) = enrich_channel_and_ai("", "", "Organic Search");
        assert_eq!(ch2, "organic");
        assert!(ai2.is_empty());
    }
}
