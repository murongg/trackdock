//! Pure-Rust OAuth2 (Google, GitHub) and generic OIDC SSO authentication.
//!
//! Security invariants enforced here:
//! - PKCE (`S256`) + cryptographic `state` bound to an `HttpOnly; SameSite=Lax` cookie prevent
//!   authorization-code interception and Login CSRF.
//! - Both OAuth state and the post-callback exchange code are single-use (deleted from cache on
//!   first consumption) and short-lived.
//! - Long-lived session Bearer tokens are never placed in redirect URLs; callbacks redirect with a
//!   one-time code in the URL fragment (`/login#oauth_code=...`) exchanged over `POST`.
//! - Email-based account matching requires a verified email from the identity provider.

use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use trackdock_core::{
    LinkOAuthResult, OAuthProviderConfig, OidcProviderConfig, TrackdockConfig, TrackdockError,
};
use uuid::Uuid;

use crate::auth::{issue_session_token, require_active_user, signing_secret};
use crate::{ApiError, AppState};

const STATE_COOKIE_NAME: &str = "td_oauth_state";
const STATE_TTL: Duration = Duration::from_secs(600);
const EXCHANGE_CODE_TTL: Duration = Duration::from_secs(60);
const LINK_TICKET_TTL: Duration = Duration::from_secs(60);
const OIDC_DISCOVERY_TTL: Duration = Duration::from_secs(600);

const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";

const GITHUB_AUTH_URL: &str = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const GITHUB_USERINFO_URL: &str = "https://api.github.com/user";
const GITHUB_EMAILS_URL: &str = "https://api.github.com/user/emails";

#[derive(Debug, Clone, Serialize)]
pub struct PublicOAuthProvider {
    pub id: &'static str,
    pub name: String,
}

pub fn public_providers(config: &TrackdockConfig) -> Vec<PublicOAuthProvider> {
    let mut out = Vec::new();
    if config.oauth.github.is_some() {
        out.push(PublicOAuthProvider {
            id: "github",
            name: "GitHub".to_string(),
        });
    }
    if config.oauth.google.is_some() {
        out.push(PublicOAuthProvider {
            id: "google",
            name: "Google".to_string(),
        });
    }
    if let Some(ref oidc) = config.oauth.oidc {
        out.push(PublicOAuthProvider {
            id: "oidc",
            name: oidc.display_name.clone(),
        });
    }
    out
}

#[derive(Deserialize, Default)]
pub struct OAuthStartQuery {
    pub invite_token: Option<String>,
    pub link_ticket: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct OAuthStartLinkRequest {
    pub return_to: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct OAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
pub struct OAuthExchangeRequest {
    pub code: String,
}

#[derive(Serialize, Deserialize)]
struct PendingLinkTicket {
    user_id: Uuid,
    provider: String,
    return_to: String,
    expires_at_ms: i64,
}

#[derive(Serialize, Deserialize)]
struct PendingOAuthState {
    provider: String,
    code_verifier: String,
    redirect_uri: String,
    invite_token: Option<String>,
    #[serde(default)]
    link_user_id: Option<Uuid>,
    #[serde(default)]
    return_to: Option<String>,
    expires_at_ms: i64,
}

#[derive(Serialize, Deserialize)]
struct OAuthExchangePayload {
    user_id: Uuid,
    joined_org_id: Option<Uuid>,
    expires_at_ms: i64,
}

#[derive(Serialize, Deserialize, Clone)]
struct OidcDiscoveryDoc {
    authorization_endpoint: String,
    token_endpoint: String,
    userinfo_endpoint: String,
}

struct ResolvedEndpoints {
    client_id: String,
    client_secret: String,
    auth_url: String,
    token_url: String,
    userinfo_url: String,
    emails_url: Option<String>,
    scopes: String,
    redirect_uri: String,
}

struct VerifiedIdentity {
    provider_user_id: String,
    email: String,
    name: String,
    username: Option<String>,
}

fn sanitize_return_to(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some(path)
            if path.starts_with('/')
                && !path.starts_with("//")
                && !path.contains('\r')
                && !path.contains('\n')
                && !path.contains('#') =>
        {
            path.to_string()
        }
        _ => "/account".to_string(),
    }
}

fn extract_provider_subject(info: &Value, keys: &[&str], fallback_email: &str) -> String {
    for key in keys {
        match info.get(*key) {
            Some(Value::String(s)) if !s.trim().is_empty() => return s.trim().to_string(),
            Some(Value::Number(n)) => return n.to_string(),
            _ => {}
        }
    }
    // Fallback keeps compatibility with minimal IdPs/mocks that omit `sub`/`id`.
    format!("email:{fallback_email}")
}

fn random_hex_256() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn base64url_no_pad(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((bytes.len() * 4).div_ceil(3));
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        }
    }
    out
}

