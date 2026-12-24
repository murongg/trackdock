//! Normalize OpenPanel wire fields before the native validation and ingestion path.
use std::time::Duration;

use axum::http::HeaderMap;
use chrono::DateTime;
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use trackdock_core::{TrackdockError, TrackdockResult};
use trackdock_ingest::{sanitize_properties, webhook::currency_unit, IncomingEventEnvelope};
use uuid::Uuid;

use crate::routes_platform::{store_replay, IncomingReplaySegment};
use crate::{ApiError, AppState};

fn invalid(reason: &str) -> TrackdockError {
    TrackdockError::InvalidInput(format!("OpenPanel: {reason}"))
}

fn text<'a>(value: &'a Value, key: &str) -> TrackdockResult<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 256)
        .ok_or_else(|| invalid(key))
}

fn timestamp(value: &Value) -> TrackdockResult<i64> {
    if let Some(ms) = value.as_i64() {
        return Ok(ms);
    }
    DateTime::parse_from_rfc3339(value.as_str().unwrap_or_default())
        .map(|t| t.timestamp_millis())
        .map_err(|_| invalid("invalid timestamp"))
}

fn page(payload: &mut Value, raw: &str) -> TrackdockResult<()> {
    let relative = !raw.starts_with("http://") && !raw.starts_with("https://");
    let url = if relative {
        Url::parse("https://relative.invalid/").unwrap().join(raw)
    } else {
        Url::parse(raw)
    }
    .map_err(|_| invalid("invalid page URL"))?;
    if payload["path"].is_null() {
        payload["path"] = json!(url.path());
    }
    if !relative && payload["origin"].is_null() {
        payload["origin"] = json!(url.origin().ascii_serialization());
    }
    let mut fallback = None;
    for (key, value) in url.query_pairs().filter(|(_, value)| !value.is_empty()) {
        let field = match key.as_ref() {
            "ref" | "utm_referrer" => {
                if fallback.is_none() || key == "ref" {
                    fallback = Some(value);
                }
                continue;
            }
            "utm_source" => "utmSource",
            "utm_medium" => "utmMedium",
            "utm_campaign" => "utmCampaign",
            "utm_term" => "utmTerm",
            "utm_content" => "utmContent",
            _ => continue,
        };
        if payload[field].is_null() {
            payload[field] = json!(value);
        }
    }
    if payload["utmSource"].is_null() {
        if let Some(source) = fallback {
            payload["utmSource"] = json!(source);
        }
    }
    Ok(())
}

fn ai(payload: &mut Value, props: &mut Map<String, Value>) -> TrackdockResult<()> {
    let kind = text(payload, "kind")?;
    text(payload, "traceId")?;
    if !matches!(kind, "generation" | "trace" | "span" | "embedding") {
        return Err(invalid("unknown AI kind"));
    }
    if !payload["usage"].is_null() && !payload["usage"].is_object() {
        return Err(invalid("usage"));
    }
    // Keep a metadata allowlist. Prompts, responses, tools and raw error messages may contain PII.
    for (src, dest) in [
        ("kind", "kind"),
        ("traceId", "trace_id"),
        ("spanId", "span_id"),
        ("parentId", "parent_id"),
        ("conversationId", "conversation_id"),
        ("name", "name"),
        ("model", "model"),
        ("provider", "provider"),
        ("stopReason", "stop_reason"),
    ] {
        if !payload[src].is_null() {
            props.insert(dest.into(), json!(text(payload, src)?));
        }
    }
    if let Some(stream) = payload["stream"].as_bool() {
        props.insert("stream".into(), json!(stream));
    }
    for (src, dest) in [
        ("latencyMs", "latency_ms"),
        ("timeToFirstTokenMs", "time_to_first_token_ms"),
        ("cost", "cost_usd"),
    ] {
        if !payload[src].is_null() {
            let number = payload[src]
                .as_f64()
                .filter(|v| *v >= 0.0)
                .ok_or_else(|| invalid(src))?;
            props.insert(dest.into(), json!(number));
        }
    }
    for (src, dest) in [
        ("inputTokens", "input_tokens"),
        ("outputTokens", "output_tokens"),
        ("cacheReadTokens", "cache_read_tokens"),
        ("cacheWriteTokens", "cache_write_tokens"),
        ("reasoningTokens", "reasoning_tokens"),
    ] {
        if let Some(value) = payload["usage"].get(src) {
            props.insert(
                dest.into(),
                json!(value.as_u64().ok_or_else(|| invalid("token usage"))?),
            );
        }
    }
    props.insert(
        "status".into(),
        json!(if payload["error"].is_null() {
            "ok"
        } else {
            "error"
        }),
    );
    let name = format!("$ai_{kind}");
    // The native event parser also recognizes revenue aliases in custom properties.
    props.remove("__revenue");
    props.remove("__currency");
    payload["revenue"] = Value::Null;
    payload["name"] = json!(name);
    Ok(())
}

