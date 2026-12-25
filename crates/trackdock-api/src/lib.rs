mod auth;
pub mod cache;
mod geo_audit;
mod gsc;
pub mod mcp;
mod oauth;
mod openpanel;
pub mod realtime;
mod routes_admin;
mod routes_platform;
mod security;
mod widgets;

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, Extensions, HeaderMap, StatusCode, Uri};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use chrono::Utc;
use futures_core::Stream;
use rust_embed::Embed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_stream::StreamExt;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{Any, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;
use trackdock_core::{
    AiCrawlerHit, BreakdownQuery, CacheStore, ChartReportRecord, CrawlerSummaryResult,
    DashboardRecord, DateRange, EnrichedEvent, EventListQuery, EventSource, EventStore,
    FunnelQuery, FunnelResult, LiveStatsResult, MetadataStore, MetricsQuery, ProfileListPage,
    ProfileListQuery, ProfileMutation, ProfileTimelineQuery, RealtimeBroker, RetentionQuery,
    RetentionResult, SessionBreakdownQuery, TimelinePage, TrackdockConfig, TrackdockError,
    TrendQuery,
};
use trackdock_ingest::{
    clamp_timestamp_ms, classify_ai_crawler, classify_traffic, compute_device_id,
    normalize_referrer, parse_user_agent_with_hints, sanitize_properties, GeoIpResolver,
    IncomingTrackRequest, MAX_EVENT_BYTES,
};
use trackdock_worker::{ShardedIngestDispatcher, WorkerItem};
use uuid::Uuid;

pub use crate::auth::resolve_or_create_auth_secret;
use crate::auth::{
    extract_bearer_user_id, is_auth_enforced, pick_preferred_client_id, resolve_admin_project,
    resolve_client_with_scope, resolve_read_project, resolve_write_project, signing_secret,
    AccessScope,
};

#[derive(Embed)]
#[folder = "../../web/dist"]
struct WebAssets;

const TRACKER_SCRIPT_JS: &str = include_str!("../assets/td.js");
const TRACKER_OPENPANEL_COMPAT_JS: &str = include_str!("../assets/op-compat.js");

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<TrackdockConfig>,
    pub meta: Arc<dyn MetadataStore>,
    pub events: Arc<dyn EventStore>,
    pub dispatcher: ShardedIngestDispatcher,
    pub geoip: GeoIpResolver,
    pub asn: GeoIpResolver,
    pub crawler_ranges: trackdock_ingest::CrawlerRanges,
    pub cache: Arc<dyn CacheStore>,
    pub realtime: Arc<dyn RealtimeBroker>,
    pub auth_secret: String,
}

