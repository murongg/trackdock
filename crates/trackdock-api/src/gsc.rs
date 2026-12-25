//! Google Search Console (GSC) 1-click OAuth2 integration, encrypted token storage,
//! Search Analytics proxy with caching, and SEO × GEO × Revenue page correlation.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Redirect};
use axum::Json;
use chrono::{DateTime, NaiveDate, Utc};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use trackdock_core::{
    build_gsc_report, resolve_brand_terms, CacheStore, DateRange, EventStore, GeoPagesQuery,
    GscRawRow, GscReportResult, GscSiteEntry, GscStatusDto, MetadataStore, OAuthProviderConfig,
    PagesQuery, ProjectGscConnectionRecord, TrackdockConfig, TrackdockError, TrackdockResult,
};
use uuid::Uuid;

/// Lightweight runtime subset needed by MCP tools to decrypt tokens and load cached GSC reports.
#[derive(Clone)]
pub struct GscRuntime {
    pub config: Arc<TrackdockConfig>,
    pub cache: Arc<dyn CacheStore>,
    pub auth_secret: String,
}

impl std::fmt::Debug for GscRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GscRuntime").finish_non_exhaustive()
    }
}

impl GscRuntime {
    pub fn from_state(state: &AppState) -> Self {
        Self {
            config: state.config.clone(),
            cache: state.cache.clone(),
            auth_secret: signing_secret(state),
        }
    }
}

use crate::auth::{resolve_read_project, resolve_write_project, signing_secret};
use crate::oauth::derive_public_origin;
use crate::{ApiError, AppState};

const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_API_BASE_URL: &str = "https://searchconsole.googleapis.com";
const GSC_SCOPE: &str = "https://www.googleapis.com/auth/webmasters.readonly openid email";
const GSC_STATE_TTL: Duration = Duration::from_secs(600);
const GSC_REPORT_CACHE_TTL: Duration = Duration::from_secs(1800);

fn derive_token_key(auth_secret: &str) -> LessSafeKey {
    let key_bytes = blake3::derive_key("trackdock.gsc.oauth.token.v1", auth_secret.as_bytes());
    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).expect("valid 32-byte AES-256-GCM key");
    LessSafeKey::new(unbound)
}

/// Encrypts a GSC OAuth token using AES-256-GCM with a random 96-bit nonce and project-bound AAD.
pub(crate) fn encrypt_token(
    auth_secret: &str,
    project_id: Uuid,
    plaintext: &str,
) -> TrackdockResult<String> {
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| TrackdockError::Internal("failed to generate encryption nonce".into()))?;
    let key = derive_token_key(auth_secret);
    let mut in_out = plaintext.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce_bytes),
        Aad::from(project_id.as_bytes()),
        &mut in_out,
    )
    .map_err(|_| TrackdockError::Internal("failed to encrypt GSC token".into()))?;

    let mut payload = Vec::with_capacity(NONCE_LEN + in_out.len());
    payload.extend_from_slice(&nonce_bytes);
    payload.extend_from_slice(&in_out);
    Ok(format!("v1:{}", hex::encode(payload)))
}

/// Decrypts a GSC OAuth token encrypted by [`encrypt_token`].
pub(crate) fn decrypt_token(
    auth_secret: &str,
    project_id: Uuid,
    encoded: &str,
) -> TrackdockResult<String> {
    let raw_hex = encoded
        .strip_prefix("v1:")
        .ok_or_else(|| TrackdockError::Internal("unsupported encrypted GSC token version".into()))?;
    let mut bytes = hex::decode(raw_hex)
        .map_err(|_| TrackdockError::Internal("malformed encrypted GSC token".into()))?;
    if bytes.len() <= NONCE_LEN {
        return Err(TrackdockError::Internal("truncated encrypted GSC token".into()));
    }
    let nonce_bytes: [u8; NONCE_LEN] = bytes[..NONCE_LEN]
        .try_into()
        .map_err(|_| TrackdockError::Internal("invalid nonce length".into()))?;
    let key = derive_token_key(auth_secret);
    let plaintext = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(project_id.as_bytes()),
            &mut bytes[NONCE_LEN..],
        )
        .map_err(|_| {
            TrackdockError::Internal(
                "failed to decrypt GSC token (check TRACKDOCK_AUTH_SECRET)".into(),
            )
        })?;
    String::from_utf8(plaintext.to_vec())
        .map_err(|_| TrackdockError::Internal("decrypted GSC token is not valid UTF-8".into()))
}

