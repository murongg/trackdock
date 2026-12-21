use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use trackdock_core::{EnrichedEvent, EventSource};
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

/// Salted BLAKE3 secret/password hashing (`v1:<hex_salt>:<hex_digest>`).
pub fn hash_secret(plain: &str) -> String {
    let salt = Uuid::now_v7().simple().to_string();
    let digest = derive_salted_hash(&salt, plain);
    format!("v1:{salt}:{digest}")
}

/// Constant-time verification against either a Trackdock `v1:<salt>:<digest>` hash
/// or a migrated OpenPanel `openpanel_scrypt:<salt>.<hex_32bytes>` hash.
pub fn verify_secret(plain: &str, stored: &str) -> bool {
    if let Some(scrypt_payload) = stored.strip_prefix("openpanel_scrypt:") {
        return verify_openpanel_scrypt(plain, scrypt_payload);
    }
    let mut parts = stored.split(':');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("v1"), Some(salt), Some(expected), None) => {
            let actual = derive_salted_hash(salt, plain);
            actual.as_bytes().ct_eq(expected.as_bytes()).into()
        }
        _ => false,
    }
}

/// Verifies migrated OpenPanel v2.x `clients.secret` values (`<salt>.<hex_key>`) derived
/// via Node.js `crypto.scrypt(secret, salt, 32)` (N=16384/log_n=14, r=8, p=1) so existing
/// OpenPanel server-side SDKs keep working without rotating secrets after migration.
fn verify_openpanel_scrypt(plain: &str, payload: &str) -> bool {
    let Some((salt, expected_hex)) = payload.split_once('.') else {
        return false;
    };
    if salt.is_empty() || expected_hex.contains('.') {
        return false;
    }
    let Ok(expected_bytes) = hex::decode(expected_hex) else {
        return false;
    };
    if expected_bytes.is_empty() || expected_bytes.len() > 64 {
        return false;
    }
    let Ok(params) = scrypt::Params::new(14, 8, 1, expected_bytes.len()) else {
        return false;
    };
    let mut derived = vec![0u8; expected_bytes.len()];
    if scrypt::scrypt(plain.as_bytes(), salt.as_bytes(), &params, &mut derived).is_err() {
        return false;
    }
    derived.as_slice().ct_eq(expected_bytes.as_slice()).into()
}

fn derive_salted_hash(salt: &str, plain: &str) -> String {
    // 2000 rounds of domain-separated BLAKE3 keeps local auth/secret checks fast in tests
    // while preventing trivial offline rainbow lookups.
    let mut state = blake3::hash(format!("trackdock:v1:{salt}:{plain}").as_bytes());
    for _ in 0..2000 {
        let mut h = blake3::Hasher::new();
        h.update(salt.as_bytes());
        h.update(state.as_bytes());
        state = h.finalize();
    }
    state.to_hex().to_string()
}

/// Verifies a `Stripe-Signature: t=<ts>,v1=<hex_sig>` header using HMAC-SHA256
/// with a ±300 second replay-protection window.
pub fn verify_stripe_signature(payload: &[u8], sig_header: &str, secret: &str) -> bool {
    verify_stripe_signature_at(payload, sig_header, secret, chrono::Utc::now().timestamp())
}

pub fn verify_stripe_signature_at(
    payload: &[u8],
    sig_header: &str,
    secret: &str,
    now_secs: i64,
) -> bool {
    const MAX_TOLERANCE_SECS: i64 = 300;
    let mut timestamp: Option<&str> = None;
    let mut v1_sigs: Vec<&str> = Vec::new();
    for part in sig_header.split(',') {
        let part = part.trim();
        if let Some(t) = part.strip_prefix("t=") {
            timestamp = Some(t);
        } else if let Some(sig) = part.strip_prefix("v1=") {
            v1_sigs.push(sig);
        }
    }
    let Some(ts) = timestamp else {
        return false;
    };
    let Ok(ts_secs) = ts.parse::<i64>() else {
        return false;
    };
    if (now_secs - ts_secs).abs() > MAX_TOLERANCE_SECS {
        return false;
    }
    if v1_sigs.is_empty() {
        return false;
    }

    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(ts.as_bytes());
    mac.update(b".");
    mac.update(payload);
    let expected = hex::encode(mac.finalize().into_bytes());

    v1_sigs
        .into_iter()
        .any(|candidate| candidate.as_bytes().ct_eq(expected.as_bytes()).into())
}