pub fn build_router(state: AppState) -> Router {
    let mut router = Router::new()
        .route("/healthz", get(healthz))
        .route("/td.js", get(serve_tracker_script))
        .route("/op1.js", get(serve_tracker_script))
        .route("/v1/bootstrap", get(bootstrap))
        // Multi-Tenant Auth, Organizations, RBAC Memberships & Invitations
        .route("/v1/auth/status", get(routes_platform::auth_status))
        .route("/v1/auth/register", post(routes_platform::auth_register))
        .route("/v1/auth/login", post(routes_platform::auth_login))
        .route("/v1/auth/oauth/{provider}/start", get(oauth::start))
        .route("/v1/auth/oauth/{provider}/callback", get(oauth::callback))
        .route("/v1/auth/oauth/exchange", post(oauth::exchange))
        // Personal Account Settings & Mutual OAuth Binding
        .route(
            "/v1/account",
            get(routes_platform::get_account).patch(routes_platform::update_account),
        )
        .route(
            "/v1/account/password",
            post(routes_platform::update_account_password),
        )
        .route("/v1/account/oauth/{provider}/link", post(oauth::start_link))
        .route("/v1/account/oauth/{provider}", delete(oauth::unlink))
        .route(
            "/v1/orgs",
            get(routes_platform::list_orgs).post(routes_platform::create_org),
        )
        .route(
            "/v1/orgs/{org_id}",
            patch(routes_platform::update_org).delete(routes_platform::delete_org),
        )
        .route(
            "/v1/orgs/{org_id}/members",
            get(routes_platform::list_org_members),
        )
        .route(
            "/v1/orgs/{org_id}/members/{user_id}",
            patch(routes_platform::update_org_member_role)
                .delete(routes_platform::remove_org_member),
        )
        .route(
            "/v1/orgs/{org_id}/invites",
            get(routes_platform::list_org_invites).post(routes_platform::create_org_invite),
        )
        .route(
            "/v1/orgs/{org_id}/invites/{invite_id}",
            delete(routes_platform::delete_org_invite),
        )
        .route(
            "/v1/invites/{token}",
            get(routes_platform::get_public_invite),
        )
        .route(
            "/v1/invites/{token}/accept",
            post(routes_platform::accept_org_invite),
        )
        // Instance Admin Console (Global Super-Admin)
        .route("/v1/admin/overview", get(routes_admin::admin_overview))
        .route("/v1/admin/orgs", get(routes_admin::admin_list_orgs))
        .route(
            "/v1/admin/orgs/{org_id}",
            patch(routes_admin::admin_update_org).delete(routes_admin::admin_delete_org),
        )
        .route("/v1/admin/users", get(routes_admin::admin_list_users))
        .route(
            "/v1/admin/users/{user_id}",
            patch(routes_admin::admin_update_user).delete(routes_admin::admin_delete_user),
        )
        .route(
            "/v1/admin/settings",
            get(routes_admin::admin_get_settings).patch(routes_admin::admin_update_settings),
        )
        // Projects & Clients (API Keys)
        .route(
            "/v1/projects",
            get(routes_platform::list_projects).post(routes_platform::create_project),
        )
        .route(
            "/v1/projects/{project_id}",
            patch(routes_platform::update_project).delete(routes_platform::delete_project),
        )
        .route(
            "/v1/projects/{project_id}/transfer",
            post(routes_platform::transfer_project),
        )
        .route(
            "/v1/clients",
            get(routes_platform::list_clients).post(routes_platform::create_client),
        )
        .route(
            "/v1/clients/{client_record_id}",
            delete(routes_platform::revoke_client).patch(routes_platform::edit_client),
        )
        .route(
            "/v1/clients/{client_record_id}/rotate",
            post(routes_platform::rotate_client),
        )
        .route("/v1/security", get(security::get).put(security::save))
        // Analytics queries
        .route("/v1/query/live", get(query_live_stats))
        .route("/v1/query/has-events", get(query_has_events))
        .route("/v1/query/metrics", post(query_metrics))
        .route("/v1/query/trends", post(query_trends))
        .route("/v1/query/breakdown", post(query_breakdown))
        .route("/v1/query/pages", post(query_pages))
        .route("/v1/query/sessions", post(query_sessions))
        .route("/v1/query/sessions/breakdown", post(query_session_breakdown))
        .route("/v1/query/events", post(query_events))
        .route("/v1/query/funnel", post(query_funnel))
        .route("/v1/query/retention", post(query_retention))
        .route("/v1/query/profiles", post(query_profiles))
        .route(
            "/v1/query/profiles/{profile_id}/timeline",
            get(query_profile_timeline),
        )
        .route("/v1/query/ai", post(routes_platform::query_ai_observability))
        // Session Replay
        .route("/v1/ingest/replay", post(routes_platform::ingest_replay))
        .route("/v1/query/replays", post(routes_platform::list_replays))
        .route(
            "/v1/query/replays/{session_id}",
            get(routes_platform::get_replay_segments),
        )
        // GDPR & Data Export
        .route("/v1/profiles/{profile_id}", delete(delete_profile))
        .route("/v1/export/events", get(export_events))
        // GEO AI Crawler telemetry & Crawl-to-Citation analytics
        .route("/v1/ingest/crawlers", post(ingest_crawlers))
        .route("/v1/geo/crawlers/summary", post(query_crawler_summary))
        .route("/v1/geo/pages", post(query_geo_pages))
        .route("/v1/geo/trends", post(query_geo_trends))
        .route("/v1/geo/pages/detail", post(query_geo_path_detail))
        .route("/v1/geo/search-engines", post(query_search_engines))
        .route("/v1/geo/audit", post(run_geo_audit))
        // Google Search Console (GSC) 1-click OAuth & SEO × GEO correlation
        .route("/v1/gsc/status", get(gsc::get_gsc_status))
        .route("/v1/gsc/oauth/start", post(gsc::start_gsc_oauth))
        .route("/v1/gsc/oauth/callback", get(gsc::gsc_oauth_callback))
        .route("/v1/gsc/sites", get(gsc::list_gsc_sites))
        .route("/v1/gsc/config", put(gsc::update_gsc_config))
        .route("/v1/gsc/connection", delete(gsc::delete_gsc_connection))
        .route("/v1/gsc/report", post(gsc::query_gsc_report))
        // Payment Revenue Webhooks (Stripe / Polar / Dodo Payments)
        .route(
            "/v1/webhooks/settings",
            get(routes_platform::list_payment_webhook_settings),
        )
        .route(
            "/v1/webhooks/settings/{provider}",
            put(routes_platform::upsert_payment_webhook_setting)
                .delete(routes_platform::delete_payment_webhook_setting),
        )
        .route("/v1/webhooks/stripe", post(routes_platform::webhook_stripe))
        .route("/v1/webhooks/polar", post(routes_platform::webhook_polar))
        .route("/v1/webhooks/dodo", post(routes_platform::webhook_dodo))
        .route(
            "/v1/webhooks/dodopayments",
            post(routes_platform::webhook_dodo),
        )
        // Custom Dashboards, Charts & Public Share Links
        .route(
            "/v1/dashboards",
            get(list_dashboards).post(create_dashboard),
        )
        .route(
            "/v1/dashboards/{dashboard_id}",
            patch(routes_platform::update_dashboard).delete(routes_platform::delete_dashboard),
        )
        .route(
            "/v1/dashboards/{dashboard_id}/charts",
            post(create_chart),
        )
        .route(
            "/v1/charts/{chart_id}",
            patch(update_chart).delete(delete_chart),
        )
        .route(
            "/v1/shares",
            get(routes_platform::list_share_links).post(routes_platform::create_share_link),
        )
        .route(
            "/v1/shares/{share_id}",
            delete(routes_platform::delete_share_link),
        )
        .route(
            "/v1/public/share/{token}",
            get(routes_platform::view_public_share),
        )
        // Embeddable Public Widgets (Realtime, Counter, Badge + SVG)
        .route("/v1/widgets", get(widgets::list_widgets))
        .route("/v1/widgets/{widget_type}", put(widgets::upsert_widget))
        .route(
            "/v1/public/widgets/{token}/counter",
            get(widgets::public_widget_counter),
        )
        .route(
            "/v1/public/widgets/{token}/badge",
            get(widgets::public_widget_badge),
        )
        .route(
            "/v1/public/widgets/{token}/realtime",
            get(widgets::public_widget_realtime),
        )
        .route(
            "/v1/public/widgets/{token}/badge.svg",
            get(widgets::public_widget_badge_svg),
        )
        // Real-Time Alerts
        .route(
            "/v1/alerts",
            get(routes_platform::list_alerts).post(routes_platform::create_alert),
        )
        .route(
            "/v1/alerts/{alert_id}",
            patch(routes_platform::update_alert).delete(routes_platform::delete_alert),
        )
        .route(
            "/v1/alerts/{alert_id}/test",
            post(routes_platform::test_alert),
        )
        // Streamable HTTP MCP Server (`/v1/mcp` + OpenPanel-compatible `/mcp` alias) & Live SSE
        .route("/v1/mcp", post(routes_platform::mcp_http))
        .route("/mcp", post(routes_platform::mcp_http))
        .route("/v1/live/stream", get(live_stream));

    // Register primary /track plus any configured anti-ad-blocker aliases (/e, /ingest, ...).
    let mut mounted_paths = state.config.ingest_paths.clone();
    if !mounted_paths.iter().any(|p| p == "/track") {
        mounted_paths.push("/track".to_string());
    }
    for path in mounted_paths {
        router = router.route(&path, post(ingest_track));
    }

    router
        .fallback(serve_spa)
        .layer(axum::Extension(security::Limiter::default()))
        .layer(CompressionLayer::new())
        .layer(RequestBodyLimitLayer::new(1024 * 1024))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods(Any)
                .allow_headers(Any),
        )
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    version: &'static str,
    topology: trackdock_core::config::TopologySummary,
}

async fn serve_tracker_script(uri: Uri) -> impl IntoResponse {
    let script = if uri.path() == "/op1.js" {
        let fallback = format!("({TRACKER_OPENPANEL_COMPAT_JS})(function () {{ {TRACKER_SCRIPT_JS} }});");
        if let Some(op) = WebAssets::get("op1.js") {
            // Keep the data-attribute and window.td entry points for existing /op1.js installations.
            std::borrow::Cow::Owned(format!(
                "{}\nif (!window.openpanel && !window.__tdOpDeferred) {{ {fallback} }}",
                String::from_utf8_lossy(&op.data),
            ))
        } else {
            std::borrow::Cow::Owned(fallback)
        }
    } else {
        std::borrow::Cow::Borrowed(TRACKER_SCRIPT_JS)
    };
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        script,
    )
}

