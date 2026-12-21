use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::http::{header, HeaderMap};
use moka::future::Cache;
use trackdock_core::{
    ClientMode, ClientRecord, InstanceSettings, MetadataStore, OrgRole, TrackdockError,
    TrackdockResult, UserRecord,
};
use trackdock_ingest::{verify_hmac_sha256_hex, verify_secret};
use uuid::Uuid;

use crate::{ApiError, AppState};

fn secret_verify_cache() -> &'static Cache<[u8; 32], ()> {
    static CACHE: OnceLock<Cache<[u8; 32], ()>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Cache::builder()
            .max_capacity(4_096)
            .time_to_live(Duration::from_secs(300))
            .build()
    })
}

fn secret_cache_key(plain: &str, stored: &str) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"trackdock:secret-verify-cache:v1:");
    hasher.update(stored.as_bytes());
    hasher.update(&[0]);
    hasher.update(plain.as_bytes());
    *hasher.finalize().as_bytes()
}

/// Async, cached secret verification for hot-path API client, MCP, and crawler secrets.
/// - Offloads CPU-intensive migrated `openpanel_scrypt:` hashes to `spawn_blocking`.
/// - Caches only positive matches keyed by BLAKE3(stored || 0 || plain) so brute-force
///   probes cannot evict valid entries and rotated hashes invalidate immediately.
pub async fn verify_secret_cached(plain: &str, stored: &str) -> bool {
    if stored.is_empty() || plain.is_empty() {
        return false;
    }
    let key = secret_cache_key(plain, stored);
    let cache = secret_verify_cache();
    if cache.get(&key).await.is_some() {
        return true;
    }
    let ok = if stored.starts_with("openpanel_scrypt:") {
        let plain = plain.to_owned();
        let stored = stored.to_owned();
        tokio::task::spawn_blocking(move || verify_secret(&plain, &stored))
            .await
            .unwrap_or(false)
    } else {
        verify_secret(plain, stored)
    };
    if ok {
        cache.insert(key, ()).await;
    }
    ok
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessScope {
    Write,
    Read,
    Root,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequiredOrgRole {
    Read,
    Write,
    Admin,
    Owner,
}

impl RequiredOrgRole {
    pub fn satisfied_by(self, role: OrgRole) -> bool {
        match self {
            Self::Read => true,
            Self::Write => role.can_write_analytics(),
            Self::Admin => role.can_manage_org(),
            Self::Owner => role == OrgRole::Owner,
        }
    }
}

/// Returns true by default (`TRACKDOCK_REQUIRE_AUTH=true`) or once any user account exists.
/// Anonymous dashboard access is only permitted when an operator explicitly sets
/// `TRACKDOCK_REQUIRE_AUTH=false` on a fresh instance with zero registered users.
pub async fn is_auth_enforced(state: &AppState) -> Result<bool, ApiError> {
    if state.config.require_auth {
        return Ok(true);
    }
    Ok(state.meta.count_users().await? > 0)
}

pub fn require_bearer_user_id(state: &AppState, headers: &HeaderMap) -> Result<Uuid, ApiError> {
    extract_bearer_user_id(headers, &signing_secret(state))
        .ok_or_else(|| TrackdockError::Unauthorized("authentication required".into()).into())
}

/// Resolves the authenticated Bearer user from storage and enforces that the account is still active.
pub async fn require_active_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<UserRecord, ApiError> {
    let user_id = require_bearer_user_id(state, headers)?;
    let user = state
        .meta
        .get_user(user_id)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("authentication required".into()))?;
    if user.disabled_at_ms.is_some() {
        return Err(TrackdockError::Unauthorized("account is disabled".into()).into());
    }
    Ok(user)
}

/// Enforces that the caller is an active global Instance Administrator.
pub async fn require_instance_admin(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<UserRecord, ApiError> {
    let user = require_active_user(state, headers).await?;
    if !user.is_instance_admin {
        return Err(
            TrackdockError::Unauthorized("instance admin privileges required".into()).into(),
        );
    }
    Ok(user)
}

/// Loads effective runtime instance settings (DB overrides in `system_state`, falling back to env config).
pub async fn effective_instance_settings(state: &AppState) -> Result<InstanceSettings, ApiError> {
    Ok(state
        .meta
        .get_instance_settings(
            state.config.allow_registration,
            state.config.allow_invitation,
        )
        .await?)
}

pub async fn require_org_membership(
    state: &AppState,
    headers: &HeaderMap,
    org_id: Uuid,
    required: RequiredOrgRole,
) -> Result<(Uuid, OrgRole), ApiError> {
    let user = require_active_user(state, headers).await?;
    let user_id = user.id;
    let role = state
        .meta
        .get_member_role(org_id, user_id)
        .await?
        .ok_or_else(|| {
            TrackdockError::Unauthorized("you do not belong to this organization".into())
        })?;
    if !required.satisfied_by(role) {
        return Err(TrackdockError::Unauthorized(format!(
            "organization role '{}' is not permitted for this operation",
            role.as_str()
        ))
        .into());
    }
    Ok((user_id, role))
}

/// Resolves client credentials from `trackdock-client-id` / `openpanel-client-id` headers
/// (plus optional fallback `cid`) and enforces OpenPanel-compatible `ClientMode`, secret,
/// and multi-tenant organization membership / RBAC rules.
pub async fn resolve_client_with_scope(
    state: &AppState,
    headers: &HeaderMap,
    fallback_cid: Option<String>,
    scope: AccessScope,
) -> Result<ClientRecord, ApiError> {
    let required_role = match scope {
        AccessScope::Write | AccessScope::Read => RequiredOrgRole::Read,
        AccessScope::Root => RequiredOrgRole::Admin,
    };
    resolve_client_with_role(state, headers, fallback_cid, scope, required_role).await
}

pub async fn resolve_client_with_role(
    state: &AppState,
    headers: &HeaderMap,
    fallback_cid: Option<String>,
    scope: AccessScope,
    required_role: RequiredOrgRole,
) -> Result<ClientRecord, ApiError> {
    let header_cid = headers
        .get("trackdock-client-id")
        .or_else(|| headers.get("openpanel-client-id"))
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);

    let client_id = header_cid.or(fallback_cid).ok_or_else(|| {
        TrackdockError::Unauthorized(
            "missing client_id (header trackdock-client-id / openpanel-client-id)".into(),
        )
    })?;

    let client = state
        .meta
        .resolve_client(&client_id)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("unknown or revoked client_id".into()))?;

    // Public ingestion (`/track`, replay ingest, crawler ingest) only authenticates via client_id
    // so browser SDKs never require a user session token, while still enforcing Write/Root mode.
    if scope == AccessScope::Write {
        if !matches!(client.mode, ClientMode::Write | ClientMode::Root) {
            return Err(TrackdockError::Unauthorized(format!(
                "client mode '{:?}' is not permitted for ingestion",
                client.mode
            ))
            .into());
        }
        return Ok(client);
    }

    // 1. If a valid signed Bearer session token is provided, enforce strict tenant membership
    //    and role checks against the project's owning organization.
    //    Authenticated org members are not blocked if the default Root client was revoked and
    //    only a Read/Write client remains, because their authorization comes from org RBAC.
    if let Some(user_id) = extract_bearer_user_id(headers, &signing_secret(state)) {
        let project = state
            .meta
            .get_project(client.project_id)
            .await?
            .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
        let role = state
            .meta
            .get_member_role(project.org_id, user_id)
            .await?
            .ok_or_else(|| {
                TrackdockError::Unauthorized(
                    "access denied: project belongs to another organization".into(),
                )
            })?;
        if !required_role.satisfied_by(role) {
            return Err(TrackdockError::Unauthorized(format!(
                "organization role '{}' is not permitted for this operation",
                role.as_str()
            ))
            .into());
        }
        return Ok(client);
    }

    // For non-Bearer callers (API keys or anonymous local dev), enforce ClientMode strictly.
    let mode_ok = match scope {
        AccessScope::Write => matches!(client.mode, ClientMode::Write | ClientMode::Root),
        AccessScope::Read => matches!(client.mode, ClientMode::Read | ClientMode::Root),
        AccessScope::Root => matches!(client.mode, ClientMode::Root),
    };
    if !mode_ok {
        return Err(TrackdockError::Unauthorized(format!(
            "client mode '{:?}' is not permitted for this operation",
            client.mode
        ))
        .into());
    }

    // 2. Programmatic server-to-server / MCP access: verify `trackdock-client-secret` for
    //    protected clients (those minted with a non-empty secret_hash).
    //    Security invariant: a Read-only API key must never satisfy Write/Admin/Owner endpoints.
    if !client.secret_hash.is_empty() {
        if required_role != RequiredOrgRole::Read && client.mode != ClientMode::Root {
            return Err(TrackdockError::Unauthorized(
                "root client key required for write or admin operations".into(),
            )
            .into());
        }
        let provided_secret = headers
            .get("trackdock-client-secret")
            .or_else(|| headers.get("openpanel-client-secret"))
            .and_then(|v| v.to_str().ok());

        match provided_secret {
            Some(sec) if verify_secret_cached(sec, &client.secret_hash).await => return Ok(client),
            _ => {
                return Err(TrackdockError::Unauthorized(
                    "missing or invalid trackdock-client-secret for protected client".into(),
                )
                .into());
            }
        }
    }

    // 3. Once any user exists (multi-tenant mode active), default secret-less clients cannot
    //    read or manage projects anonymously — callers must authenticate with a Bearer token
    //    or a protected client secret.
    if is_auth_enforced(state).await? {
        return Err(TrackdockError::Unauthorized(
            "authentication required: supply Authorization Bearer token or protected client secret"
                .into(),
        )
        .into());
    }

    Ok(client)
}