fn generate_pkce_pair() -> (String, String) {
    let mut verifier_bytes = [0u8; 32];
    verifier_bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    verifier_bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let verifier = base64url_no_pad(&verifier_bytes);
    let challenge = base64url_no_pad(&Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for raw in headers.get_all(header::COOKIE) {
        let Ok(s) = raw.to_str() else { continue };
        for part in s.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == name {
                    return Some(v.trim().to_string());
                }
            }
        }
    }
    None
}

pub(crate) fn derive_public_origin(state: &AppState, headers: &HeaderMap) -> Result<String, ApiError> {
    if let Some(ref public_url) = state.config.oauth.public_url {
        return Ok(public_url.clone());
    }
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|h| !h.is_empty() && !h.contains('/') && !h.contains('@'))
        .ok_or_else(|| {
            TrackdockError::InvalidInput(
                "unable to determine redirect origin; configure TRACKDOCK_PUBLIC_URL".into(),
            )
        })?;
    let scheme = if state.config.trust_proxy {
        headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .filter(|s| matches!(*s, "http" | "https"))
            .unwrap_or("http")
    } else {
        "http"
    };
    Ok(format!("{scheme}://{host}"))
}

fn build_oauth_http_client() -> Result<reqwest::Client, TrackdockError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("trackdock/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| TrackdockError::Internal(format!("oauth http client error: {e}")))
}

async fn discover_oidc(
    state: &AppState,
    oidc: &OidcProviderConfig,
) -> Result<OidcDiscoveryDoc, TrackdockError> {
    let cache_key = format!("oauth:oidc_disc:{}", oidc.issuer);
    if let Ok(Some(bytes)) = state.cache.get_bytes(&cache_key).await {
        if let Ok(doc) = serde_json::from_slice::<OidcDiscoveryDoc>(&bytes) {
            return Ok(doc);
        }
    }

    let url = format!("{}/.well-known/openid-configuration", oidc.issuer);
    let client = build_oauth_http_client()?;
    let resp = client
        .get(&url)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| TrackdockError::Internal(format!("oidc discovery failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(TrackdockError::Internal(format!(
            "oidc discovery returned HTTP {}",
            resp.status()
        )));
    }
    let doc: OidcDiscoveryDoc = resp
        .json()
        .await
        .map_err(|e| TrackdockError::Internal(format!("invalid oidc discovery document: {e}")))?;
    for ep in [
        &doc.authorization_endpoint,
        &doc.token_endpoint,
        &doc.userinfo_endpoint,
    ] {
        if !ep.starts_with("http://") && !ep.starts_with("https://") {
            return Err(TrackdockError::InvalidInput(
                "oidc discovery returned invalid endpoint scheme".into(),
            ));
        }
    }
    if let Ok(bytes) = serde_json::to_vec(&doc) {
        let _ = state.cache.set_bytes(&cache_key, bytes, OIDC_DISCOVERY_TTL).await;
    }
    Ok(doc)
}