async fn healthz(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        topology: trackdock_core::config::TopologySummary {
            cache: state.cache.backend(),
            realtime: state.realtime.backend(),
            ..state.config.topology_summary()
        },
    })
}

async fn bootstrap(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _ = state.meta.ensure_default_project().await?;
    let secret = signing_secret(&state);
    if let Some(uid) = extract_bearer_user_id(&headers, &secret) {
        let projects = state.meta.list_projects_for_user(uid).await?;
        if let Some(first) = projects.first() {
            let clients = state.meta.list_clients(first.id).await?;
            let cid = pick_preferred_client_id(&clients);
            return Ok(Json(json!({
                "auth_required": false,
                "org_id": first.org_id,
                "project_id": first.id,
                "default_client_id": cid,
            })));
        }
        return Ok(Json(json!({
            "auth_required": false,
            "default_client_id": null,
            "project_id": null,
        })));
    }

    if is_auth_enforced(&state).await? {
        let has_owner = state.meta.count_users().await? > 0;
        let settings = crate::auth::effective_instance_settings(&state).await?;
        return Ok(Json(json!({
            "auth_required": true,
            "has_owner": has_owner,
            "allow_registration": settings.allow_registration,
            "allow_invitation": settings.allow_invitation,
            "default_client_id": null,
            "project_id": null,
        })));
    }

    let client = state.meta.ensure_default_project().await?;
    Ok(Json(json!({
        "auth_required": false,
        "default_client_id": client.client_id,
        "project_id": client.project_id,
    })))
}

#[derive(Deserialize)]
struct TrackQueryParams {
    cid: Option<String>,
}

pub(crate) fn enforce_cors_origin(
    headers: &HeaderMap,
    client_origins: &[String],
    project_origins: &[String],
) -> Result<(), ApiError> {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return Ok(());
    };
    let origin = origin.trim();
    if origin.is_empty() {
        return Ok(());
    }
    let normalized = origin.trim_end_matches('/');
    let matched = [client_origins, project_origins].iter().all(|allowed| {
        allowed.is_empty()
            || allowed.iter().any(|o| {
                o.trim() == "*"
                    || o.trim()
                        .trim_end_matches('/')
                        .eq_ignore_ascii_case(normalized)
            })
    });
    if !matched {
        return Err(TrackdockError::Unauthorized(format!(
            "origin '{origin}' is not allowed by client CORS policy"
        ))
        .into());
    }
    Ok(())
}