struct ResolvedGscOAuth {
    is_dedicated: bool,
    client_id: String,
    client_secret: String,
    auth_url: String,
    token_url: String,
    userinfo_url: String,
    api_base_url: String,
    redirect_uri: Option<String>,
}

fn resolve_gsc_provider_from_config(config: &TrackdockConfig) -> Option<ResolvedGscOAuth> {
    let (cfg, is_dedicated): (&OAuthProviderConfig, bool) = match (&config.oauth.gsc, &config.oauth.google) {
        (Some(gsc), _) => (gsc, true),
        (None, Some(google)) => (google, false),
        (None, None) => return None,
    };
    Some(ResolvedGscOAuth {
        is_dedicated,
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
        api_base_url: config
            .oauth
            .gsc_api_base_url
            .clone()
            .unwrap_or_else(|| GOOGLE_API_BASE_URL.to_string()),
        // Reuse the configured redirect_uri when sharing `TRACKDOCK_OAUTH_GOOGLE_*` so users
        // who already whitelisted Google Sign-In in Google Cloud Console need zero extra URIs.
        redirect_uri: cfg.redirect_uri.clone(),
    })
}

fn default_gsc_callback_path(is_dedicated: bool) -> &'static str {
    if is_dedicated {
        "/v1/gsc/oauth/callback"
    } else {
        "/v1/auth/oauth/google/callback"
    }
}

fn resolve_gsc_redirect_uri(
    state: &AppState,
    headers: &HeaderMap,
    provider: Option<&ResolvedGscOAuth>,
) -> Result<String, ApiError> {
    if let Some(r) = provider.and_then(|p| p.redirect_uri.clone()) {
        return Ok(r);
    }
    let origin = derive_public_origin(state, headers)?;
    let path = default_gsc_callback_path(provider.is_some_and(|p| p.is_dedicated));
    Ok(format!("{origin}{path}"))
}

fn resolve_gsc_provider(state: &AppState) -> Option<ResolvedGscOAuth> {
    resolve_gsc_provider_from_config(&state.config)
}

fn build_gsc_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .user_agent(concat!("Trackdock-GSC/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn sanitize_return_to(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some(path) if path.starts_with('/') && !path.starts_with("//") && !path.contains('\r') && !path.contains('\n') => {
            path.to_string()
        }
        _ => "/".to_string(),
    }
}

fn append_query_param(url: &str, key: &str, val: &str) -> String {
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}{key}={}", url_encode(val))
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3 / 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

#[derive(Serialize, Deserialize)]
struct PendingGscState {
    project_id: Uuid,
    redirect_uri: String,
    return_to: String,
}

#[derive(Deserialize)]
pub struct StartGscOAuthRequest {
    #[serde(default)]
    pub return_to: Option<String>,
}

/// `GET /v1/gsc/status` — returns whether Google OAuth is configured + project connection status.
pub async fn get_gsc_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<GscStatusDto>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let provider = resolve_gsc_provider(&state);
    let oauth_configured = provider.is_some();
    let redirect_uri = resolve_gsc_redirect_uri(&state, &headers, provider.as_ref()).ok();
    let conn = state.meta.get_project_gsc_connection(project_id).await?;
    let dto = match conn {
        Some(c) => GscStatusDto {
            oauth_configured,
            connected: true,
            google_email: Some(c.google_email),
            site_url: c.site_url,
            brand_terms: c.brand_terms,
            updated_at_ms: Some(c.updated_at_ms),
            redirect_uri,
        },
        None => GscStatusDto {
            oauth_configured,
            connected: false,
            google_email: None,
            site_url: None,
            brand_terms: String::new(),
            updated_at_ms: None,
            redirect_uri,
        },
    };
    Ok(Json(dto))
}

