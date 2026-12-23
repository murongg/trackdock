use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const MAX_EVENT_BYTES: usize = 64 * 1024;
pub const MAX_PROP_KEYS: usize = 64;
pub const MAX_PROP_DEPTH: usize = 3;
pub const MAX_STRING_BYTES: usize = 2048;

const SEVEN_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const FIVE_MINUTES_MS: i64 = 5 * 60 * 1000;

/// Clamps client-reported timestamps to `[received_at - 7d, received_at + 5m]`
/// so misconfigured device clocks cannot create future spikes or explode historical partitions.
pub fn clamp_timestamp_ms(client_ts_ms: Option<i64>, received_at_ms: i64) -> i64 {
    match client_ts_ms {
        Some(ts)
            if ts >= received_at_ms.saturating_sub(SEVEN_DAYS_MS)
                && ts <= received_at_ms.saturating_add(FIVE_MINUTES_MS) =>
        {
            ts
        }
        _ => received_at_ms,
    }
}

/// Bounds dynamic JSON properties (max 64 keys, max depth 3, max 2KB string values)
/// to protect ClickHouse `max_dynamic_paths` and SQLite/PG disk usage against noisy SDK payloads.
pub fn sanitize_properties(val: Value) -> Value {
    match val {
        Value::Object(map) => Value::Object(sanitize_map(map, 1)),
        _ => Value::Object(Map::new()),
    }
}

fn sanitize_map(map: Map<String, Value>, depth: usize) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in map.into_iter().take(MAX_PROP_KEYS) {
        if k.is_empty() || k.len() > 64 {
            continue;
        }
        out.insert(k, sanitize_value(v, depth));
    }
    out
}

fn sanitize_value(v: Value, depth: usize) -> Value {
    match v {
        Value::String(s) if s.len() > MAX_STRING_BYTES => {
            let mut end = MAX_STRING_BYTES;
            while !s.is_char_boundary(end) && end > 0 {
                end -= 1;
            }
            Value::String(s[..end].to_string())
        }
        Value::Object(m) => {
            if depth >= MAX_PROP_DEPTH {
                Value::String("[truncated_object]".into())
            } else {
                Value::Object(sanitize_map(m, depth + 1))
            }
        }
        Value::Array(arr) => {
            if depth >= MAX_PROP_DEPTH {
                Value::Array(Vec::new())
            } else {
                Value::Array(
                    arr.into_iter()
                        .take(32)
                        .map(|item| sanitize_value(item, depth + 1))
                        .collect(),
                )
            }
        }
        other => other,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum IncomingTrackRequest {
    Single(IncomingEventEnvelope),
    Batch(Vec<IncomingEventEnvelope>),
}

impl IncomingTrackRequest {
    pub fn into_vec(self) -> Vec<IncomingEventEnvelope> {
        match self {
            Self::Single(e) => vec![e],
            Self::Batch(v) => v,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingEventEnvelope {
    /// Optional body-level clientId for zero-preflight `navigator.sendBeacon` requests.
    pub client_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: IncomingPayload,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingPayload {
    pub event_id: Option<String>,
    pub name: Option<String>,
    pub source: Option<String>,
    pub profile_id: Option<String>,
    pub device_id: Option<String>,
    pub session_id: Option<String>,
    pub timestamp: Option<i64>,
    pub path: Option<String>,
    pub origin: Option<String>,
    pub referrer: Option<String>,
    pub utm_source: Option<String>,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
    pub utm_term: Option<String>,
    pub utm_content: Option<String>,
    pub revenue: Option<f64>,
    pub currency: Option<String>,
    pub email: Option<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub avatar: Option<String>,
    pub property: Option<String>,
    pub value: Option<f64>,
    /// Optional allowlisted browser automation/headless signals (e.g. `webdriver`) converted
    /// strictly into authoritative server-side `__bot` / `__bot_reasons` tags.
    #[serde(default)]
    pub client_signals: Vec<String>,
    #[serde(default)]
    pub properties: Value,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn clamps_future_and_ancient_timestamps() {
        let now = 1_766_000_000_000;
        assert_eq!(clamp_timestamp_ms(Some(now - 60_000), now), now - 60_000);
        assert_eq!(clamp_timestamp_ms(Some(now + 60 * 60 * 1000), now), now);
        assert_eq!(clamp_timestamp_ms(Some(now - 30 * 86_400_000), now), now);
        assert_eq!(clamp_timestamp_ms(None, now), now);
    }

    #[test]
    fn truncates_excess_property_keys_and_depth() {
        let mut obj = Map::new();
        for i in 0..80 {
            obj.insert(format!("k{i}"), json!(i));
        }
        let cleaned = sanitize_properties(Value::Object(obj));
        assert_eq!(cleaned.as_object().unwrap().len(), MAX_PROP_KEYS);

        let nested = json!({"a": {"b": {"c": {"d": 1}}}});
        let cleaned_nested = sanitize_properties(nested);
        assert_eq!(cleaned_nested["a"]["b"]["c"], json!("[truncated_object]"));
    }
}