async fn ingest_track(
    State(state): State<AppState>,
    extensions: Extensions,
    headers: HeaderMap,
    Query(query): Query<TrackQueryParams>,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    let ingest = state.dispatcher.begin_ingest().await;
    // Parse raw bytes directly so both `application/json` and `text/plain` (sendBeacon) work
    // without forcing CORS preflight OPTIONS requests.
    let is_openpanel =
        headers.contains_key("openpanel-client-id") && !headers.contains_key("trackdock-client-id");
    let native = if is_openpanel {
        None
    } else {
        let req: IncomingTrackRequest = serde_json::from_slice(&body)
            .map_err(|e| TrackdockError::InvalidInput(format!("invalid JSON payload: {e}")))?;
        let batch = req.into_vec();
        if !(1..=100).contains(&batch.len()) {
            return Err(TrackdockError::InvalidInput(
                "batch must contain between 1 and 100 events".into(),
            )
            .into());
        }
        Some(batch)
    };
    let fallback_cid = query
        .cid
        .or_else(|| native.as_ref()?.first()?.client_id.clone());

    let client =
        resolve_client_with_scope(&state, &headers, fallback_cid, AccessScope::Write).await?;
    let Some(admission) =
        security::Admission::begin(&state, &headers, &extensions, &client).await?
    else {
        return Ok((StatusCode::ACCEPTED, Json(json!({"accepted":0}))));
    };
    let project_domain = admission.project_domain.clone();
    let header_origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let default_source = match admission.project_type {
        trackdock_core::ProjectType::Web => EventSource::Web,
        trackdock_core::ProjectType::App => EventSource::Mobile,
        trackdock_core::ProjectType::Backend => EventSource::Server,
    };

    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ch_model = headers.get("sec-ch-ua-model").and_then(|v| v.to_str().ok());
    let ch_platform_version = headers
        .get("sec-ch-ua-platform-version")
        .and_then(|v| v.to_str().ok());
    let parsed_ua = parse_user_agent_with_hints(ua, ch_model, ch_platform_version);
    let (browser, os, device) = (parsed_ua.browser, parsed_ua.os, parsed_ua.device);
    // Drop known crawler/headless beacons on Web/App projects before charging event quotas or
    // writing sessions so visitor/pageview counts stay clean. Backend projects (server SDKs) and
    // the separate `/v1/ingest/crawlers` GEO endpoint remain unaffected.
    if state.config.ignore_bots
        && device == "bot"
        && admission.project_type != trackdock_core::ProjectType::Backend
    {
        return Ok((StatusCode::ACCEPTED, Json(json!({ "accepted": 0 }))));
    }
    let ip = admission.ip.to_string();
    let geo = state.geoip.lookup_str(&ip);
    let network = ip.parse().ok().and_then(|ip| state.asn.lookup_network(ip));
    let country = if admission.trust_cf_country {
        headers
            .get("cf-ipcountry")
            .or_else(|| headers.get("x-vercel-ip-country"))
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or(geo.country)
    } else {
        geo.country
    };
    let region = geo.region;
    let city = geo.city;

    let now = Utc::now();
    let received_at_ms = now.timestamp_millis();
    let daily_salt = now.format("%Y-%m-%d").to_string();
    let default_device_id = compute_device_id(&ip, ua, client.project_id, &daily_salt);

    let envelopes = match native {
        Some(events) => events,
        None => match openpanel::decode(&state, client.project_id, &headers, &body, &admission)
            .await?
        {
            openpanel::Request::Events(events) => events,
            openpanel::Request::Handled(mut result) => {
                result["deviceId"] = json!(default_device_id);
                if result["sessionId"].is_null() {
                    result["sessionId"] = json!(
                        ingest
                            .current_session(client.project_id, &default_device_id, received_at_ms)
                            .await?
                    );
                }
                return Ok((StatusCode::ACCEPTED, Json(result)));
            }
        },
    };
    let verified_sender = match headers
        .get("trackdock-client-secret")
        .or_else(|| headers.get("openpanel-client-secret"))
    {
        Some(header) if envelopes.iter().any(|env| env.payload.event_id.is_some()) => {
            let secret = header.to_str().unwrap_or_default();
            if client.secret_hash.is_empty()
                || !auth::verify_secret_cached(secret, &client.secret_hash).await
            {
                return Err(
                    TrackdockError::Unauthorized("invalid trackdock-client-secret".into()).into(),
                );
            }
            true
        }
        _ => false,
    };
    let accepted = envelopes.len();
    for env in &envelopes {
        admission.policy.page(
            env.payload.path.as_deref(),
            env.payload.origin.as_deref(),
            &headers,
        )?;
    }
    admission.events(accepted)?;
    let mut pending = Vec::with_capacity(accepted);
    let mut result = json!({ "accepted": accepted });
    for env in envelopes {
        let p = env.payload;
        if p.event_id.as_ref().is_some_and(|id| {
            id.trim().is_empty() || id.len() > 128 || !matches!(env.kind.as_str(), "track" | "revenue")
        }) {
            return Err(TrackdockError::InvalidInput(
                "eventId must contain 1–128 bytes and is only supported for track and revenue".into(),
            ).into());
        }
        let source = match p
            .source
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("mobile" | "app" | "ios" | "android") => EventSource::Mobile,
            Some("desktop" | "electron" | "tauri" | "macos" | "windows" | "linux") => {
                EventSource::Desktop
            }
            Some("server" | "backend" | "api") => EventSource::Server,
            Some("webhook") => EventSource::Webhook,
            Some("web" | "browser") => EventSource::Web,
            _ => default_source,
        };

        let explicit_device = p.device_id.as_ref().is_some_and(|s| !s.is_empty());
        let device_id = p
            .device_id
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_device_id.clone());
        let profile_id = p
            .profile_id
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| device_id.clone());
        if is_openpanel && accepted == 1 {
            result["deviceId"] = json!(device_id);
        }
        let ts = clamp_timestamp_ms(p.timestamp, received_at_ms);
        // Route events and alias/identify mutations by (project_id, device_id) so an anonymous
        // device that calls identify mid-session stays on the same worker shard and keeps its
        // lock-free 30-minute session continuous.
        let device_shard_key = format!("{}:{}", client.project_id, device_id);
        let profile_shard_key = format!("{}:{}", client.project_id, profile_id);
        let mut props = sanitize_properties(p.properties);
        // Enrichment can copy a property into a second field, e.g. model -> device_model.
        admission.policy.scrub(&mut props);

        match env.kind.as_str() {
            "identify" | "assign_group" if env.kind == "identify" || is_openpanel => {
                pending.push((
                    device_shard_key,
                    WorkerItem::Mutation(ProfileMutation::Identify {
                        project_id: client.project_id,
                        profile_id,
                        // A backend's shared IP/UA must never become a user's device alias.
                        device_id: (env.kind == "identify"
                            && (explicit_device
                                || !matches!(source, EventSource::Server | EventSource::Webhook)))
                        .then_some(device_id),
                        email: p.email,
                        first_name: p.first_name,
                        last_name: p.last_name,
                        avatar: p.avatar,
                        properties: props,
                        seen_at_ms: ts,
                    }),
                    None,
                ));
            }
            "increment" | "decrement" => {
                let metric_key = p.property.unwrap_or_else(|| "count".into());
                if admission.policy.sensitive(&metric_key) {
                    return Err(
                        TrackdockError::InvalidInput("sensitive counter property".into()).into(),
                    );
                }
                let raw = p.value.unwrap_or(1.0);
                let delta = if env.kind == "decrement" { -raw } else { raw };
                pending.push((
                    profile_shard_key,
                    WorkerItem::Mutation(ProfileMutation::Increment {
                        operation_id: Uuid::now_v7(),
                        project_id: client.project_id,
                        profile_id,
                        metric_key,
                        delta,
                        updated_at_ms: ts,
                    }),
                    None,
                ));
            }
            "alias" => {
                if !explicit_device || profile_id == device_id {
                    return Err(TrackdockError::InvalidInput(
                        "alias requires distinct device and profile IDs".into(),
                    )
                    .into());
                }
                pending.push((
                    device_shard_key,
                    WorkerItem::Mutation(ProfileMutation::Alias {
                        project_id: client.project_id,
                        device_id,
                        profile_id,
                        updated_at_ms: ts,
                    }),
                    None,
                ));
            }
            _ => {
                let mut name = if env.kind == "revenue" {
                    "$revenue".to_string()
                } else {
                    p.name.unwrap_or_else(|| "event".to_string())
                };
                truncate_utf8(&mut name, 100);
                let origin = p.origin.unwrap_or_default();
                let raw_referrer = p.referrer.unwrap_or_default();
                let referrer = normalize_referrer(
                    &raw_referrer,
                    Some(origin.as_str()),
                    header_origin.as_deref(),
                    Some(project_domain.as_str()),
                );
                let utm_source = p.utm_source.unwrap_or_default();
                let (channel, ai_engine) = classify_traffic(&referrer, &utm_source);
                if let Some(obj) = props.as_object_mut() {
                    if let Some(term) = p.utm_term.filter(|s| !s.is_empty()) {
                        obj.entry("utm_term").or_insert(Value::String(term));
                    }
                    if let Some(content) = p.utm_content.filter(|s| !s.is_empty()) {
                        obj.entry("utm_content").or_insert(Value::String(content));
                    }
                    // Populate granular device/browser/OS properties from UA + Client Hints without
                    // overwriting explicit SDK-supplied properties (or OpenPanel `brand`/`model` aliases).
                    if !parsed_ua.browser_version.is_empty() {
                        obj.entry("browser_version")
                            .or_insert_with(|| Value::String(parsed_ua.browser_version.clone()));
                    }
                    if !parsed_ua.os_version.is_empty() {
                        obj.entry("os_version")
                            .or_insert_with(|| Value::String(parsed_ua.os_version.clone()));
                    }
                    let explicit_brand = obj
                        .get("device_brand")
                        .or_else(|| obj.get("brand"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    if let Some(brand) = explicit_brand {
                        obj.entry("device_brand").or_insert(Value::String(brand));
                    } else if !parsed_ua.brand.is_empty() {
                        obj.insert("device_brand".to_string(), Value::String(parsed_ua.brand.clone()));
                    }
                    let explicit_model = obj
                        .get("device_model")
                        .or_else(|| obj.get("model"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    if let Some(model) = explicit_model {
                        obj.entry("device_model").or_insert(Value::String(model));
                    } else if !parsed_ua.model.is_empty() {
                        obj.insert("device_model".to_string(), Value::String(parsed_ua.model.clone()));
                    }
                }

                let revenue = p
                    .revenue
                    .or_else(|| props.get("__revenue").and_then(Value::as_f64));
                let currency = p
                    .currency
                    .or_else(|| {
                        props
                            .get("__currency")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    })
                    .map(|code| code.trim().to_ascii_uppercase())
                    .filter(|code| !code.is_empty());
                if currency.as_ref().is_some_and(|code| {
                    code.len() != 3 || !code.bytes().all(|b| b.is_ascii_uppercase())
                }) {
                    return Err(TrackdockError::InvalidInput(
                        "expected a three-letter currency code".into(),
                    )
                    .into());
                }
                let currency = currency.or_else(|| revenue.map(|_| "XXX".to_string()));

                // Desktop/mobile main-process SDKs often omit browser User-Agent headers; fall back
                // to explicit `os` / `runtime` properties so OS & runtime breakdowns stay populated.
                let resolved_device = if matches!(source, EventSource::Desktop) && device.is_empty() {
                    "desktop".to_string()
                } else {
                    device.to_string()
                };
                let resolved_os = if !os.is_empty() && os != "Other" {
                    os.to_string()
                } else if matches!(source, EventSource::Desktop | EventSource::Mobile) {
                    props
                        .get("os")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(32).collect())
                        .unwrap_or_else(|| os.to_string())
                } else {
                    os.to_string()
                };
                let resolved_browser = if !browser.is_empty() && browser != "Other" {
                    browser.to_string()
                } else if matches!(source, EventSource::Desktop) {
                    props
                        .get("runtime")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(32).collect())
                        .unwrap_or_else(|| browser.to_string())
                } else {
                    browser.to_string()
                };

                if let Some(map) = props.as_object_mut() {
                    map.retain(|key, _| !admission.policy.sensitive(key));
                }
                // Server and webhook requests originate from the sender's infrastructure.
                let (asn, network_provider) = match source {
                    EventSource::Server | EventSource::Webhook => Default::default(),
                    _ => network.clone().unwrap_or_default(),
                };
                // Always strip client-supplied `__bot*` keys; only annotate non-server browser/app
                // events using multi-category (datacenter ASN + header anomaly + client automation) suspicion.
                trackdock_ingest::strip_bot_properties(&mut props);
                if !verified_sender && !matches!(source, EventSource::Server | EventSource::Webhook)
                {
                    let suspicion = trackdock_ingest::evaluate_bot_suspicion_with_signals(
                        &asn,
                        &network_provider,
                        |k| headers.get(k)?.to_str().ok(),
                        &p.client_signals,
                    );
                    trackdock_ingest::apply_bot_suspicion(&mut props, &suspicion);
                }
                let receipt = p.event_id.as_deref().map(|id| {
                    // A payload's `source` can be set by the browser, so only the verified header changes scope.
                    let hash = blake3::Hasher::new()
                        .update(b"trackdock:receipt:")
                        .update(client.project_id.as_bytes())
                        .update(&[u8::from(verified_sender)])
                        .update(&(name.len() as u32).to_le_bytes())
                        .update(name.as_bytes())
                        .update(id.as_bytes())
                        .finalize();
                    Uuid::from_bytes(*hash.as_bytes().first_chunk::<16>().unwrap())
                });
                let event = EnrichedEvent {
                    event_id: Uuid::now_v7(),
                    project_id: client.project_id,
                    name,
                    source,
                    profile_id,
                    device_id,
                    session_id: p.session_id.unwrap_or_default(),
                    created_at_ms: ts,
                    path: p.path.unwrap_or_default(),
                    origin,
                    referrer,
                    channel: channel.to_string(),
                    ai_engine: ai_engine.to_string(),
                    utm_source,
                    utm_medium: p.utm_medium.unwrap_or_default(),
                    utm_campaign: p.utm_campaign.unwrap_or_default(),
                    country: country.clone(),
                    region: region.clone(),
                    city: city.clone(),
                    asn,
                    network_provider,
                    device: resolved_device,
                    browser: resolved_browser,
                    os: resolved_os,
                    revenue,
                    currency,
                    properties: props,
                };

                if serde_json::to_vec(&event).map(|b| b.len()).unwrap_or(0) > MAX_EVENT_BYTES {
                    return Err(TrackdockError::InvalidInput("single event exceeds 64KB limit".into()).into());
                }

                pending.push((device_shard_key, WorkerItem::Event(event), receipt));
            }
        }
    }
    // Validate the whole request before committing any prefix to the WAL.
    let mut duplicates = 0;
    for (key, item, receipt) in pending {
        match (item, receipt) {
            (WorkerItem::Event(mut event), Some(receipt_id)) => {
                let Some(claim) = state
                    .meta
                    .claim_event_id(client.project_id, receipt_id, event.created_at_ms)
                    .await?
                else {
                    duplicates += 1;
                    continue;
                };
                event.created_at_ms = claim.created_at_ms;
                // Reusing an expired receipt must not collide with an earlier stored event.
                let hash = blake3::Hasher::new()
                    .update(b"trackdock:event-id:")
                    .update(receipt_id.as_bytes())
                    .update(&claim.received_at_ms.to_le_bytes())
                    .finalize();
                event.event_id = Uuid::from_bytes(*hash.as_bytes().first_chunk::<16>().unwrap());
                let queued = tokio::time::timeout(
                    Duration::from_secs(5), ingest.submit(&key, WorkerItem::Event(event)),
                ).await.unwrap_or_else(|_| Err(TrackdockError::Unavailable("ingest queue is busy".into())));
                state
                    .meta
                    .finish_event_claim(client.project_id, receipt_id, claim, queued.is_ok())
                    .await?;
                queued?;
            }
            (WorkerItem::Event(event), _) if is_openpanel && accepted == 1 => {
                let session = ingest.submit_with_session(&key, event).await?;
                if !session.is_empty() {
                    result["sessionId"] = json!(session);
                }
            }
            (item, _) => {
                ingest.submit(&key, item).await?;
                if let Some(device) = result["deviceId"].as_str() {
                    result["sessionId"] = json!(
                        ingest
                            .current_session(client.project_id, device, received_at_ms)
                            .await?
                    );
                }
            }
        }
    }

    if duplicates > 0 {
        result["accepted"] = json!(accepted - duplicates);
        result["duplicates"] = json!(duplicates);
    }
    Ok((StatusCode::ACCEPTED, Json(result)))
}

