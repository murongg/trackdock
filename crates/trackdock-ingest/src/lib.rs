pub mod bot_suspicion;
pub mod classify;
mod crawler;
pub mod geoip;
pub mod sanitize;
pub mod ua;
pub mod webhook;

pub use bot_suspicion::{
    apply_bot_suspicion, detect_header_anomalies, evaluate_bot_suspicion,
    evaluate_bot_suspicion_with_signals, is_hosting_network, strip_bot_properties, BotSuspicion,
    BOT_CATEGORY_THRESHOLD, BOT_PROP_KEY, BOT_REASONS_PROP_KEY,
};
pub use classify::{classify_ai_crawler, classify_traffic, compute_device_id, normalize_referrer};
pub use crawler::CrawlerRanges;
pub use geoip::{
    extract_attribution_ip, extract_client_ip, extract_trusted_edge_ip, is_public_ip,
    AttributionIp, GeoIpResolver, GeoLocation,
};
pub use sanitize::{
    clamp_timestamp_ms, sanitize_properties, IncomingEventEnvelope, IncomingPayload,
    IncomingTrackRequest, MAX_EVENT_BYTES,
};
pub use ua::{
    infer_brand_from_model, parse_user_agent, parse_user_agent_detailed,
    parse_user_agent_with_hints, ParsedUserAgent,
};
pub use webhook::{
    hash_secret, parse_dodo_webhook, parse_polar_webhook, parse_stripe_webhook,
    verify_hmac_sha256_hex, verify_polar_standard_webhook, verify_polar_standard_webhook_at,
    verify_secret, verify_standard_webhook, verify_standard_webhook_at, verify_stripe_signature,
    verify_stripe_signature_at,
};