/// `POST /v1/gsc/oauth/start` — issues a single-use CSRF state and returns the Google OAuth2 URL.
pub async fn start_gsc_oauth(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StartGscOAuthRequest>,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let provider = resolve_gsc_provider(&state).ok_or_else(|| {
        TrackdockError::InvalidInput(
            "Google OAuth is not configured; set TRACKDOCK_OAUTH_GOOGLE_CLIENT_ID/SECRET (or TRACKDOCK_GSC_CLIENT_ID/SECRET)".into(),
        )
    })?;
    let redirect_uri = resolve_gsc_redirect_uri(&state, &headers, Some(&provider))?;
    let return_to = sanitize_return_to(req.return_to.as_deref());

    let rng = SystemRandom::new();
    let mut state_bytes = [0u8; 24];
    rng.fill(&mut state_bytes)
        .map_err(|_| TrackdockError::Internal("failed to generate OAuth state".into()))?;
    // `gsc_` prefix lets `/v1/auth/oauth/google/callback` unambiguously dispatch GSC callbacks
    // (including expired ones) without colliding with login/account-linking OAuth states.
    let state_token = format!("gsc_{}", hex::encode(state_bytes));

    let pending = PendingGscState {
        project_id,
        redirect_uri: redirect_uri.clone(),
        return_to,
    };
    let payload = serde_json::to_vec(&pending)
        .map_err(|e| TrackdockError::Internal(format!("serialize GSC state: {e}")))?;
    state
        .cache
        .set_bytes(&format!("gsc:oauth:state:{state_token}"), payload, GSC_STATE_TTL)
        .await?;

    let authorize_url = format!(
        "{}?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&prompt=consent&include_granted_scopes=true&state={}",
        provider.auth_url,
        url_encode(&provider.client_id),
        url_encode(&redirect_uri),
        url_encode(GSC_SCOPE),
        url_encode(&state_token),
    );

    Ok(Json(json!({ "authorize_url": authorize_url })))
}

#[derive(Deserialize)]
pub struct GscOAuthCallbackQuery {
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
}

#[derive(Deserialize)]
struct GoogleUserInfo {
    #[serde(default)]
    email: Option<String>,
}