async fn query_live_stats(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<LiveStatsResult>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let res = state
        .events
        .query_live_stats(project_id, Utc::now().timestamp_millis())
        .await?;
    Ok(Json(res))
}

async fn query_has_events(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    // Uncached project-wide existence check so empty-state onboarding reflects newly ingested
    // or cleared events immediately without depending on the active dashboard time window.
    let has_events = state.events.has_project_events(project_id).await?;
    Ok(Json(json!({ "has_events": has_events })))
}

async fn query_session_breakdown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<SessionBreakdownQuery>,
) -> Result<Json<trackdock_core::BreakdownResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "session_breakdown",
        q.project_id,
        &q,
        &range,
        || state.events.query_session_breakdown(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<ProfileListQuery>,
) -> Result<Json<ProfileListPage>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let res = state.events.query_profiles(&q).await?;
    Ok(Json(res))
}

async fn query_metrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<MetricsQuery>,
) -> Result<Json<trackdock_core::MetricsResult>, ApiError> {
    // Security invariant: always overwrite project_id from authenticated client credentials.
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "metrics",
        q.project_id,
        &q,
        &range,
        || state.events.query_metrics(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn resolve_bucket_range(
    state: &AppState,
    headers: &HeaderMap,
    range: &mut DateRange,
) -> Result<Uuid, ApiError> {
    let id = resolve_read_project(state, headers).await?;
    // Resolve before forming the cache key so a timezone edit cannot reuse old buckets.
    range.timezone = state
        .meta
        .get_project(id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?
        .timezone;
    Ok(id)
}

async fn query_trends(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<TrendQuery>,
) -> Result<Json<trackdock_core::TrendResult>, ApiError> {
    q.project_id = resolve_bucket_range(&state, &headers, &mut q.range).await?;
    q.bucket = q.range.effective_bucket(q.bucket);
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "trends",
        q.project_id,
        &q,
        &range,
        || state.events.query_trends(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_breakdown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<BreakdownQuery>,
) -> Result<Json<trackdock_core::BreakdownResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "breakdown",
        q.project_id,
        &q,
        &range,
        || state.events.query_breakdown(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_pages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<trackdock_core::PagesQuery>,
) -> Result<Json<trackdock_core::PagesResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "pages",
        q.project_id,
        &q,
        &range,
        || state.events.query_pages(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<EventListQuery>,
) -> Result<Json<trackdock_core::EventPage>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let res = state.events.query_events(&q).await?;
    Ok(Json(res))
}

async fn query_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<trackdock_core::SessionListQuery>,
) -> Result<Json<trackdock_core::SessionListPage>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let res = state.events.query_sessions(&q).await?;
    Ok(Json(res))
}

async fn query_funnel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<FunnelQuery>,
) -> Result<Json<FunnelResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "funnel",
        q.project_id,
        &q,
        &range,
        || state.events.query_funnel(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_retention(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<RetentionQuery>,
) -> Result<Json<RetentionResult>, ApiError> {
    q.project_id = resolve_bucket_range(&state, &headers, &mut q.range).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "retention",
        q.project_id,
        &q,
        &range,
        || state.events.query_retention(&q),
    )
    .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct TimelineQueryParams {
    include_anonymous: Option<bool>,
    limit: Option<u32>,
    cursor_ts: Option<i64>,
    cursor_id: Option<Uuid>,
}

async fn query_profile_timeline(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(profile_id): Path<String>,
    Query(params): Query<TimelineQueryParams>,
) -> Result<Json<TimelinePage>, ApiError> {
    if profile_id.trim().is_empty() {
        return Err(TrackdockError::InvalidInput("profile_id must not be empty".into()).into());
    }
    let project_id = resolve_read_project(&state, &headers).await?;
    let cursor = match (params.cursor_ts, params.cursor_id) {
        (Some(ts), Some(id)) => Some((ts, id)),
        _ => None,
    };
    let q = ProfileTimelineQuery {
        project_id,
        profile_id,
        include_anonymous_history: params.include_anonymous.unwrap_or(true),
        cursor,
        limit: params.limit.unwrap_or(50).clamp(1, 200),
    };
    let page = state.events.query_profile_timeline(&q).await?;
    Ok(Json(page))
}

async fn delete_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(profile_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    if profile_id.trim().is_empty() {
        return Err(TrackdockError::InvalidInput("profile_id must not be empty".into()).into());
    }
    let project_id = resolve_admin_project(&state, &headers).await?;
    let _guard = state
        .dispatcher
        .prepare_profile_erasure(state.events.as_ref(), project_id, &profile_id)
        .await?;
    let deleted_events = state
        .events
        .delete_profile_data(project_id, &profile_id)
        .await?;
    cache::invalidate_project_queries(&state.cache, project_id).await;
    Ok(Json(json!({
        "profile_id": profile_id,
        "deleted_events": deleted_events,
    })))
}

#[derive(Deserialize)]
struct ExportEventsParams {
    start_ms: i64,
    end_ms: i64,
    event_name: Option<String>,
    profile_id: Option<String>,
    limit: Option<u32>,
    format: Option<String>,
}

async fn export_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ExportEventsParams>,
) -> Result<Response, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let range = DateRange {
        start_ms: params.start_ms,
        end_ms: params.end_ms,
        timezone: "UTC".into(),
    };
    range.validate()?;

    let as_csv = params
        .format
        .as_deref()
        .map(|f| f.eq_ignore_ascii_case("csv"))
        .unwrap_or(false);
    let max_rows = params.limit.unwrap_or(1_000).clamp(1, 10_000) as usize;
    let mut cursor: Option<(i64, Uuid)> = None;
    let mut out = String::new();
    if as_csv {
        out.push_str("event_id,created_at_ms,name,profile_id,session_id,path,channel,ai_engine,country,browser,os,device,revenue,currency,asn,network_provider\n");
    }
    let mut emitted = 0usize;

    while emitted < max_rows {
        let remaining = (max_rows - emitted).min(200) as u32;
        let page = state
            .events
            .query_events(&EventListQuery {
                project_id,
                range: range.clone(),
                event_name: params.event_name.clone(),
                profile_id: params.profile_id.clone(),
                filters: vec![],
                cursor,
                limit: remaining,
            })
            .await?;

        if page.events.is_empty() {
            break;
        }
        for ev in &page.events {
            if as_csv {
                let row = [
                    ev.event_id.to_string(),
                    ev.created_at_ms.to_string(),
                    csv_escape(&ev.name),
                    csv_escape(&ev.profile_id),
                    csv_escape(&ev.session_id),
                    csv_escape(&ev.path),
                    csv_escape(&ev.channel),
                    csv_escape(&ev.ai_engine),
                    csv_escape(&ev.country),
                    csv_escape(&ev.browser),
                    csv_escape(&ev.os),
                    csv_escape(&ev.device),
                    ev.revenue.map(|r| format!("{r:.2}")).unwrap_or_default(),
                    csv_escape(ev.currency.as_deref().unwrap_or("")),
                    csv_escape(&ev.asn),
                    csv_escape(&ev.network_provider),
                ]
                .join(",");
                out.push_str(&row);
                out.push('\n');
            } else {
                let line = serde_json::to_string(ev)
                    .map_err(|e| TrackdockError::Internal(format!("serialize event: {e}")))?;
                out.push_str(&line);
                out.push('\n');
            }
            emitted += 1;
            if emitted >= max_rows {
                break;
            }
        }
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }

    let content_type = if as_csv {
        "text/csv; charset=utf-8"
    } else {
        "application/x-ndjson; charset=utf-8"
    };
    Ok(([(header::CONTENT_TYPE, content_type)], out).into_response())
}