pub async fn resolve_read_project(state: &AppState, headers: &HeaderMap) -> Result<Uuid, ApiError> {
    let client =
        resolve_client_with_role(state, headers, None, AccessScope::Read, RequiredOrgRole::Read)
            .await?;
    Ok(client.project_id)
}

pub async fn resolve_write_project(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Uuid, ApiError> {
    let client = resolve_client_with_role(
        state,
        headers,
        None,
        AccessScope::Read,
        RequiredOrgRole::Write,
    )
    .await?;
    Ok(client.project_id)
}

pub async fn resolve_admin_project(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Uuid, ApiError> {
    let client = resolve_client_with_role(
        state,
        headers,
        None,
        AccessScope::Root,
        RequiredOrgRole::Admin,
    )
    .await?;
    Ok(client.project_id)
}

/// Resolves the HMAC session signing secret once at startup:
/// 1. Uses `TRACKDOCK_AUTH_SECRET` if explicitly configured (rejecting empty or placeholder values).
/// 2. Otherwise generates a persistent 256-bit CSPRNG secret stored in `system_state`.
pub async fn resolve_or_create_auth_secret(
    meta: &Arc<dyn MetadataStore>,
) -> TrackdockResult<String> {
    if let Ok(raw) = std::env::var("TRACKDOCK_AUTH_SECRET") {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(TrackdockError::InvalidInput(
                "TRACKDOCK_AUTH_SECRET must not be empty when set".into(),
            ));
        }
        let lower = trimmed.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "change-me-in-production" | "changeme" | "secret" | "password"
        ) || trimmed.len() < 16
        {
            return Err(TrackdockError::InvalidInput(
                "TRACKDOCK_AUTH_SECRET is too weak; provide a random secret of at least 16 chars"
                    .into(),
            ));
        }
        return Ok(trimmed.to_string());
    }

    const KEY: &str = "auth_signing_secret";
    if let Some(existing) = meta.get_system_state(KEY).await? {
        if existing.len() >= 32 {
            return Ok(existing);
        }
    }
    let generated = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    meta.set_system_state(KEY, &generated).await?;
    meta.get_system_state(KEY)
        .await?
        .filter(|v| v.len() >= 32)
        .ok_or_else(|| TrackdockError::Internal("invalid persisted auth secret".into()))
}