/// `GET /v1/gsc/oauth/callback` — validates single-use state, exchanges code for tokens,
/// encrypts and persists the project GSC connection, and redirects back to the dashboard.
pub async fn gsc_oauth_callback(
    State(state): State<AppState>,
    Query(query): Query<GscOAuthCallbackQuery>,
) -> impl IntoResponse {
    let state_token = query.state.as_deref().unwrap_or("").trim();
    if state_token.is_empty() {
        return Redirect::temporary("/?gsc_error=missing_state").into_response();
    }
    let cache_key = format!("gsc:oauth:state:{state_token}");
    let pending_bytes = state.cache.get_bytes(&cache_key).await;
    // Consume state immediately so callbacks cannot be replayed.
    let _ = state.cache.invalidate_prefix(&cache_key).await;

    let Ok(Some(bytes)) = pending_bytes else {
        return Redirect::temporary("/?gsc_error=expired_state").into_response();
    };
    let Ok(pending) = serde_json::from_slice::<PendingGscState>(&bytes) else {
        return Redirect::temporary("/?gsc_error=invalid_state").into_response();
    };

    if let Some(err) = query.error.as_deref().filter(|s| !s.is_empty()) {
        return Redirect::temporary(&append_query_param(&pending.return_to, "gsc_error", err))
            .into_response();
    }
    let Some(code) = query.code.as_deref().filter(|s| !s.is_empty()) else {
        return Redirect::temporary(&append_query_param(
            &pending.return_to,
            "gsc_error",
            "missing_code",
        ))
        .into_response();
    };
    let Some(provider) = resolve_gsc_provider(&state) else {
        return Redirect::temporary(&append_query_param(
            &pending.return_to,
            "gsc_error",
            "not_configured",
        ))
        .into_response();
    };

    let http = build_gsc_http_client();
    let token_res = http
        .post(&provider.token_url)
        .form(&[
            ("code", code),
            ("client_id", provider.client_id.as_str()),
            ("client_secret", provider.client_secret.as_str()),
            ("redirect_uri", pending.redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await;

    let token: GoogleTokenResponse = match token_res {
        Ok(resp) if resp.status().is_success() => match resp.json().await {
            Ok(t) => t,
            Err(_) => {
                return Redirect::temporary(&append_query_param(
                    &pending.return_to,
                    "gsc_error",
                    "token_parse_failed",
                ))
                .into_response();
            }
        },
        _ => {
            return Redirect::temporary(&append_query_param(
                &pending.return_to,
                "gsc_error",
                "token_exchange_failed",
            ))
            .into_response();
        }
    };

    let secret = signing_secret(&state);
    // Preserve any existing refresh token if Google omits it on re-consent.
    let existing = state
        .meta
        .get_project_gsc_connection(pending.project_id)
        .await
        .ok()
        .flatten();
    let encrypted_refresh = match token.refresh_token.as_deref().filter(|s| !s.is_empty()) {
        Some(rt) => match encrypt_token(&secret, pending.project_id, rt) {
            Ok(enc) => enc,
            Err(_) => {
                return Redirect::temporary(&append_query_param(
                    &pending.return_to,
                    "gsc_error",
                    "encrypt_failed",
                ))
                .into_response();
            }
        },
        None => match existing.as_ref() {
            Some(prev) => prev.encrypted_refresh_token.clone(),
            None => {
                return Redirect::temporary(&append_query_param(
                    &pending.return_to,
                    "gsc_error",
                    "missing_refresh_token",
                ))
                .into_response();
            }
        },
    };
    let encrypted_access = encrypt_token(&secret, pending.project_id, &token.access_token).ok();
    let expires_at_ms = token
        .expires_in
        .map(|secs| Utc::now().timestamp_millis() + secs.saturating_sub(60).max(60) * 1000);

    // Best-effort user email fetch for display in the connection badge.
    let google_email = match http
        .get(&provider.userinfo_url)
        .bearer_auth(&token.access_token)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => resp
            .json::<GoogleUserInfo>()
            .await
            .ok()
            .and_then(|u| u.email)
            .unwrap_or_default(),
        _ => String::new(),
    };

    // Best-effort auto-selection of a matching GSC site if the project already has a domain.
    let mut auto_site_url = existing.as_ref().and_then(|e| e.site_url.clone());
    if auto_site_url.is_none() {
        if let Ok(sites) = fetch_sites_with_token(&http, &provider.api_base_url, &token.access_token).await {
            if let Ok(Some(proj)) = state.meta.get_project(pending.project_id).await {
                auto_site_url = match_project_site(&sites, &proj.domain);
            }
            if auto_site_url.is_none() && sites.len() == 1 {
                auto_site_url = Some(sites[0].site_url.clone());
            }
        }
    }

    let brand_terms = existing
        .as_ref()
        .map(|e| e.brand_terms.clone())
        .unwrap_or_default();
    if state
        .meta
        .upsert_project_gsc_connection(
            pending.project_id,
            &google_email,
            auto_site_url.as_deref(),
            &brand_terms,
            &encrypted_refresh,
            encrypted_access.as_deref(),
            expires_at_ms,
        )
        .await
        .is_err()
    {
        return Redirect::temporary(&append_query_param(
            &pending.return_to,
            "gsc_error",
            "save_failed",
        ))
        .into_response();
    }

    let _ = state
        .cache
        .invalidate_prefix(&format!("gsc:report:{}:", pending.project_id))
        .await;
    Redirect::temporary(&append_query_param(&pending.return_to, "gsc", "connected")).into_response()
}

fn match_project_site(sites: &[GscSiteEntry], project_domain: &str) -> Option<String> {
    let clean = project_domain
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .trim_start_matches("www.")
        .to_string();
    if clean.is_empty() {
        return None;
    }
    sites
        .iter()
        .find(|s| {
            let u = s.site_url.to_ascii_lowercase();
            u == format!("sc-domain:{clean}")
                || u.contains(&format!("://{clean}/"))
                || u.contains(&format!("://www.{clean}/"))
                || u == format!("https://{clean}")
                || u == format!("http://{clean}")
        })
        .map(|s| s.site_url.clone())
}

async fn ensure_fresh_access_token_with_secret(
    meta: &Arc<dyn MetadataStore>,
    auth_secret: &str,
    provider: &ResolvedGscOAuth,
    conn: &ProjectGscConnectionRecord,
    force_refresh: bool,
) -> TrackdockResult<String> {
    let now_ms = Utc::now().timestamp_millis();
    if !force_refresh {
        if let (Some(ref enc_access), Some(exp)) = (&conn.encrypted_access_token, conn.token_expires_at_ms) {
            if exp > now_ms + 30_000 {
                if let Ok(tok) = decrypt_token(auth_secret, conn.project_id, enc_access) {
                    return Ok(tok);
                }
            }
        }
    }

    let refresh_token = decrypt_token(auth_secret, conn.project_id, &conn.encrypted_refresh_token)?;
    let http = build_gsc_http_client();
    let resp = http
        .post(&provider.token_url)
        .form(&[
            ("client_id", provider.client_id.as_str()),
            ("client_secret", provider.client_secret.as_str()),
            ("refresh_token", refresh_token.as_str()),
            ("grant_type", "refresh_token"),
        ])
        .send()
        .await
        .map_err(|e| TrackdockError::Internal(format!("Google token refresh failed: {e}")))?;

    if !resp.status().is_success() {
        let code = resp.status();
        return Err(TrackdockError::Unauthorized(format!(
            "Google Search Console authorization expired ({code}); please reconnect"
        )));
    }
    let parsed: GoogleTokenResponse = resp
        .json()
        .await
        .map_err(|e| TrackdockError::Internal(format!("invalid Google token refresh body: {e}")))?;

    let enc_access = encrypt_token(auth_secret, conn.project_id, &parsed.access_token)?;
    let exp_ms = parsed
        .expires_in
        .map(|secs| now_ms + secs.saturating_sub(60).max(60) * 1000);
    let _ = meta
        .upsert_project_gsc_connection(
            conn.project_id,
            &conn.google_email,
            conn.site_url.as_deref(),
            &conn.brand_terms,
            &conn.encrypted_refresh_token,
            Some(&enc_access),
            exp_ms,
        )
        .await;
    Ok(parsed.access_token)
}

async fn ensure_fresh_access_token(
    state: &AppState,
    provider: &ResolvedGscOAuth,
    conn: &ProjectGscConnectionRecord,
    force_refresh: bool,
) -> TrackdockResult<String> {
    let secret = signing_secret(state);
    ensure_fresh_access_token_with_secret(&state.meta, &secret, provider, conn, force_refresh).await
}

#[derive(Deserialize)]
struct GscSitesApiResponse {
    #[serde(default, rename = "siteEntry")]
    site_entry: Vec<GscSiteApiItem>,
}

#[derive(Deserialize)]
struct GscSiteApiItem {
    #[serde(rename = "siteUrl")]
    site_url: String,
    #[serde(default, rename = "permissionLevel")]
    permission_level: String,
}

fn format_google_api_error(status: reqwest::StatusCode, action: &str, body: &str) -> String {
    let mut reason: Option<String> = None;
    let mut detail: Option<String> = None;
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        if let Some(err) = v.get("error") {
            if let Some(msg) = err.get("message").and_then(Value::as_str) {
                detail = Some(msg.trim().to_string());
            } else if let Some(msg) = err.as_str() {
                detail = Some(msg.trim().to_string());
            }
            reason = err
                .get("errors")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|first| first.get("reason"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| {
                    err.get("status")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                });
        }
    }
    let clean_detail = detail
        .unwrap_or_default()
        .replace(['\r', '\n'], " ")
        .trim()
        .chars()
        .take(280)
        .collect::<String>();
    let reason_l = reason.as_deref().unwrap_or("").to_ascii_lowercase();
    let detail_l = clean_detail.to_ascii_lowercase();

    let hint = if status == reqwest::StatusCode::FORBIDDEN {
        if reason_l.contains("accessnotconfigured")
            || detail_l.contains("has not been used in project")
            || detail_l.contains("it is disabled")
        {
            " (Enable 'Google Search Console API' in Google Cloud Console for your OAuth project)"
        } else if reason_l.contains("insufficientpermissions")
            || detail_l.contains("insufficient authentication scopes")
            || detail_l.contains("insufficient permission")
        {
            " (Disconnect and reconnect GSC, ensuring the Search Console read permission checkbox is checked)"
        } else {
            ""
        }
    } else {
        ""
    };

    if !clean_detail.is_empty() {
        format!("Google Search Console returned HTTP {status} when {action}: {clean_detail}{hint}")
    } else {
        format!("Google Search Console returned HTTP {status} when {action}{hint}")
    }
}

async fn fetch_sites_with_token(
    http: &reqwest::Client,
    api_base_url: &str,
    access_token: &str,
) -> TrackdockResult<Vec<GscSiteEntry>> {
    let url = format!("{api_base_url}/webmasters/v3/sites");
    let resp = http
        .get(&url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| TrackdockError::Internal(format!("GSC sites request failed: {e}")))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let msg = format_google_api_error(status, "listing sites", &body);
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(TrackdockError::Unauthorized(msg));
        }
        return Err(TrackdockError::InvalidInput(msg));
    }
    let parsed: GscSitesApiResponse = resp
        .json()
        .await
        .map_err(|e| TrackdockError::Internal(format!("invalid GSC sites JSON: {e}")))?;
    let mut sites: Vec<GscSiteEntry> = parsed
        .site_entry
        .into_iter()
        .filter(|s| s.permission_level != "siteUnverifiedUser")
        .map(|s| GscSiteEntry {
            site_url: s.site_url,
            permission_level: s.permission_level,
        })
        .collect();
    sites.sort_by(|a, b| a.site_url.cmp(&b.site_url));
    Ok(sites)
}