fn csv_escape(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum IncomingCrawlerRequest {
    Batch(Vec<IncomingCrawlerHit>),
    Wrapped { hits: Vec<IncomingCrawlerHit> },
    Single(IncomingCrawlerHit),
}

impl IncomingCrawlerRequest {
    fn into_vec(self) -> Vec<IncomingCrawlerHit> {
        match self {
            Self::Batch(v) => v,
            Self::Wrapped { hits } => hits,
            Self::Single(h) => vec![h],
        }
    }
}

#[derive(Deserialize)]
struct IncomingCrawlerHit {
    path: String,
    #[serde(default = "default_get_method")]
    method: String,
    #[serde(default = "default_status_ok")]
    status_code: u16,
    #[serde(default)]
    latency_ms: u32,
    #[serde(default)]
    response_bytes: u32,
    #[serde(default)]
    user_agent: String,
    client_ip: Option<String>,
    bot_name: Option<String>,
    bot_category: Option<String>,
    timestamp: Option<i64>,
}

fn default_get_method() -> String {
    "GET".into()
}

fn default_status_ok() -> u16 {
    200
}

async fn ingest_crawlers(
    State(state): State<AppState>,
    extensions: Extensions,
    headers: HeaderMap,
    Query(query): Query<TrackQueryParams>,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    let ingest = state.dispatcher.begin_ingest().await;
    let req: IncomingCrawlerRequest = serde_json::from_slice(&body)
        .map_err(|e| TrackdockError::InvalidInput(format!("invalid crawler payload: {e}")))?;
    let hits = req.into_vec();
    if hits.is_empty() || hits.len() > 200 {
        return Err(TrackdockError::InvalidInput(
            "crawler batch must contain between 1 and 200 hits".into(),
        )
        .into());
    }

    let client = resolve_client_with_scope(&state, &headers, query.cid, AccessScope::Write).await?;
    let Some(admission) =
        security::Admission::begin(&state, &headers, &extensions, &client).await?
    else {
        return Ok((
            StatusCode::ACCEPTED,
            Json(json!({"accepted":0,"ignored":hits.len()})),
        ));
    };
    for hit in &hits {
        admission.policy.page(Some(&hit.path), None, &headers)?;
    }
    admission.events(hits.len())?;

    let received_at_ms = Utc::now().timestamp_millis();
    let mut accepted = 0usize;
    let mut ignored = 0usize;

    // A public write ID alone cannot attest the original peer behind a server-side reporter.
    let trusted_reporter = match (
        client.secret_hash.is_empty(),
        headers
            .get("trackdock-client-secret")
            .and_then(|v| v.to_str().ok()),
    ) {
        (false, Some(secret)) => auth::verify_secret_cached(secret, &client.secret_hash).await,
        _ => false,
    };

    for h in hits {
        let classified = classify_ai_crawler(&h.user_agent);
        let (bot_name, bot_category) = match (
            h.bot_name.filter(|s| !s.trim().is_empty()),
            h.bot_category.filter(|s| !s.trim().is_empty()),
            classified,
        ) {
            (Some(name), Some(cat), _) => (name, cat),
            (Some(name), None, Some((_, cat))) => (name, cat.to_string()),
            (Some(name), None, None) => (name, "unknown".to_string()),
            (None, _, Some((name, cat))) => (name.to_string(), cat.to_string()),
            (None, _, None) => {
                ignored += 1;
                continue;
            }
        };

        let mut path = h.path;
        truncate_utf8(&mut path, 512);
        let mut method = h.method;
        truncate_utf8(&mut method, 16);
        let mut user_agent = h.user_agent;
        truncate_utf8(&mut user_agent, 512);

        // The socket peer is the SDK server. Only use the per-hit IP, never the transport IP.
        let ip = h
            .client_ip
            .as_deref()
            .filter(|_| trusted_reporter)
            .and_then(|raw| raw.parse::<std::net::IpAddr>().ok())
            .map(|ip| ip.to_canonical());
        let network = ip.and_then(|ip| state.asn.lookup_asn(ip)).unwrap_or_default();
        let verification = match (ip, classified) {
            (Some(ip), Some((name, category))) if name == bot_name && category == bot_category => {
                state.crawler_ranges.verify(name, &user_agent, ip)
            }
            _ => Default::default(),
        };
        let shard_key = format!("{}:crawler:{}", client.project_id, bot_name);
        let hit = AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id: client.project_id,
            bot_name,
            bot_category,
            verification,
            network,
            method,
            path,
            status_code: h.status_code,
            latency_ms: h.latency_ms,
            response_bytes: h.response_bytes,
            user_agent,
            created_at_ms: clamp_timestamp_ms(h.timestamp, received_at_ms),
        };

        ingest
            .submit(&shard_key, WorkerItem::CrawlerHit(hit))
            .await?;
        accepted += 1;
    }

    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "accepted": accepted, "ignored": ignored })),
    ))
}