async fn resolve_provider(
    state: &AppState,
    provider: &str,
    headers: &HeaderMap,
) -> Result<ResolvedEndpoints, ApiError> {
    let default_redirect = |prov: &str| -> Result<String, ApiError> {
        let origin = derive_public_origin(state, headers)?;
        Ok(format!("{origin}/v1/auth/oauth/{prov}/callback"))
    };

    match provider {
        "google" => {
            let cfg: &OAuthProviderConfig = state.config.oauth.google.as_ref().ok_or_else(|| {
                TrackdockError::NotFound("Google OAuth is not configured".into())
            })?;
            Ok(ResolvedEndpoints {
                client_id: cfg.client_id.clone(),
                client_secret: cfg.client_secret.clone(),
                auth_url: cfg
                    .auth_url
                    .clone()
                    .unwrap_or_else(|| GOOGLE_AUTH_URL.to_string()),
                token_url: cfg
                    .token_url
                    .clone()
                    .unwrap_or_else(|| GOOGLE_TOKEN_URL.to_string()),
                userinfo_url: cfg
                    .userinfo_url
                    .clone()
                    .unwrap_or_else(|| GOOGLE_USERINFO_URL.to_string()),
                emails_url: None,
                scopes: "openid email profile".to_string(),
                redirect_uri: match cfg.redirect_uri {
                    Some(ref r) => r.clone(),
                    None => default_redirect("google")?,
                },
            })
        }
        "github" => {
            let cfg: &OAuthProviderConfig = state.config.oauth.github.as_ref().ok_or_else(|| {
                TrackdockError::NotFound("GitHub OAuth is not configured".into())
            })?;
            Ok(ResolvedEndpoints {
                client_id: cfg.client_id.clone(),
                client_secret: cfg.client_secret.clone(),
                auth_url: cfg
                    .auth_url
                    .clone()
                    .unwrap_or_else(|| GITHUB_AUTH_URL.to_string()),
                token_url: cfg
                    .token_url
                    .clone()
                    .unwrap_or_else(|| GITHUB_TOKEN_URL.to_string()),
                userinfo_url: cfg
                    .userinfo_url
                    .clone()
                    .unwrap_or_else(|| GITHUB_USERINFO_URL.to_string()),
                emails_url: Some(
                    cfg.emails_url
                        .clone()
                        .unwrap_or_else(|| GITHUB_EMAILS_URL.to_string()),
                ),
                scopes: "read:user user:email".to_string(),
                redirect_uri: match cfg.redirect_uri {
                    Some(ref r) => r.clone(),
                    None => default_redirect("github")?,
                },
            })
        }
        "oidc" => {
            let cfg = state.config.oauth.oidc.as_ref().ok_or_else(|| {
                TrackdockError::NotFound("OIDC SSO is not configured".into())
            })?;
            let doc = discover_oidc(state, cfg).await?;
            Ok(ResolvedEndpoints {
                client_id: cfg.client_id.clone(),
                client_secret: cfg.client_secret.clone(),
                auth_url: doc.authorization_endpoint,
                token_url: doc.token_endpoint,
                userinfo_url: doc.userinfo_endpoint,
                emails_url: None,
                scopes: cfg.scopes.clone(),
                redirect_uri: match cfg.redirect_uri {
                    Some(ref r) => r.clone(),
                    None => default_redirect("oidc")?,
                },
            })
        }
        _ => Err(TrackdockError::NotFound(format!("unknown OAuth provider: {provider}")).into()),
    }
}

fn redirect_with_cookie(location: &str, set_cookie: String) -> Response {
    let mut resp = (StatusCode::FOUND, "").into_response();
    if let Ok(loc) = HeaderValue::from_str(location) {
        resp.headers_mut().insert(header::LOCATION, loc);
    }
    if let Ok(cookie) = HeaderValue::from_str(&set_cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    resp
}

fn clear_state_cookie(secure: bool) -> String {
    let sec = if secure { "; Secure" } else { "" };
    format!("{STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/v1/auth/oauth; Max-Age=0{sec}")
}

fn redirect_login_error(error_code: &str, secure: bool) -> Response {
    let loc = format!("/login#oauth_error={error_code}");
    redirect_with_cookie(&loc, clear_state_cookie(secure))
}

fn redirect_link_error(return_to: &str, error_code: &str, secure: bool) -> Response {
    let loc = format!("{return_to}#oauth_link_error={error_code}");
    redirect_with_cookie(&loc, clear_state_cookie(secure))
}

/// Authenticated entrypoint for binding an OAuth provider to the signed-in user.
/// Mints a short-lived one-time ticket so browser redirects never carry Bearer tokens in URLs.
pub async fn start_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider): Path<String>,
    body: Option<Json<OAuthStartLinkRequest>>,
) -> Result<Json<Value>, ApiError> {
    let user = require_active_user(&state, &headers).await?;
    let _ = resolve_provider(&state, &provider, &headers).await?;
    let return_to = sanitize_return_to(body.as_ref().and_then(|b| b.return_to.as_deref()));

    let ticket = random_hex_256();
    let payload = PendingLinkTicket {
        user_id: user.id,
        provider: provider.clone(),
        return_to,
        expires_at_ms: Utc::now().timestamp_millis() + LINK_TICKET_TTL.as_millis() as i64,
    };
    let ticket_key = format!("oauth:link_ticket:{ticket}");
    let bytes = serde_json::to_vec(&payload)
        .map_err(|e| TrackdockError::Internal(format!("serialize oauth link ticket: {e}")))?;
    state
        .cache
        .set_bytes(&ticket_key, bytes, LINK_TICKET_TTL)
        .await?;

    Ok(Json(json!({
        "url": format!("/v1/auth/oauth/{provider}/start?link_ticket={ticket}")
    })))
}