/// `GET /v1/gsc/sites` — lists verified GSC properties for the connected Google account.
pub async fn list_gsc_sites(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let provider = resolve_gsc_provider(&state)
        .ok_or_else(|| TrackdockError::InvalidInput("Google OAuth is not configured".into()))?;
    let conn = state
        .meta
        .get_project_gsc_connection(project_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("Google Search Console is not connected".into()))?;
    let access_token = ensure_fresh_access_token(&state, &provider, &conn, false).await?;
    let http = build_gsc_http_client();
    let sites = match fetch_sites_with_token(&http, &provider.api_base_url, &access_token).await {
        Ok(s) => s,
        Err(TrackdockError::Unauthorized(_)) => {
            // Cached access token may have been invalidated before `token_expires_at_ms`; refresh once.
            let fresh_token = ensure_fresh_access_token(&state, &provider, &conn, true).await?;
            fetch_sites_with_token(&http, &provider.api_base_url, &fresh_token).await?
        }
        Err(e) => return Err(e.into()),
    };
    Ok(Json(json!({ "sites": sites })))
}

#[derive(Deserialize)]
pub struct UpdateGscConfigRequest {
    #[serde(default)]
    pub site_url: Option<String>,
    #[serde(default)]
    pub brand_terms: String,
}

/// `PUT /v1/gsc/config` — binds a GSC property (`site_url`) and optional brand keywords.
pub async fn update_gsc_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpdateGscConfigRequest>,
) -> Result<Json<GscStatusDto>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    if let Some(ref su) = req.site_url {
        let trimmed = su.trim();
        if !trimmed.is_empty()
            && !trimmed.starts_with("sc-domain:")
            && !trimmed.starts_with("https://")
            && !trimmed.starts_with("http://")
        {
            return Err(TrackdockError::InvalidInput(
                "site_url must start with sc-domain:, https://, or http://".into(),
            )
            .into());
        }
    }
    let updated = state
        .meta
        .update_project_gsc_config(project_id, req.site_url.as_deref(), &req.brand_terms)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("Google Search Console is not connected".into()))?;
    let _ = state
        .cache
        .invalidate_prefix(&format!("gsc:report:{project_id}:"))
        .await;
    let provider = resolve_gsc_provider(&state);
    let redirect_uri = resolve_gsc_redirect_uri(&state, &headers, provider.as_ref()).ok();
    Ok(Json(GscStatusDto {
        oauth_configured: provider.is_some(),
        connected: true,
        google_email: Some(updated.google_email),
        site_url: updated.site_url,
        brand_terms: updated.brand_terms,
        updated_at_ms: Some(updated.updated_at_ms),
        redirect_uri,
    }))
}