#[derive(Deserialize)]
struct CrawlerSummaryRequest {
    range: DateRange,
}

async fn query_crawler_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CrawlerSummaryRequest>,
) -> Result<Json<CrawlerSummaryResult>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let res = cache::cached_query(
        &state.cache,
        "crawler_summary",
        project_id,
        &req.range,
        &req.range,
        || state.events.query_crawler_summary(project_id, &req.range),
    )
    .await?;
    Ok(Json(res))
}

async fn query_geo_pages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<trackdock_core::GeoPagesQuery>,
) -> Result<Json<trackdock_core::GeoPagesResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    // Keep public HTTP endpoint bounded to 200 rows while allowing internal GEO audits
    // to fetch up to 50,000 crawled paths for accurate large-sitemap coverage.
    q.limit = q.limit.clamp(1, 200);
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "geo_pages",
        q.project_id,
        &q,
        &range,
        || state.events.query_geo_pages(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_geo_trends(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<trackdock_core::GeoTrendsQuery>,
) -> Result<Json<trackdock_core::GeoTrendsResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "geo_trends",
        q.project_id,
        &q,
        &range,
        || state.events.query_geo_trends(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_geo_path_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<trackdock_core::GeoPathDetailQuery>,
) -> Result<Json<trackdock_core::GeoPathDetailResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "geo_path_detail",
        q.project_id,
        &q,
        &range,
        || state.events.query_geo_path_detail(&q),
    )
    .await?;
    Ok(Json(res))
}