/// Atomically unlinks an OAuth provider from the signed-in user (enforcing lockout protection).
pub async fn unlink(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let user = require_active_user(&state, &headers).await?;
    let removed = state
        .meta
        .unlink_user_oauth_account(user.id, &provider)
        .await?;
    if !removed {
        return Err(
            TrackdockError::NotFound("OAuth provider is not linked to this account".into()).into(),
        );
    }
    let oauth_accounts = state.meta.list_user_oauth_accounts(user.id).await?;
    Ok(Json(json!({
        "ok": true,
        "oauth_accounts": oauth_accounts,
    })))
}

pub async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider): Path<String>,
    Query(query): Query<OAuthStartQuery>,
) -> Result<Response, ApiError> {
    let resolved = resolve_provider(&state, &provider, &headers).await?;
    let oauth_state = random_hex_256();
    let (code_verifier, code_challenge) = generate_pkce_pair();
    let invite_token = query
        .invite_token
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let (link_user_id, return_to) = if let Some(raw_ticket) = query
        .link_ticket
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if raw_ticket.len() > 128 {
            return Err(TrackdockError::Unauthorized("invalid or expired link ticket".into()).into());
        }
        let ticket_key = format!("oauth:link_ticket:{raw_ticket}");
        let ticket_bytes = state
            .cache
            .get_bytes(&ticket_key)
            .await?
            .ok_or_else(|| TrackdockError::Unauthorized("invalid or expired link ticket".into()))?;
        // Consume immediately so a link ticket is strictly single-use.
        let _ = state.cache.invalidate_prefix(&ticket_key).await;
        let ticket: PendingLinkTicket = serde_json::from_slice(&ticket_bytes)
            .map_err(|_| TrackdockError::Unauthorized("invalid or expired link ticket".into()))?;
        if ticket.provider != provider || Utc::now().timestamp_millis() > ticket.expires_at_ms {
            return Err(TrackdockError::Unauthorized("invalid or expired link ticket".into()).into());
        }
        (Some(ticket.user_id), Some(ticket.return_to))
    } else {
        (None, None)
    };

    let pending = PendingOAuthState {
        provider: provider.clone(),
        code_verifier,
        redirect_uri: resolved.redirect_uri.clone(),
        invite_token,
        link_user_id,
        return_to,
        expires_at_ms: Utc::now().timestamp_millis() + STATE_TTL.as_millis() as i64,
    };
    let state_key = format!("oauth:state:{oauth_state}");
    let bytes = serde_json::to_vec(&pending)
        .map_err(|e| TrackdockError::Internal(format!("serialize oauth state: {e}")))?;
    state.cache.set_bytes(&state_key, bytes, STATE_TTL).await?;

    let mut auth_url = Url::parse(&resolved.auth_url)
        .map_err(|e| TrackdockError::Internal(format!("invalid provider auth_url: {e}")))?;
    auth_url
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &resolved.client_id)
        .append_pair("redirect_uri", &resolved.redirect_uri)
        .append_pair("scope", &resolved.scopes)
        .append_pair("state", &oauth_state)
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256");

    let secure = resolved.redirect_uri.starts_with("https://");
    let sec = if secure { "; Secure" } else { "" };
    let cookie = format!(
        "{STATE_COOKIE_NAME}={oauth_state}; HttpOnly; SameSite=Lax; Path=/v1/auth/oauth; Max-Age=600{sec}"
    );
    Ok(redirect_with_cookie(auth_url.as_str(), cookie))
}