/// `DELETE /v1/gsc/connection` — disconnects GSC and purges encrypted tokens.
pub async fn delete_gsc_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let deleted = state.meta.delete_project_gsc_connection(project_id).await?;
    let _ = state
        .cache
        .invalidate_prefix(&format!("gsc:report:{project_id}:"))
        .await;
    Ok(Json(json!({ "deleted": deleted })))
}

#[derive(Deserialize)]
struct GscAnalyticsApiResponse {
    #[serde(default)]
    rows: Vec<GscRawRow>,
}

async fn query_gsc_dimension(
    http: &reqwest::Client,
    api_base_url: &str,
    access_token: &str,
    site_url: &str,
    start_date: &str,
    end_date: &str,
    dimension: &str,
    row_limit: u32,
) -> TrackdockResult<Vec<GscRawRow>> {
    let url = format!(
        "{api_base_url}/webmasters/v3/sites/{}/searchAnalytics/query",
        url_encode(site_url)
    );
    let body = json!({
        "startDate": start_date,
        "endDate": end_date,
        "dimensions": [dimension],
        "rowLimit": row_limit,
        "type": "web",
        // Include fresh preliminary data matching the Google Search Console web UI.
        "dataState": "all",
    });
    let resp = http
        .post(&url)
        .bearer_auth(access_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| TrackdockError::Internal(format!("GSC query failed: {e}")))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let msg = format_google_api_error(status, "querying search analytics", &body);
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(TrackdockError::Unauthorized(msg));
        }
        return Err(TrackdockError::InvalidInput(msg));
    }
    let parsed: GscAnalyticsApiResponse = resp
        .json()
        .await
        .map_err(|e| TrackdockError::Internal(format!("invalid GSC analytics JSON: {e}")))?;
    Ok(parsed.rows)
}

fn date_bounds_from_range(range: &DateRange) -> (NaiveDate, NaiveDate, NaiveDate, NaiveDate) {
    let start_dt = DateTime::from_timestamp_millis(range.start_ms).unwrap_or_else(Utc::now);
    let end_dt = DateTime::from_timestamp_millis(range.end_ms.saturating_sub(1)).unwrap_or_else(Utc::now);
    let start_date = start_dt.date_naive();
    let end_date = end_dt.date_naive().max(start_date);
    let span_days = (end_date - start_date).num_days().max(0) + 1;
    let prev_end = start_date - chrono::Duration::days(1);
    let prev_start = prev_end - chrono::Duration::days(span_days - 1);
    (start_date, end_date, prev_start, prev_end)
}