/// Verifies a Standard Webhooks signature used by Polar and Dodo Payments
/// (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`) with a ±300s replay window.
pub fn verify_standard_webhook(
    payload: &[u8],
    webhook_id: &str,
    webhook_timestamp: &str,
    webhook_signature: &str,
    secret: &str,
) -> bool {
    verify_standard_webhook_at(
        payload,
        webhook_id,
        webhook_timestamp,
        webhook_signature,
        secret,
        chrono::Utc::now().timestamp(),
    )
}

pub fn verify_standard_webhook_at(
    payload: &[u8],
    webhook_id: &str,
    webhook_timestamp: &str,
    webhook_signature: &str,
    secret: &str,
    now_secs: i64,
) -> bool {
    verify_polar_standard_webhook_at(
        payload,
        webhook_id,
        webhook_timestamp,
        webhook_signature,
        secret,
        now_secs,
    )
}

/// Verifies a Standard Webhooks signature used by Polar (`webhook-id`, `webhook-timestamp`,
/// `webhook-signature: v1,<base64>`) with a ±300 second replay-protection window.
pub fn verify_polar_standard_webhook(
    payload: &[u8],
    webhook_id: &str,
    webhook_timestamp: &str,
    webhook_signature: &str,
    secret: &str,
) -> bool {
    verify_polar_standard_webhook_at(
        payload,
        webhook_id,
        webhook_timestamp,
        webhook_signature,
        secret,
        chrono::Utc::now().timestamp(),
    )
}

pub fn verify_polar_standard_webhook_at(
    payload: &[u8],
    webhook_id: &str,
    webhook_timestamp: &str,
    webhook_signature: &str,
    secret: &str,
    now_secs: i64,
) -> bool {
    const MAX_TOLERANCE_SECS: i64 = 300;
    if webhook_id.trim().is_empty() || webhook_signature.trim().is_empty() {
        return false;
    }
    let Ok(ts_secs) = webhook_timestamp.trim().parse::<i64>() else {
        return false;
    };
    if (now_secs - ts_secs).abs() > MAX_TOLERANCE_SECS {
        return false;
    }

    // Standard Webhooks secrets are prefixed with `whsec_` (or Polar `polar_whs_`) + Base64 key.
    let raw_key = secret
        .trim()
        .strip_prefix("whsec_")
        .or_else(|| secret.trim().strip_prefix("polar_whs_"))
        .unwrap_or(secret.trim());
    let key_bytes = base64_decode(raw_key).unwrap_or_else(|| raw_key.as_bytes().to_vec());

    let Ok(mut mac) = HmacSha256::new_from_slice(&key_bytes) else {
        return false;
    };
    mac.update(webhook_id.trim().as_bytes());
    mac.update(b".");
    mac.update(webhook_timestamp.trim().as_bytes());
    mac.update(b".");
    mac.update(payload);
    let expected_b64 = base64_encode(&mac.finalize().into_bytes());

    webhook_signature
        .split_whitespace()
        .filter_map(|part| part.strip_prefix("v1,"))
        .any(|candidate| candidate.as_bytes().ct_eq(expected_b64.as_bytes()).into())
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return None;
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Some(out)
}