async fn exchange_provider_token(
    client: &reqwest::Client,
    resolved: &ResolvedEndpoints,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<String, &'static str> {
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", resolved.client_id.as_str()),
        ("client_secret", resolved.client_secret.as_str()),
        ("code_verifier", code_verifier),
    ];
    let resp = client
        .post(&resolved.token_url)
        .header(header::ACCEPT, "application/json")
        .form(&form)
        .send()
        .await
        .map_err(|_| "token_exchange_failed")?;
    if !resp.status().is_success() {
        return Err("token_exchange_failed");
    }
    let body: Value = resp.json().await.map_err(|_| "token_exchange_failed")?;
    body.get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or("token_exchange_failed")
}

async fn fetch_verified_identity(
    state: &AppState,
    client: &reqwest::Client,
    provider: &str,
    resolved: &ResolvedEndpoints,
    access_token: &str,
) -> Result<VerifiedIdentity, &'static str> {
    let resp = client
        .get(&resolved.userinfo_url)
        .bearer_auth(access_token)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| "userinfo_failed")?;
    if !resp.status().is_success() {
        return Err("userinfo_failed");
    }
    let info: Value = resp.json().await.map_err(|_| "userinfo_failed")?;

    let display_name_from = |v: &Value, fallback_email: &str| -> String {
        for key in ["name", "preferred_username", "login", "given_name"] {
            if let Some(s) = v.get(key).and_then(Value::as_str).map(str::trim) {
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
        fallback_email
            .split('@')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("User")
            .to_string()
    };

    match provider {
        "google" => {
            let verified = info
                .get("email_verified")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let email = info
                .get("email")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| s.contains('@'))
                .ok_or("email_unverified")?;
            if !verified {
                return Err("email_unverified");
            }
            let name = display_name_from(&info, &email);
            let provider_user_id = extract_provider_subject(&info, &["sub", "id"], &email);
            let username = info
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Ok(VerifiedIdentity {
                provider_user_id,
                email,
                name,
                username,
            })
        }
        "github" => {
            // GitHub's `/user` endpoint does not guarantee email verification (and omits private
            // emails), so we always verify against `/user/emails` before trusting an address.
            let emails_url = resolved.emails_url.as_deref().ok_or("userinfo_failed")?;
            let em_resp = client
                .get(emails_url)
                .bearer_auth(access_token)
                .header(header::ACCEPT, "application/json")
                .send()
                .await
                .map_err(|_| "userinfo_failed")?;
            if !em_resp.status().is_success() {
                return Err("userinfo_failed");
            }
            let emails: Vec<Value> = em_resp.json().await.map_err(|_| "userinfo_failed")?;
            let pick = |require_primary: bool| {
                emails.iter().find_map(|entry| {
                    let verified = entry.get("verified").and_then(Value::as_bool).unwrap_or(false);
                    let primary = entry.get("primary").and_then(Value::as_bool).unwrap_or(false);
                    if !verified || (require_primary && !primary) {
                        return None;
                    }
                    entry
                        .get("email")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| s.contains('@'))
                })
            };
            let email = pick(true).or_else(|| pick(false)).ok_or("email_unverified")?;
            let name = display_name_from(&info, &email);
            let provider_user_id = extract_provider_subject(&info, &["id", "node_id"], &email);
            let username = info
                .get("login")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Ok(VerifiedIdentity {
                provider_user_id,
                email,
                name,
                username,
            })
        }
        "oidc" => {
            let trust_unverified = state
                .config
                .oauth
                .oidc
                .as_ref()
                .map(|c| c.trust_unverified_email)
                .unwrap_or(false);
            let email = info
                .get("email")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| s.contains('@'))
                .ok_or("email_unverified")?;
            match info.get("email_verified").and_then(Value::as_bool) {
                Some(true) => {}
                Some(false) => return Err("email_unverified"),
                None if trust_unverified => {}
                None => return Err("email_unverified"),
            }
            let name = display_name_from(&info, &email);
            let provider_user_id = extract_provider_subject(&info, &["sub", "id"], &email);
            let username = info
                .get("preferred_username")
                .or_else(|| info.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Ok(VerifiedIdentity {
                provider_user_id,
                email,
                name,
                username,
            })
        }
        _ => Err("unsupported_provider"),
    }
}