#[derive(Deserialize)]
pub struct GscReportRequest {
    pub range: DateRange,
    #[serde(default)]
    pub force_refresh: bool,
}

/// Shared report loader used by both `POST /v1/gsc/report` and MCP `query_gsc_*` tools.
pub async fn load_gsc_report_with_runtime(
    meta: &Arc<dyn MetadataStore>,
    events: &Arc<dyn EventStore>,
    runtime: &GscRuntime,
    project_id: Uuid,
    range: &DateRange,
    force_refresh: bool,
) -> TrackdockResult<GscReportResult> {
    range.validate()?;
    let provider = resolve_gsc_provider_from_config(&runtime.config)
        .ok_or_else(|| TrackdockError::InvalidInput("Google OAuth is not configured".into()))?;
    let conn = meta
        .get_project_gsc_connection(project_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("Google Search Console is not connected".into()))?;
    let site_url = conn
        .site_url
        .clone()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            TrackdockError::InvalidInput(
                "select a Google Search Console site property before querying reports".into(),
            )
        })?;

    let (start_d, end_d, prev_start_d, prev_end_d) = date_bounds_from_range(range);
    let start_str = start_d.format("%Y-%m-%d").to_string();
    let end_str = end_d.format("%Y-%m-%d").to_string();
    let prev_start_str = prev_start_d.format("%Y-%m-%d").to_string();
    let prev_end_str = prev_end_d.format("%Y-%m-%d").to_string();

    let cache_key = format!(
        "gsc:report:{project_id}:{}:{start_str}:{end_str}:{}",
        blake3::hash(site_url.as_bytes()).to_hex(),
        blake3::hash(conn.brand_terms.as_bytes()).to_hex(),
    );
    if !force_refresh {
        if let Ok(Some(bytes)) = runtime.cache.get_bytes(&cache_key).await {
            if let Ok(cached) = serde_json::from_slice::<GscReportResult>(&bytes) {
                return Ok(cached);
            }
        }
    }

    let access_token =
        ensure_fresh_access_token_with_secret(meta, &runtime.auth_secret, &provider, &conn, false)
            .await?;
    let http = build_gsc_http_client();
    let base = provider.api_base_url.as_str();

    let geo_q = GeoPagesQuery {
        project_id,
        range: range.clone(),
        limit: 200,
    };
    let pages_q = PagesQuery {
        project_id,
        range: range.clone(),
        limit: 200,
    };

    let (
        curr_daily,
        prev_daily,
        curr_queries,
        prev_queries,
        curr_pages,
        prev_pages,
        devices,
        countries,
        site_pages_res,
        geo_pages_res,
        project_res,
    ) = tokio::join!(
        query_gsc_dimension(&http, base, &access_token, &site_url, &start_str, &end_str, "date", 500),
        query_gsc_dimension(&http, base, &access_token, &site_url, &prev_start_str, &prev_end_str, "date", 500),
        query_gsc_dimension(&http, base, &access_token, &site_url, &start_str, &end_str, "query", 250),
        query_gsc_dimension(&http, base, &access_token, &site_url, &prev_start_str, &prev_end_str, "query", 250),
        query_gsc_dimension(&http, base, &access_token, &site_url, &start_str, &end_str, "page", 200),
        query_gsc_dimension(&http, base, &access_token, &site_url, &prev_start_str, &prev_end_str, "page", 200),
        query_gsc_dimension(&http, base, &access_token, &site_url, &start_str, &end_str, "device", 10),
        query_gsc_dimension(&http, base, &access_token, &site_url, &start_str, &end_str, "country", 50),
        events.query_pages(&pages_q),
        events.query_geo_pages(&geo_q),
        meta.get_project(project_id),
    );

    let proj = project_res?.unwrap_or(trackdock_core::ProjectRecord {
        id: project_id,
        org_id: Uuid::nil(),
        slug: String::new(),
        name: String::new(),
        project_type: Default::default(),
        timezone: "UTC".into(),
        domain: String::new(),
        cors_origins: vec![],
        security: None,
        retention_days: 365,
    });
    let brand_terms = resolve_brand_terms(&conn.brand_terms, &proj.name, &proj.domain);

    let report = build_gsc_report(
        site_url,
        start_str,
        end_str,
        Utc::now().timestamp_millis(),
        brand_terms,
        &curr_daily?,
        &prev_daily?,
        &curr_queries?,
        &prev_queries?,
        &curr_pages?,
        &prev_pages?,
        &devices?,
        &countries?,
        &site_pages_res?.pages,
        &geo_pages_res?.pages,
    );

    if let Ok(bytes) = serde_json::to_vec(&report) {
        let _ = runtime
            .cache
            .set_bytes(&cache_key, bytes, GSC_REPORT_CACHE_TTL)
            .await;
    }
    Ok(report)
}