/// Verifies a simple HMAC-SHA256 hex webhook signature (`x-trackdock-signature` / `webhook-signature`).
pub fn verify_hmac_sha256_hex(payload: &[u8], hex_sig: &str, secret: &str) -> bool {
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload);
    let expected = hex::encode(mac.finalize().into_bytes());
    let cleaned = hex_sig.trim().strip_prefix("sha256=").unwrap_or(hex_sig.trim());
    cleaned.as_bytes().ct_eq(expected.as_bytes()).into()
}

/// Deterministic UUIDv5-like idempotent event ID derived from `(project_id, provider, external_id)`
/// so retried Stripe/Polar webhooks never double-count `$revenue`.
fn deterministic_webhook_event_id(project_id: Uuid, provider: &str, external_id: &str) -> Uuid {
    let mut h = blake3::Hasher::new();
    h.update(project_id.as_bytes());
    h.update(provider.as_bytes());
    h.update(external_id.as_bytes());
    let hash = h.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash.as_bytes()[..16]);
    Uuid::from_bytes(bytes)
}

pub fn currency_unit(currency: &str) -> f64 {
    match currency {
        "BIF" | "CLP" | "DJF" | "GNF" | "JPY" | "KMF" | "KRW" | "MGA" | "PYG" | "RWF" | "VND"
        | "VUV" | "XAF" | "XOF" | "XPF" => 1.0,
        "BHD" | "JOD" | "KWD" | "OMR" | "TND" => 1000.0,
        _ => 100.0,
    }
}