async fn resolve_or_provision_user(
    state: &AppState,
    provider: &str,
    identity: &VerifiedIdentity,
    invite_token: Option<&str>,
) -> Result<(Uuid, Option<Uuid>), &'static str> {
    let _ = state
        .meta
        .ensure_default_project()
        .await
        .map_err(|_| "internal_error")?;

    let pending_invite = if let Some(raw_token) = invite_token {
        let inv = state
            .meta
            .resolve_org_invite(raw_token)
            .await
            .map_err(|_| "internal_error")?
            .ok_or("invite_invalid")?;
        if inv.accepted_at_ms.is_some() {
            return Err("invite_invalid");
        }
        if Utc::now().timestamp_millis() > inv.expires_at_ms {
            return Err("invite_expired");
        }
        Some(inv)
    } else {
        None
    };

    // 1. Linked-identity lookup takes precedence over email matching so users who bind
    //    GitHub/Google/OIDC with different email addresses always sign into their bound account.
    if let Some(linked_user) = state
        .meta
        .find_user_by_oauth_identity(provider, &identity.provider_user_id)
        .await
        .map_err(|_| "internal_error")?
    {
        if linked_user.disabled_at_ms.is_some() {
            return Err("account_disabled");
        }
        if let Some(ref inv) = pending_invite {
            if !inv.email.eq_ignore_ascii_case(&identity.email)
                && !inv.email.eq_ignore_ascii_case(&linked_user.email)
            {
                return Err("invite_email_mismatch");
            }
        }
        // Keep stored provider email/username fresh on login.
        let _ = state
            .meta
            .link_user_oauth_account(
                linked_user.id,
                provider,
                &identity.provider_user_id,
                Some(&identity.email),
                identity.username.as_deref(),
            )
            .await;
        let joined_org_id = if let Some(ref inv) = pending_invite {
            state
                .meta
                .accept_invite(inv, &linked_user)
                .await
                .map_err(|_| "invite_invalid")?;
            Some(inv.org_id)
        } else {
            None
        };
        return Ok((linked_user.id, joined_org_id));
    }

    if let Some(ref inv) = pending_invite {
        if !inv.email.eq_ignore_ascii_case(&identity.email) {
            return Err("invite_email_mismatch");
        }
    }

    // 2. Fallback to verified email match and auto-persist the OAuth link for future logins.
    if let Some((existing_user, _)) = state
        .meta
        .find_user_with_hash(&identity.email)
        .await
        .map_err(|_| "internal_error")?
    {
        if existing_user.disabled_at_ms.is_some() {
            return Err("account_disabled");
        }
        match state
            .meta
            .link_user_oauth_account(
                existing_user.id,
                provider,
                &identity.provider_user_id,
                Some(&identity.email),
                identity.username.as_deref(),
            )
            .await
            .map_err(|_| "internal_error")?
        {
            LinkOAuthResult::Linked(_) => {}
            LinkOAuthResult::AlreadyLinkedToOtherUser
            | LinkOAuthResult::ProviderAlreadyLinked => {
                return Err("provider_already_linked");
            }
        }
        let joined_org_id = if let Some(ref inv) = pending_invite {
            state
                .meta
                .accept_invite(inv, &existing_user)
                .await
                .map_err(|_| "invite_invalid")?;
            Some(inv.org_id)
        } else {
            None
        };
        return Ok((existing_user.id, joined_org_id));
    }

    // 3. Provision a new account and persist its initial OAuth identity link.
    let settings = crate::auth::effective_instance_settings(state)
        .await
        .map_err(|_| "internal_error")?;
    let existing_users = state
        .meta
        .count_users()
        .await
        .map_err(|_| "internal_error")?;
    if existing_users > 0 && pending_invite.is_none() && !settings.allow_registration {
        return Err("registration_disabled");
    }

    // Prefix marks OAuth-provisioned accounts so password login can never match this hash.
    let disabled_pw_hash = format!("oauth-disabled:{}", random_hex_256());
    let (user, personal) = state
        .meta
        .register_user(
            &identity.email,
            &identity.name,
            &disabled_pw_hash,
            pending_invite.as_ref(),
            settings.allow_registration,
            None,
        )
        .await
        .map_err(|_| "registration_disabled")?;
    let _ = state
        .meta
        .link_user_oauth_account(
            user.id,
            provider,
            &identity.provider_user_id,
            Some(&identity.email),
            identity.username.as_deref(),
        )
        .await;
    let joined_org_id = if let Some(ref inv) = pending_invite {
        Some(inv.org_id)
    } else if personal {
        let org_label = format!("{}'s Workspace", identity.name);
        let (org, _, _) = state
            .meta
            .create_org(&org_label, user.id)
            .await
            .map_err(|_| "internal_error")?;
        Some(org.id)
    } else {
        None
    };
    Ok((user.id, joined_org_id))
}