fn replay(p: &Value) -> TrackdockResult<IncomingReplaySegment> {
    let events: Value = serde_json::from_str(p["payload"].as_str().unwrap_or_default())
        .map_err(|_| invalid("invalid replay data"))?;
    let frames = events
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or_else(|| invalid("empty replay"))?;
    if p["events_count"].as_u64() != Some(frames.len() as u64) {
        return Err(invalid("replay count mismatch"));
    }
    let seq = p["chunk_index"]
        .as_u64()
        .filter(|n| *n <= i32::MAX as u64)
        .ok_or_else(|| invalid("chunk_index"))?;
    Ok(IncomingReplaySegment {
        session_id: text(p, "sessionId")?.into(),
        profile_id: p["profileId"].as_str().unwrap_or_default().into(),
        seq: seq as u32,
        started_at_ms: Some(timestamp(&p["started_at"])?),
        ended_at_ms: Some(timestamp(&p["ended_at"])?),
        events,
    })
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(rename = "type")]
    kind: String,
    payload: Value,
}

pub enum Request {
    Events(Vec<IncomingEventEnvelope>),
    Handled(Value),
}

fn group_cache_key(project: Uuid, id: &str) -> String {
    format!("ag:{project}:{id}")
}

/// Caches `analytics_group` lookups (including misses) in `state.cache` so high-volume OpenPanel
/// `/track` traffic with `setGroup` does not execute a synchronous metadata DB query per event.
async fn lookup_cached_group(
    state: &AppState,
    project: Uuid,
    id: &str,
) -> TrackdockResult<Option<Value>> {
    const GROUP_CACHE_TTL: Duration = Duration::from_secs(60);
    let key = group_cache_key(project, id);
    if let Ok(Some(bytes)) = state.cache.get_bytes(&key).await {
        if let Ok(val) = serde_json::from_slice::<Option<Value>>(&bytes) {
            return Ok(val);
        }
    }
    let loaded = state.meta.analytics_group(project, id).await?;
    if let Ok(bytes) = serde_json::to_vec(&loaded) {
        let _ = state.cache.set_bytes(&key, bytes, GROUP_CACHE_TTL).await;
    }
    Ok(loaded)
}