/// Maps Stripe webhook payloads (`checkout.session.completed`, `invoice.paid`, `charge.succeeded`,
/// and refund reversals `charge.refunded` / `refund.created`) into a canonical `$revenue`
/// `EnrichedEvent` with `EventSource::Webhook`. Refunds emit negative `revenue` so `SUM(revenue)`
/// reflects net revenue automatically.
pub fn parse_stripe_webhook(
    project_id: Uuid,
    payload: &Value,
    received_at_ms: i64,
) -> Option<EnrichedEvent> {
    let event_type = payload.get("type").and_then(Value::as_str)?;
    let is_refund = matches!(event_type, "charge.refunded" | "refund.created");
    if !is_refund
        && !matches!(
            event_type,
            "checkout.session.completed" | "invoice.paid" | "charge.succeeded"
        )
    {
        return None;
    }

    let obj = payload.pointer("/data/object")?;
    // For `charge.refunded`, prefer the latest incremental refund entry in `refunds.data[0]`
    // so multiple partial refunds are never double-subtracted by the cumulative `amount_refunded`,
    // and share the same `re_...` idempotency key with `refund.created`.
    let latest_refund = if event_type == "charge.refunded" {
        obj.pointer("/refunds/data/0")
    } else {
        None
    };

    let amount_cents = if is_refund {
        latest_refund
            .and_then(|r| r.get("amount"))
            .or_else(|| {
                if event_type == "refund.created" {
                    obj.get("amount")
                } else {
                    obj.get("amount_refunded").or_else(|| obj.get("amount"))
                }
            })
            .and_then(Value::as_f64)?
    } else {
        obj.get("amount_total")
            .or_else(|| obj.get("amount_paid"))
            .or_else(|| obj.get("amount"))
            .and_then(Value::as_f64)?
    };
    if amount_cents <= 0.0 {
        return None;
    }
    let currency = obj
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or("USD")
        .to_ascii_uppercase();

    let unit = currency_unit(&currency);
    let revenue = if is_refund {
        -amount_cents
    } else {
        amount_cents
    } / unit;

    let profile_id = obj
        .pointer("/metadata/profileId")
        .or_else(|| obj.pointer("/metadata/profile_id"))
        .or_else(|| obj.get("client_reference_id"))
        .or_else(|| obj.pointer("/billing_details/email"))
        .or_else(|| obj.pointer("/customer_details/email"))
        .or_else(|| obj.get("customer_email"))
        .or_else(|| obj.get("receipt_email"))
        .or_else(|| obj.get("customer"))
        .and_then(Value::as_str)
        .unwrap_or("stripe_customer")
        .to_string();

    let external_id = if event_type == "refund.created" {
        obj.get("id")
            .and_then(Value::as_str)
            .or_else(|| payload.get("id").and_then(Value::as_str))
            .unwrap_or("stripe_refund_evt")
    } else if let Some(ref_id) = latest_refund.and_then(|r| r.get("id")).and_then(Value::as_str) {
        ref_id
    } else {
        payload
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| obj.get("id").and_then(Value::as_str))
            .unwrap_or("stripe_evt")
    };

    let created_ms = payload
        .get("created")
        .and_then(Value::as_i64)
        .map(|s| s * 1000)
        .unwrap_or(received_at_ms);

    let plan = obj
        .pointer("/metadata/plan")
        .and_then(Value::as_str)
        .unwrap_or("");

    // Namespace refund IDs separately so a refund sharing a charge/order ID never collides with the original charge.
    let provider_ns = if is_refund { "stripe_refund" } else { "stripe" };

    Some(EnrichedEvent {
        event_id: deterministic_webhook_event_id(project_id, provider_ns, external_id),
        project_id,
        name: "$revenue".to_string(),
        source: EventSource::Webhook,
        profile_id: profile_id.clone(),
        device_id: profile_id,
        session_id: String::new(),
        created_at_ms: created_ms,
        path: "/webhook/stripe".to_string(),
        origin: "https://api.stripe.com".to_string(),
        referrer: String::new(),
        channel: "direct".to_string(),
        ai_engine: String::new(),
        utm_source: String::new(),
        utm_medium: String::new(),
        utm_campaign: String::new(),
        country: obj
            .pointer("/customer_details/address/country")
            .or_else(|| obj.pointer("/billing_details/address/country"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        region: String::new(),
        city: String::new(),
        asn: String::new(),
        network_provider: String::new(),
        device: String::new(),
        browser: String::new(),
        os: String::new(),
        revenue: Some(revenue),
        currency: Some(currency),
        properties: json!({
            "provider": "stripe",
            "stripe_event_type": event_type,
            "external_id": external_id,
            "plan": plan,
            "refund": is_refund,
        }),
    })
}

/// Maps Polar webhook payloads (`order.paid`, `order.created`, and `order.refunded`)
/// into a canonical `$revenue` event (negative amount on refund).
pub fn parse_polar_webhook(
    project_id: Uuid,
    payload: &Value,
    received_at_ms: i64,
) -> Option<EnrichedEvent> {
    let event_type = payload.get("type").and_then(Value::as_str)?;
    let is_refund = event_type == "order.refunded";
    if !is_refund && !matches!(event_type, "order.paid" | "order.created") {
        return None;
    }
    let data = payload.get("data")?;
    let amount_cents = if is_refund {
        data.get("refunded_amount")
            .or_else(|| data.get("amount"))
            .or_else(|| data.get("total_amount"))
            .and_then(Value::as_f64)?
    } else {
        data.get("amount")
            .or_else(|| data.get("total_amount"))
            .and_then(Value::as_f64)?
    };
    if amount_cents <= 0.0 {
        return None;
    }
    let abs_revenue = (amount_cents / 100.0 * 100.0).round() / 100.0;
    let revenue = if is_refund { -abs_revenue } else { abs_revenue };
    let currency = data
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or("USD")
        .to_ascii_uppercase();

    let profile_id = data
        .pointer("/metadata/profileId")
        .or_else(|| data.pointer("/customer/external_id"))
        .or_else(|| data.pointer("/customer/email"))
        .or_else(|| data.get("user_id"))
        .and_then(Value::as_str)
        .unwrap_or("polar_customer")
        .to_string();

    let external_id = data.get("id").and_then(Value::as_str).unwrap_or("polar_order");
    let provider_ns = if is_refund { "polar_refund" } else { "polar" };

    Some(EnrichedEvent {
        event_id: deterministic_webhook_event_id(project_id, provider_ns, external_id),
        project_id,
        name: "$revenue".to_string(),
        source: EventSource::Webhook,
        profile_id: profile_id.clone(),
        device_id: profile_id,
        session_id: String::new(),
        created_at_ms: received_at_ms,
        path: "/webhook/polar".to_string(),
        origin: "https://api.polar.sh".to_string(),
        referrer: String::new(),
        channel: "direct".to_string(),
        ai_engine: String::new(),
        utm_source: String::new(),
        utm_medium: String::new(),
        utm_campaign: String::new(),
        country: String::new(),
        region: String::new(),
        city: String::new(),
        asn: String::new(),
        network_provider: String::new(),
        device: String::new(),
        browser: String::new(),
        os: String::new(),
        revenue: Some(revenue),
        currency: Some(currency),
        properties: json!({
            "provider": "polar",
            "polar_event_type": event_type,
            "external_id": external_id,
            "refund": is_refund,
        }),
    })
}

/// Maps Dodo Payments webhook payloads (`payment.succeeded` and `refund.succeeded`)
/// into a canonical `$revenue` event (negative amount on refund) with deterministic idempotency.
pub fn parse_dodo_webhook(
    project_id: Uuid,
    payload: &Value,
    received_at_ms: i64,
) -> Option<EnrichedEvent> {
    let event_type = payload.get("type").and_then(Value::as_str)?;
    let is_refund = event_type == "refund.succeeded";
    if !is_refund && event_type != "payment.succeeded" {
        return None;
    }
    let data = payload.get("data")?;
    let amount_minor = if is_refund {
        data.get("amount").and_then(Value::as_f64)?
    } else {
        data.get("total_amount")
            .or_else(|| data.get("amount"))
            .and_then(Value::as_f64)?
    };
    if amount_minor <= 0.0 {
        return None;
    }

    let currency = data
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or("USD")
        .to_ascii_uppercase();
    let unit = currency_unit(&currency);
    let revenue = if is_refund {
        -amount_minor
    } else {
        amount_minor
    } / unit;

    let profile_id = data
        .pointer("/metadata/profileId")
        .or_else(|| data.pointer("/metadata/profile_id"))
        .or_else(|| data.pointer("/customer/metadata/profileId"))
        .or_else(|| data.pointer("/customer/metadata/profile_id"))
        .or_else(|| data.pointer("/customer/email"))
        .or_else(|| data.pointer("/customer/customer_id"))
        .and_then(Value::as_str)
        .unwrap_or("dodo_customer")
        .to_string();

    let payment_id = data
        .get("payment_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let external_id = if is_refund {
        data.get("refund_id")
            .or_else(|| data.get("id"))
            .or_else(|| data.get("payment_id"))
            .and_then(Value::as_str)
            .unwrap_or("dodo_refund_evt")
    } else {
        data.get("payment_id")
            .or_else(|| data.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("dodo_payment_evt")
    };

    let created_ms = payload
        .get("timestamp")
        .or_else(|| data.get("created_at"))
        .and_then(Value::as_str)
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(received_at_ms);

    let plan = data
        .pointer("/metadata/plan")
        .and_then(Value::as_str)
        .unwrap_or("");
    let subscription_id = data
        .get("subscription_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let country = data
        .pointer("/billing/country")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    // Namespace refund IDs separately so a refund sharing a payment_id never collides with the charge.
    let provider_ns = if is_refund { "dodo_refund" } else { "dodo" };

    Some(EnrichedEvent {
        event_id: deterministic_webhook_event_id(project_id, provider_ns, external_id),
        project_id,
        name: "$revenue".to_string(),
        source: EventSource::Webhook,
        profile_id: profile_id.clone(),
        device_id: profile_id,
        session_id: String::new(),
        created_at_ms: created_ms,
        path: "/webhook/dodo".to_string(),
        origin: "https://api.dodopayments.com".to_string(),
        referrer: String::new(),
        channel: "direct".to_string(),
        ai_engine: String::new(),
        utm_source: String::new(),
        utm_medium: String::new(),
        utm_campaign: String::new(),
        country,
        region: String::new(),
        city: String::new(),
        asn: String::new(),
        network_provider: String::new(),
        device: String::new(),
        browser: String::new(),
        os: String::new(),
        revenue: Some(revenue),
        currency: Some(currency),
        properties: json!({
            "provider": "dodo_payments",
            "dodo_event_type": event_type,
            "external_id": external_id,
            "payment_id": payment_id,
            "subscription_id": subscription_id,
            "plan": plan,
            "refund": is_refund,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_and_verifies_secrets_constant_time() {
        let h = hash_secret("td_sec_synthetic_12345");
        assert!(h.starts_with("v1:"));
        assert!(verify_secret("td_sec_synthetic_12345", &h));
        assert!(!verify_secret("wrong_secret", &h));
    }

    #[test]
    fn verifies_migrated_openpanel_scrypt_client_secrets() {
        // Test vector generated with Node's `crypto.scrypt(secret, salt, 32)` (N=16384, r=8, p=1),
        // matching OpenPanel v2.x `clients.secret` storage format (`<salt>.<hex>`).
        let stored = "openpanel_scrypt:0123456789abcdef0123456789abcdef.0ec025b84ba378f8f5c6e9fe8d6acdd000f81f6da6847f1eb9a2a0deb34e3133";
        assert!(verify_secret("sec_bench_root_1234567890", stored));
        assert!(!verify_secret("wrong_openpanel_secret", stored));
        assert!(!verify_secret("sec_bench_root_1234567890", "openpanel_scrypt:invalid_no_dot"));
    }

    #[test]
    fn verifies_stripe_hmac_signature_and_maps_revenue_event() {
        let secret = "whsec_synth_test";
        let body = json!({
            "id": "evt_synth_001",
            "type": "checkout.session.completed",
            "created": 1766200000,
            "data": {
                "object": {
                    "id": "cs_synth_001",
                    "amount_total": 4900,
                    "currency": "usd",
                    "metadata": { "profileId": "synth_buyer_1", "plan": "pro" }
                }
            }
        });
        let raw = serde_json::to_vec(&body).unwrap();
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(b"1766200000.");
        mac.update(&raw);
        let sig = format!("t=1766200000,v1={}", hex::encode(mac.finalize().into_bytes()));

        assert!(verify_stripe_signature_at(&raw, &sig, secret, 1_766_200_050));
        assert!(!verify_stripe_signature_at(&raw, &sig, secret, 1_766_201_000));
        assert!(!verify_stripe_signature_at(&raw, &sig, "wrong_secret", 1_766_200_050));

        let pid = Uuid::now_v7();
        let ev1 = parse_stripe_webhook(pid, &body, 1_766_200_000_000).expect("mapped");
        let ev2 = parse_stripe_webhook(pid, &body, 1_766_200_000_000).expect("idempotent");
        assert_eq!(ev1.event_id, ev2.event_id);
        assert_eq!(ev1.name, "$revenue");
        assert_eq!(ev1.revenue, Some(49.0));
        assert_eq!(ev1.currency.as_deref(), Some("USD"));
        assert_eq!(ev1.profile_id, "synth_buyer_1");
        assert_eq!(ev1.source, EventSource::Webhook);
    }

    #[test]
    fn maps_polar_order_paid_to_revenue_event() {
        let body = json!({
            "type": "order.paid",
            "data": {
                "id": "ord_synth_99",
                "amount": 2900,
                "currency": "usd",
                "customer": { "external_id": "synth_polar_user" }
            }
        });
        let ev = parse_polar_webhook(Uuid::now_v7(), &body, 1_766_200_000_000).expect("mapped");
        assert_eq!(ev.name, "$revenue");
        assert_eq!(ev.revenue, Some(29.0));
        assert_eq!(ev.profile_id, "synth_polar_user");
        assert_eq!(ev.properties["refund"], false);
    }

    #[test]
    fn maps_stripe_and_polar_refunds_to_negative_revenue_with_distinct_ids() {
        let pid = Uuid::now_v7();
        let stripe_refund = json!({
            "id": "evt_ref_001",
            "type": "charge.refunded",
            "created": 1766200500,
            "data": {
                "object": {
                    "id": "ch_synth_001",
                    "amount_refunded": 2500,
                    "currency": "usd",
                    "metadata": { "profileId": "synth_buyer_1", "plan": "pro" }
                }
            }
        });
        let ev = parse_stripe_webhook(pid, &stripe_refund, 1_766_200_500_000).expect("refund");
        assert_eq!(ev.name, "$revenue");
        assert_eq!(ev.revenue, Some(-25.0));
        assert_eq!(ev.properties["refund"], true);

        let polar_paid = json!({
            "type": "order.paid",
            "data": {
                "id": "ord_same_id",
                "amount": 4900,
                "currency": "usd",
                "customer": { "external_id": "synth_polar_user" }
            }
        });
        let polar_refund = json!({
            "type": "order.refunded",
            "data": {
                "id": "ord_same_id",
                "refunded_amount": 4900,
                "currency": "usd",
                "customer": { "external_id": "synth_polar_user" }
            }
        });
        let paid_ev = parse_polar_webhook(pid, &polar_paid, 1_766_200_000_000).expect("paid");
        let ref_ev = parse_polar_webhook(pid, &polar_refund, 1_766_200_500_000).expect("refund");
        assert_ne!(paid_ev.event_id, ref_ev.event_id);
        assert_eq!(ref_ev.revenue, Some(-49.0));
        assert_eq!(ref_ev.properties["refund"], true);
    }

    #[test]
    fn verifies_polar_standard_webhooks_and_deduplicates_stripe_refund_events() {
        let raw_key = b"synthetic-polar-secret-32-bytes!";
        let secret = format!("whsec_{}", base64_encode(raw_key));
        let body = br#"{"type":"order.paid","data":{"id":"ord_1","amount":1900}}"#;
        let msg_id = "msg_synth_123";
        let ts = "1766200000";

        let mut mac = HmacSha256::new_from_slice(raw_key).unwrap();
        mac.update(format!("{msg_id}.{ts}.").as_bytes());
        mac.update(body);
        let sig = format!("v1,{}", base64_encode(&mac.finalize().into_bytes()));

        assert!(verify_polar_standard_webhook_at(
            body,
            msg_id,
            ts,
            &sig,
            &secret,
            1_766_200_020
        ));
        assert!(!verify_polar_standard_webhook_at(
            body,
            msg_id,
            ts,
            &sig,
            &secret,
            1_766_200_999
        ));

        // Both `refund.created` and `charge.refunded` referencing `re_99` produce the exact same event_id
        // and incremental amount, preventing double subtraction.
        let pid = Uuid::now_v7();
        let ref_created = json!({
            "id": "evt_rc_1",
            "type": "refund.created",
            "data": { "object": { "id": "re_99", "amount": 1500, "currency": "usd" } }
        });
        let ch_refunded = json!({
            "id": "evt_cr_1",
            "type": "charge.refunded",
            "data": {
                "object": {
                    "id": "ch_1",
                    "amount_refunded": 4000,
                    "currency": "usd",
                    "refunds": { "data": [{ "id": "re_99", "amount": 1500 }] }
                }
            }
        });
        let ev_a = parse_stripe_webhook(pid, &ref_created, 1_766_200_000_000).unwrap();
        let ev_b = parse_stripe_webhook(pid, &ch_refunded, 1_766_200_000_000).unwrap();
        assert_eq!(ev_a.event_id, ev_b.event_id);
        assert_eq!(ev_a.revenue, Some(-15.0));
        assert_eq!(ev_b.revenue, Some(-15.0));
    }

    #[test]
    fn maps_dodo_payments_and_refunds_with_standard_webhook_signature() {
        let raw_key = b"synthetic-dodo-secret-32-bytes!!";
        let secret = format!("whsec_{}", base64_encode(raw_key));
        let payload = json!({
            "business_id": "bus_synth_01",
            "type": "payment.succeeded",
            "timestamp": "2026-06-06T12:30:00Z",
            "data": {
                "payment_id": "pay_synth_1001",
                "total_amount": 4900,
                "currency": "USD",
                "subscription_id": "sub_synth_42",
                "billing": { "country": "US" },
                "customer": {
                    "customer_id": "cust_synth_1",
                    "email": "buyer@example.test"
                },
                "metadata": {
                    "profileId": "synth_dodo_user",
                    "plan": "pro"
                }
            }
        });
        let raw = serde_json::to_vec(&payload).unwrap();
        let mut mac = HmacSha256::new_from_slice(raw_key).unwrap();
        mac.update(b"msg_dodo_01.1766200000.");
        mac.update(&raw);
        let sig = format!("v1,{}", base64_encode(&mac.finalize().into_bytes()));
        assert!(verify_standard_webhook_at(
            &raw,
            "msg_dodo_01",
            "1766200000",
            &sig,
            &secret,
            1_766_200_020,
        ));
        assert!(!verify_standard_webhook_at(
            &raw,
            "msg_dodo_01",
            "1766200000",
            &sig,
            &secret,
            1_766_200_900,
        ));

        let pid = Uuid::now_v7();
        let ev1 = parse_dodo_webhook(pid, &payload, 1_766_200_000_000).expect("payment mapped");
        let ev2 = parse_dodo_webhook(pid, &payload, 1_766_200_000_000).expect("idempotent");
        assert_eq!(ev1.event_id, ev2.event_id);
        assert_eq!(ev1.revenue, Some(49.0));
        assert_eq!(ev1.currency.as_deref(), Some("USD"));
        assert_eq!(ev1.profile_id, "synth_dodo_user");
        assert_eq!(ev1.country, "US");
        assert_eq!(ev1.properties["provider"], "dodo_payments");
        assert_eq!(ev1.properties["plan"], "pro");
        assert_eq!(ev1.properties["refund"], false);

        let refund_payload = json!({
            "type": "refund.succeeded",
            "timestamp": "2026-06-06T12:35:00Z",
            "data": {
                "refund_id": "ref_synth_1001",
                "payment_id": "pay_synth_1001",
                "amount": 1500,
                "currency": "USD",
                "customer": { "email": "buyer@example.test" },
                "metadata": { "profileId": "synth_dodo_user" }
            }
        });
        let ref_ev =
            parse_dodo_webhook(pid, &refund_payload, 1_766_200_500_000).expect("refund mapped");
        assert_eq!(ref_ev.revenue, Some(-15.0));
        assert_eq!(ref_ev.properties["refund"], true);
        assert_ne!(ev1.event_id, ref_ev.event_id);

        let jpy_payload = json!({
            "type": "payment.succeeded",
            "data": { "payment_id": "pay_jpy_1", "amount": 500, "currency": "JPY" }
        });
        let jpy_ev = parse_dodo_webhook(pid, &jpy_payload, 1).expect("jpy mapped");
        assert_eq!(jpy_ev.revenue, Some(500.0));

        let failed = json!({
            "type": "payment.failed",
            "data": { "payment_id": "pay_fail", "amount": 1000 }
        });
        assert!(parse_dodo_webhook(pid, &failed, 1).is_none());
    }
}

#[test]
fn stripe_zero_decimal_amounts_are_already_in_major_units() {
    let event = serde_json::json!({"type":"charge.succeeded","id":"synth_jpy","data":{"object":{"amount":500,"currency":"jpy"}}});
    assert_eq!(
        parse_stripe_webhook(Uuid::nil(), &event, 1)
            .unwrap()
            .revenue,
        Some(500.0)
    );
}