pub async fn callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(provider): Path<String>,
    Query(query): Query<OAuthCallbackQuery>,
) -> Response {
    // When GSC reuses Google Sign-In credentials (`TRACKDOCK_OAUTH_GOOGLE_*`), Google returns
    // to `/v1/auth/oauth/google/callback` with a `gsc_`-prefixed state token. Dispatch early so
    // users never need to register a second redirect URI in Google Cloud Console.
    if provider == "google"
        && query
            .state
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| s.starts_with("gsc_"))
    {
        return crate::gsc::gsc_oauth_callback(
            State(state),
            Query(crate::gsc::GscOAuthCallbackQuery {
                code: query.code,
                state: query.state,
                error: query.error,
            }),
        )
        .await
        .into_response();
    }

    let resolved = match resolve_provider(&state, &provider, &headers).await {
        Ok(r) => r,
        Err(_) => return redirect_login_error("provider_unavailable", false),
    };
    let secure = resolved.redirect_uri.starts_with("https://");

    // Validate double-submit cookie & pending state before branching on `query.error` so a
    // cancelled account-linking flow returns to the user's account settings instead of `/login`.
    let state_param = query
        .state
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(state_param) = state_param else {
        if query.error.is_some() {
            return redirect_login_error("access_denied", secure);
        }
        return redirect_login_error("invalid_callback", secure);
    };

    // Enforce double-submit cookie check so an attacker cannot force a victim's browser to
    // finish an OAuth flow initiated under the attacker's account (Login / Link CSRF).
    let Some(cookie_state) = extract_cookie(&headers, STATE_COOKIE_NAME) else {
        return redirect_login_error("invalid_state", secure);
    };
    if !ct_eq(&cookie_state, state_param) {
        return redirect_login_error("invalid_state", secure);
    }

    let state_key = format!("oauth:state:{state_param}");
    let pending_bytes = match state.cache.get_bytes(&state_key).await {
        Ok(Some(b)) => b,
        _ => return redirect_login_error("invalid_state", secure),
    };
    // Consume immediately (one-time use) before any outbound network calls.
    let _ = state.cache.invalidate_prefix(&state_key).await;

    let Ok(pending) = serde_json::from_slice::<PendingOAuthState>(&pending_bytes) else {
        return redirect_login_error("invalid_state", secure);
    };
    let link_return_to = pending
        .link_user_id
        .map(|_| pending.return_to.clone().unwrap_or_else(|| "/account".to_string()));
    let fail_redirect = |err_code: &str| {
        if let Some(ref rt) = link_return_to {
            redirect_link_error(rt, err_code, secure)
        } else {
            redirect_login_error(err_code, secure)
        }
    };

    if pending.provider != provider || Utc::now().timestamp_millis() > pending.expires_at_ms {
        return fail_redirect("invalid_state");
    }

    if query.error.is_some() {
        return fail_redirect("access_denied");
    }

    let Some(code) = query.code.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return fail_redirect("invalid_callback");
    };

    let Ok(client) = build_oauth_http_client() else {
        return fail_redirect("internal_error");
    };

    let access_token = match exchange_provider_token(
        &client,
        &resolved,
        code,
        &pending.code_verifier,
        &pending.redirect_uri,
    )
    .await
    {
        Ok(t) => t,
        Err(err) => return fail_redirect(err),
    };

    let identity = match fetch_verified_identity(
        &state,
        &client,
        &provider,
        &resolved,
        &access_token,
    )
    .await
    {
        Ok(id) => id,
        Err(err) => return fail_redirect(err),
    };

    // Account-linking flow: bind the verified external identity to the authenticated user.
    if let Some(target_user_id) = pending.link_user_id {
        let return_to = link_return_to.as_deref().unwrap_or("/account");
        let target_user = match state.meta.get_user(target_user_id).await {
            Ok(Some(u)) if u.disabled_at_ms.is_none() => u,
            Ok(_) => return redirect_link_error(return_to, "account_disabled", secure),
            Err(_) => return redirect_link_error(return_to, "internal_error", secure),
        };
        match state
            .meta
            .link_user_oauth_account(
                target_user.id,
                &provider,
                &identity.provider_user_id,
                Some(&identity.email),
                identity.username.as_deref(),
            )
            .await
        {
            Ok(LinkOAuthResult::Linked(_)) => {
                return redirect_with_cookie(
                    &format!("{return_to}#oauth_linked={provider}"),
                    clear_state_cookie(secure),
                );
            }
            Ok(LinkOAuthResult::AlreadyLinkedToOtherUser) => {
                return redirect_link_error(return_to, "already_linked_other", secure);
            }
            Ok(LinkOAuthResult::ProviderAlreadyLinked) => {
                return redirect_link_error(return_to, "provider_already_linked", secure);
            }
            Err(_) => return redirect_link_error(return_to, "internal_error", secure),
        }
    }

    let (user_id, joined_org_id) = match resolve_or_provision_user(
        &state,
        &provider,
        &identity,
        pending.invite_token.as_deref(),
    )
    .await
    {
        Ok(pair) => pair,
        Err(err) => return redirect_login_error(err, secure),
    };

    let exchange_code = random_hex_256();
    let payload = OAuthExchangePayload {
        user_id,
        joined_org_id,
        expires_at_ms: Utc::now().timestamp_millis() + EXCHANGE_CODE_TTL.as_millis() as i64,
    };
    let code_key = format!("oauth:code:{exchange_code}");
    let Ok(bytes) = serde_json::to_vec(&payload) else {
        return redirect_login_error("internal_error", secure);
    };
    if state
        .cache
        .set_bytes(&code_key, bytes, EXCHANGE_CODE_TTL)
        .await
        .is_err()
    {
        return redirect_login_error("internal_error", secure);
    }

    // Deliver only a short-lived one-time code in the URL fragment (never sent to servers/logs).
    redirect_with_cookie(
        &format!("/login#oauth_code={exchange_code}"),
        clear_state_cookie(secure),
    )
}