pub async fn load_gsc_report(
    state: &AppState,
    project_id: Uuid,
    range: &DateRange,
    force_refresh: bool,
) -> TrackdockResult<GscReportResult> {
    let runtime = GscRuntime::from_state(state);
    load_gsc_report_with_runtime(&state.meta, &state.events, &runtime, project_id, range, force_refresh).await
}

/// `POST /v1/gsc/report` — returns cached GSC report correlated with Trackdock GEO & revenue.
pub async fn query_gsc_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GscReportRequest>,
) -> Result<Json<GscReportResult>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let report = load_gsc_report(&state, project_id, &req.range, req.force_refresh).await?;
    Ok(Json(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_gcm_token_round_trip_binds_project_id() {
        let secret = "synthetic_auth_secret_for_gsc_unit_test_0123456789";
        let p1 = Uuid::now_v7();
        let p2 = Uuid::now_v7();
        let enc = encrypt_token(secret, p1, "1//synthetic-refresh-token").unwrap();
        assert!(enc.starts_with("v1:"));
        assert!(!enc.contains("synthetic-refresh-token"));
        assert_eq!(
            decrypt_token(secret, p1, &enc).unwrap(),
            "1//synthetic-refresh-token"
        );
        // Cross-project AAD mismatch must fail decryption.
        assert!(decrypt_token(secret, p2, &enc).is_err());
        // Wrong secret must fail decryption.
        assert!(decrypt_token("wrong_secret", p1, &enc).is_err());
    }

    #[test]
    fn resolves_shared_google_and_dedicated_gsc_redirect_uris() {
        assert_eq!(default_gsc_callback_path(false), "/v1/auth/oauth/google/callback");
        assert_eq!(default_gsc_callback_path(true), "/v1/gsc/oauth/callback");

        let mut shared_cfg = TrackdockConfig::from_lookup(|_| None).unwrap();
        shared_cfg.oauth.google = Some(OAuthProviderConfig {
            client_id: "google_cid".into(),
            client_secret: "google_secret".into(),
            redirect_uri: Some("https://analytics.example.test/v1/auth/oauth/google/callback".into()),
            auth_url: None,
            token_url: None,
            userinfo_url: None,
            emails_url: None,
        });
        let shared = resolve_gsc_provider_from_config(&shared_cfg).unwrap();
        assert!(!shared.is_dedicated);
        assert_eq!(
            shared.redirect_uri.as_deref(),
            Some("https://analytics.example.test/v1/auth/oauth/google/callback")
        );

        shared_cfg.oauth.gsc = Some(OAuthProviderConfig {
            client_id: "gsc_cid".into(),
            client_secret: "gsc_secret".into(),
            redirect_uri: None,
            auth_url: None,
            token_url: None,
            userinfo_url: None,
            emails_url: None,
        });
        let dedicated = resolve_gsc_provider_from_config(&shared_cfg).unwrap();
        assert!(dedicated.is_dedicated);
        assert_eq!(dedicated.redirect_uri, None);
    }

    #[test]
    fn formats_google_403_errors_with_actionable_hints() {
        let disabled_body = r#"{"error":{"code":403,"message":"Google Search Console API has not been used in project 123 before or it is disabled.","errors":[{"reason":"accessNotConfigured"}]}}"#;
        let msg = format_google_api_error(
            reqwest::StatusCode::FORBIDDEN,
            "listing sites",
            disabled_body,
        );
        assert!(msg.contains("has not been used in project 123"));
        assert!(msg.contains("Enable 'Google Search Console API'"));

        let scope_body = r#"{"error":{"code":403,"message":"Request had insufficient authentication scopes.","errors":[{"reason":"insufficientPermissions"}]}}"#;
        let msg2 = format_google_api_error(
            reqwest::StatusCode::FORBIDDEN,
            "listing sites",
            scope_body,
        );
        assert!(msg2.contains("insufficient authentication scopes"));
        assert!(msg2.contains("Disconnect and reconnect GSC"));
    }
}