/// Picks the best default client for UI bootstrapping (Root > Read > Write).
pub fn pick_preferred_client_id(clients: &[ClientRecord]) -> Option<String> {
    clients
        .iter()
        .filter(|c| c.is_active())
        .min_by_key(|c| match c.mode {
            ClientMode::Root => 0,
            ClientMode::Read => 1,
            ClientMode::Write => 2,
        })
        .map(|c| c.client_id.clone())
}

pub fn signing_secret(state: &AppState) -> String {
    state.auth_secret.clone()
}

/// Issues a compact HMAC-SHA256 signed bearer token (`<user_id>.<exp_ms>.<sig_hex>`).
pub fn issue_session_token(user_id: Uuid, ttl_ms: i64, secret: &str) -> String {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    let exp = chrono::Utc::now().timestamp_millis() + ttl_ms;
    let payload = format!("{user_id}.{exp}");
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
    mac.update(payload.as_bytes());
    let sig = hex::encode(mac.finalize().into_bytes());
    format!("{payload}.{sig}")
}

pub fn extract_bearer_user_id(headers: &HeaderMap, secret: &str) -> Option<Uuid> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())?;
    let token = raw.strip_prefix("Bearer ")?.trim();
    verify_session_token(token, secret)
}

pub fn verify_session_token(token: &str, secret: &str) -> Option<Uuid> {
    if secret.trim().is_empty() {
        return None;
    }
    let mut parts = token.split('.');
    let uid_str = parts.next()?;
    let exp_str = parts.next()?;
    let sig = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let exp: i64 = exp_str.parse().ok()?;
    if chrono::Utc::now().timestamp_millis() > exp {
        return None;
    }
    let payload = format!("{uid_str}.{exp_str}");
    if !verify_hmac_sha256_hex(payload.as_bytes(), sig, secret) {
        return None;
    }
    Uuid::parse_str(uid_str).ok()
}