pub async fn exchange(
    State(state): State<AppState>,
    Json(req): Json<OAuthExchangeRequest>,
) -> Result<Json<Value>, ApiError> {
    let code = req.code.trim();
    if code.is_empty() || code.len() > 128 {
        return Err(TrackdockError::Unauthorized("invalid or expired OAuth code".into()).into());
    }
    let code_key = format!("oauth:code:{code}");
    let bytes = state
        .cache
        .get_bytes(&code_key)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("invalid or expired OAuth code".into()))?;
    // Consume immediately so a one-time code can never be replayed.
    let _ = state.cache.invalidate_prefix(&code_key).await;

    let payload: OAuthExchangePayload = serde_json::from_slice(&bytes)
        .map_err(|_| TrackdockError::Unauthorized("invalid or expired OAuth code".into()))?;
    if Utc::now().timestamp_millis() > payload.expires_at_ms {
        return Err(TrackdockError::Unauthorized("invalid or expired OAuth code".into()).into());
    }

    let user = state
        .meta
        .get_user(payload.user_id)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("user account not found".into()))?;
    let orgs = state.meta.list_user_orgs(user.id).await?;
    let token = issue_session_token(user.id, 7 * 86_400_000, &signing_secret(&state));
    Ok(Json(json!({
        "user": user,
        "token": token,
        "orgs": orgs,
        "joined_org_id": payload.joined_org_id,
    })))
}