async fn query_search_engines(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut q): Json<trackdock_core::SearchEnginesQuery>,
) -> Result<Json<trackdock_core::SearchEnginesResult>, ApiError> {
    q.project_id = resolve_read_project(&state, &headers).await?;
    let range = q.range.clone();
    let res = cache::cached_query(
        &state.cache,
        "geo_search_engines",
        q.project_id,
        &q,
        &range,
        || state.events.query_search_engines(&q),
    )
    .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct GeoAuditRequest {
    range: DateRange,
    #[serde(default)]
    origin: Option<String>,
}

async fn run_geo_audit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GeoAuditRequest>,
) -> Result<Json<trackdock_core::GeoAuditResult>, ApiError> {
    // Outbound SSRF-guarded site checks require Write+ membership or a non-public API key.
    let project_id = resolve_write_project(&state, &headers).await?;
    let res = geo_audit::run_site_geo_audit(
        &state.meta,
        &state.events,
        project_id,
        &req.range,
        req.origin.as_deref(),
    )
    .await?;
    Ok(Json(res))
}

#[derive(Serialize)]
struct DashboardWithCharts {
    #[serde(flatten)]
    dashboard: DashboardRecord,
    charts: Vec<ChartReportRecord>,
}

async fn list_dashboards(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let dashboards = state.meta.list_dashboards(project_id).await?;
    let mut items = Vec::with_capacity(dashboards.len());
    for dashboard in dashboards {
        let charts = state.meta.list_charts(dashboard.id).await?;
        items.push(DashboardWithCharts { dashboard, charts });
    }
    Ok(Json(json!({ "dashboards": items })))
}

#[derive(Deserialize)]
struct CreateDashboardRequest {
    name: String,
    #[serde(default)]
    description: String,
}

async fn create_dashboard(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateDashboardRequest>,
) -> Result<(StatusCode, Json<DashboardRecord>), ApiError> {
    let name = req.name.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(TrackdockError::InvalidInput(
            "dashboard name must be between 1 and 120 characters".into(),
        )
        .into());
    }
    let project_id = resolve_write_project(&state, &headers).await?;
    let created = state
        .meta
        .create_dashboard(project_id, name, req.description.trim())
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(Deserialize)]
struct CreateChartRequest {
    name: String,
    chart_type: String,
    query_spec: Value,
}

async fn create_chart(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dashboard_id): Path<Uuid>,
    Json(req): Json<CreateChartRequest>,
) -> Result<(StatusCode, Json<ChartReportRecord>), ApiError> {
    let name = req.name.trim();
    let chart_type = req.chart_type.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(TrackdockError::InvalidInput(
            "chart name must be between 1 and 120 characters".into(),
        )
        .into());
    }
    const ALLOWED_CHART_TYPES: &[&str] = &[
        "linear",
        "bar",
        "pie",
        "funnel",
        "retention",
        "metric",
        "table",
    ];
    if !ALLOWED_CHART_TYPES.contains(&chart_type) {
        return Err(TrackdockError::InvalidInput(format!(
            "unsupported chart_type '{chart_type}'; expected one of: {}",
            ALLOWED_CHART_TYPES.join(", ")
        ))
        .into());
    }

    let project_id = resolve_write_project(&state, &headers).await?;
    // Security invariant: ensure the target dashboard belongs to the authenticated project
    // before attaching a chart so cross-tenant dashboard_id injection is impossible.
    let owned = state
        .meta
        .list_dashboards(project_id)
        .await?
        .into_iter()
        .any(|d| d.id == dashboard_id);
    if !owned {
        return Err(TrackdockError::NotFound("dashboard not found".into()).into());
    }

    let created = state
        .meta
        .create_chart(dashboard_id, project_id, name, chart_type, &req.query_spec)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_chart(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(chart_id): Path<Uuid>,
    Json(req): Json<CreateChartRequest>,
) -> Result<Json<ChartReportRecord>, ApiError> {
    let name = req.name.trim();
    let chart_type = req.chart_type.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(TrackdockError::InvalidInput(
            "chart name must be between 1 and 120 characters".into(),
        )
        .into());
    }
    const ALLOWED_CHART_TYPES: &[&str] = &[
        "linear",
        "bar",
        "pie",
        "funnel",
        "retention",
        "metric",
        "table",
    ];
    if !ALLOWED_CHART_TYPES.contains(&chart_type) {
        return Err(TrackdockError::InvalidInput(format!(
            "unsupported chart_type '{chart_type}'"
        ))
        .into());
    }
    let project_id = resolve_write_project(&state, &headers).await?;
    let updated = state
        .meta
        .update_chart(project_id, chart_id, name, chart_type, &req.query_spec)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("chart not found".into()))?;
    Ok(Json(updated))
}

async fn delete_chart(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(chart_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let deleted = state.meta.delete_chart(project_id, chart_id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("chart not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn live_stream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<TrackQueryParams>,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, ApiError> {
    let client =
        resolve_client_with_scope(&state, &headers, query.cid.clone(), AccessScope::Read).await?;
    let project_id = client.project_id;
    let rx_stream = state.realtime.subscribe(project_id).await?;

    let stream = rx_stream.filter_map(|ev| {
        serde_json::to_string(&ev)
            .ok()
            .map(|data| Ok(SseEvent::default().event("track").data(data)))
    });

    let stream = futures_util::StreamExt::take_until(stream, async move {
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            if !matches!(resolve_client_with_scope(&state,&headers,query.cid.clone(),AccessScope::Read).await, Ok(c) if c.project_id==project_id)
            {
                break;
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

async fn serve_spa(uri: Uri) -> Response {
    let req_path = uri.path().trim_start_matches('/');
    let asset_path = if req_path.is_empty() {
        "index.html"
    } else {
        req_path
    };

    if let Some(file) = WebAssets::get(asset_path) {
        let mime = mime_guess::from_path(asset_path).first_or_octet_stream();
        return ([(header::CONTENT_TYPE, mime.as_ref())], file.data).into_response();
    }

    if let Some(index) = WebAssets::get("index.html") {
        return Html(String::from_utf8_lossy(&index.data).into_owned()).into_response();
    }

    Html("<h1>Trackdock</h1><p>Frontend bundle not built yet. Run <code>pnpm --dir web build</code>.</p>")
        .into_response()
}

fn truncate_utf8(s: &mut String, max_bytes: usize) {
    if s.len() <= max_bytes {
        return;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

pub(crate) struct ApiError(TrackdockError);

impl From<TrackdockError> for ApiError {
    fn from(value: TrackdockError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0 {
            TrackdockError::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            TrackdockError::InvalidInput(_) => StatusCode::BAD_REQUEST,
            TrackdockError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            TrackdockError::NotFound(_) => StatusCode::NOT_FOUND,
            TrackdockError::NotImplemented(_) => StatusCode::NOT_IMPLEMENTED,
            TrackdockError::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            TrackdockError::Storage(_) | TrackdockError::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        (status, Json(json!({ "error": self.0.to_string() }))).into_response()
    }
}