pub async fn decode(
    state: &AppState,
    project: Uuid,
    headers: &HeaderMap,
    body: &[u8],
    admission: &crate::security::Admission,
) -> Result<Request, ApiError> {
    let raw: Value = serde_json::from_slice(body).map_err(|_| invalid("invalid JSON"))?;
    let events = match raw {
        Value::Array(items) => items,
        single => vec![single],
    };
    let count = events.len();
    if !(1..=100).contains(&count) {
        return Err(invalid("expected 1 to 100 items").into());
    }
    let sdk = headers
        .get("openpanel-sdk-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let version = headers
        .get("openpanel-sdk-version")
        .and_then(|v| v.to_str().ok());
    let mut normalized = Vec::with_capacity(count);
    for event in events {
        let Envelope {
            mut kind,
            payload: mut p,
        } = serde_json::from_value(event).map_err(|_| invalid("invalid envelope"))?;
        if !p.is_object() {
            return Err(invalid("invalid payload").into());
        }
        if p["profileId"].is_number() {
            p["profileId"] = json!(p["profileId"].to_string());
        }
        if matches!(kind.as_str(), "group" | "replay") && count != 1 {
            return Err(invalid("send each group or replay separately").into());
        }
        if kind == "replay" {
            let req = replay(&p)?;
            admission.policy.page(None, None, headers)?;
            admission.events(1)?;
            let start = req.started_at_ms;
            let mut result = store_replay(state, project, req, start).await?;
            result["sessionId"] = p["sessionId"].take();
            result["accepted"] = json!(1);
            return Ok(Request::Handled(result));
        }
        let mut props = match p["properties"].take() {
            Value::Null => Map::new(),
            Value::Object(props) => props,
            _ => return Err(invalid("invalid properties").into()),
        };
        match kind.as_str() {
            "group" => {
                let id = text(&p, "id")?;
                admission.policy.page(None, None, headers)?;
                admission.events(1)?;
                let mut data = json!({"name":text(&p,"name")?, "type":text(&p,"type")?,
                    "properties":sanitize_properties(Value::Object(props))});
                admission.policy.scrub(&mut data["properties"]);
                if data.to_string().len() > trackdock_ingest::MAX_EVENT_BYTES {
                    return Err(invalid("group too large").into());
                }
                state.meta.upsert_analytics_group(project, id, data.clone()).await?;
                // Refresh cache immediately so subsequent events reflect renamed group metadata.
                let key = group_cache_key(project, id);
                if let Ok(bytes) = serde_json::to_vec(&Some(data)) {
                    let _ = state
                        .cache
                        .set_bytes(&key, bytes, Duration::from_secs(60))
                        .await;
                }
                return Ok(Request::Handled(json!({"accepted":1})));
            }
            "assign_group" => {
                text(&p, "profileId")?;
                p["groups"] = p["groupIds"].take();
                if !p["groups"].is_array() {
                    return Err(invalid("groupIds").into());
                }
            }
            "ai" => {
                ai(&mut p, &mut props)?;
                kind = "track".into();
            }
            "track" => {
                text(&p, "name")?;
            }
            "alias" => {
                if p["deviceId"].is_null() {
                    p["deviceId"] = p["alias"].take();
                }
            }
            "increment" | "decrement" => {
                text(&p, "property")?;
            }
            "identify" | "revenue" => {}
            _ => return Err(invalid("unknown event type").into()),
        }
        if let Some(Value::String(path)) = props.remove("__path") {
            if !path.is_empty() {
                admission
                    .policy
                    .page(Some(&path), p["origin"].as_str(), headers)?;
                page(&mut p, &path)?;
            }
        }
        for (key, field) in [
            ("__referrer", "referrer"),
            ("__deviceId", "deviceId"),
            ("__timestamp", "timestamp"),
        ] {
            if let Some(value) = props.remove(key) {
                if p[field].is_null() {
                    p[field] = value;
                }
            }
        }
        if !p["timestamp"].is_null() {
            p["timestamp"] = json!(timestamp(&p["timestamp"])?);
        }
        if let Some(amount) = props.remove("__revenue") {
            let minor = amount.as_f64().ok_or_else(|| invalid("invalid revenue"))?;
            let currency = match p
                .get("currency")
                .or_else(|| props.get("__currency"))
                .or_else(|| props.get("currency"))
            {
                None | Some(Value::Null) => "USD".to_owned(),
                Some(Value::String(code)) if !code.trim().is_empty() => {
                    code.trim().to_ascii_uppercase()
                }
                _ => return Err(invalid("currency").into()),
            };
            p["revenue"] = json!(minor / currency_unit(&currency));
            p["currency"] = json!(currency);
            if p["name"] == "revenue" {
                kind = "revenue".into();
            }
        }
        if !p["groups"].is_null() {
            let groups: Vec<String> = serde_json::from_value(p["groups"].take())
                .map_err(|_| invalid("invalid groups"))?;
            if groups.len() > 32
                || groups
                    .iter()
                    .any(|id| id.trim().is_empty() || id.len() > 256)
            {
                return Err(invalid("invalid group IDs").into());
            }
            if let Some(id) = groups.first() {
                props.insert("group_id".into(), json!(id));
                if let Some(group) = lookup_cached_group(state, project, id).await? {
                    props.insert("group_name".into(), group["name"].clone());
                    props.insert("group_type".into(), group["type"].clone());
                }
            }
            props.insert("groups".into(), json!(groups));
        }
        if !sdk.is_empty() {
            props.insert("sdk_name".into(), json!(sdk));
            if let Some(v) = version {
                props.insert("sdk_version".into(), json!(v));
            }
            if p["source"].is_null() {
                p["source"] = match sdk {
                    "web" | "nextjs" | "vue" | "react" | "solid" | "astro" | "svelte" => {
                        json!("web")
                    }
                    "electron" | "tauri" | "desktop" => json!("desktop"),
                    "node" | "python" | "java" | "ruby" | "rust" | "go" | "express" => {
                        json!("server")
                    }
                    "react-native" | "swift" | "android" | "kotlin" | "ios" => json!("mobile"),
                    _ => Value::Null,
                };
            }
        }
        p["properties"] = Value::Object(props);
        normalized.push(IncomingEventEnvelope {
            kind,
            client_id: None,
            payload: serde_json::from_value(p).map_err(|_| invalid("invalid event fields"))?,
        });
    }
    Ok(Request::Events(normalized))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn referral_aliases_respect_campaign_priority() {
        let mut payload = json!({});
        page(&mut payload, "/?utm_referrer=synth&ref=chatgpt").unwrap();
        assert_eq!(payload["utmSource"], "chatgpt");
        let mut campaign = json!({});
        page(&mut campaign, "/?ref=chatgpt&utm_source=synth").unwrap();
        assert_eq!(campaign["utmSource"], "synth");
    }
}