const PASSWORD_ROUNDS: std::num::NonZeroU32 = std::num::NonZeroU32::new(600_000).unwrap();

pub(crate) fn hash_password(password: &str) -> String {
    let salt = Uuid::new_v4();
    let mut bytes = [0; 32];
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        PASSWORD_ROUNDS,
        salt.as_bytes(),
        password.as_bytes(),
        &mut bytes,
    );
    format!(
        "pbkdf2-sha256:{PASSWORD_ROUNDS}:{}:{}",
        salt.simple(),
        hex::encode(bytes)
    )
}

pub(crate) fn verify_password(password: &str, stored: &str) -> bool {
    if stored.starts_with("oauth-disabled:") {
        return false;
    }
    let Some(params) = stored.strip_prefix("pbkdf2-sha256:") else {
        return verify_secret(password, stored);
    };
    let mut parts = params.split(':');
    let (Some(rounds), Some(salt), Some(hash), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let (Ok(salt), Ok(bytes)) = (Uuid::parse_str(salt), hex::decode(hash)) else {
        return false;
    };
    rounds == PASSWORD_ROUNDS.to_string()
        && bytes.len() == 32
        && ring::pbkdf2::verify(
            ring::pbkdf2::PBKDF2_HMAC_SHA256,
            PASSWORD_ROUNDS,
            salt.as_bytes(),
            password.as_bytes(),
            &bytes,
        )
        .is_ok()
}

#[test]
fn versioned_password_storage() {
    let hash = hash_password("synthetic_password");
    assert!(hash.starts_with("pbkdf2-sha256:"));
    assert!(verify_password("synthetic_password", &hash));
    assert!(!verify_password("other", &hash));
    assert!(verify_password(
        "synthetic_password",
        &trackdock_ingest::hash_secret("synthetic_password")
    ));
}

#[tokio::test]
async fn verify_secret_cached_handles_blake3_scrypt_and_rotation() {
    let blake3_hash = trackdock_ingest::hash_secret("td_sec_synthetic_cache_1");
    assert!(verify_secret_cached("td_sec_synthetic_cache_1", &blake3_hash).await);
    // Second call hits Moka cache cleanly.
    assert!(verify_secret_cached("td_sec_synthetic_cache_1", &blake3_hash).await);
    // Invalid secret is rejected and never cached.
    assert!(!verify_secret_cached("td_sec_wrong", &blake3_hash).await);
    // Rotated hash invalidates immediately because stored hash is part of the cache key.
    let rotated = trackdock_ingest::hash_secret("td_sec_synthetic_cache_2");
    assert!(!verify_secret_cached("td_sec_synthetic_cache_1", &rotated).await);

    // Migrated OpenPanel scrypt hash offloads to spawn_blocking and caches positive match.
    let scrypt_hash = "openpanel_scrypt:0123456789abcdef0123456789abcdef.0ec025b84ba378f8f5c6e9fe8d6acdd000f81f6da6847f1eb9a2a0deb34e3133";
    assert!(verify_secret_cached("sec_bench_root_1234567890", scrypt_hash).await);
    assert!(verify_secret_cached("sec_bench_root_1234567890", scrypt_hash).await);
    assert!(!verify_secret_cached("wrong_scrypt_secret", scrypt_hash).await);
}
