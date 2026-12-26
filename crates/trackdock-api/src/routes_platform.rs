use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use trackdock_core::{
    mask_webhook_secret_hint, AiObservabilityResult, AlertDeliveryRecord, AlertRuleRecord,
    ClientMode, ClientRecord, DashboardRecord, DateRange, MetricAgg, MetricsQuery,
    OrgInviteRecord, OrgMemberRecord, OrgMembershipSummary, OrgRole, OrganizationRecord,
    PaymentWebhookProvider, ProjectRecord, ProjectSettings, ProjectType, ReplaySegment,
    ReplaySessionSummary, SeriesSpec, ShareLinkRecord, TimeBucket, TrackdockError, TrendQuery,
};
use trackdock_ingest::{
    clamp_timestamp_ms, hash_secret, parse_dodo_webhook, parse_polar_webhook, parse_stripe_webhook,
    verify_hmac_sha256_hex, verify_polar_standard_webhook, verify_secret, verify_standard_webhook,
    verify_stripe_signature,
};
use trackdock_worker::{
    build_safe_webhook_client, dispatch_alert_channels, validate_outbound_webhook_url,
    TriggeredAlert, WorkerItem,
};
use uuid::Uuid;

use crate::auth::{
    effective_instance_settings, extract_bearer_user_id, is_auth_enforced, issue_session_token,
    pick_preferred_client_id, require_active_user, require_bearer_user_id, require_org_membership,
    resolve_admin_project, resolve_client_with_scope, resolve_read_project, resolve_write_project,
    signing_secret, AccessScope, RequiredOrgRole,
};
use crate::mcp::{decode_mcp_token, handle_mcp_jsonrpc_with_ctx, McpContext};
use crate::{ApiError, AppState};

// ---------------------------------------------------------------------------
// Projects CRUD
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct ProjectWithDefaultClient {
    #[serde(flatten)]
    project: ProjectRecord,
    default_client_id: Option<String>,
    sdk_client_id: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct ListProjectsQuery {
    pub org_id: Option<Uuid>,
}

pub async fn list_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListProjectsQuery>,
) -> Result<Json<Value>, ApiError> {
    let _ = state.meta.ensure_default_project().await?;
    let secret = signing_secret(&state);

    let projects = if let Some(user_id) = extract_bearer_user_id(&headers, &secret) {
        if let Some(org_id) = query.org_id {
            if state.meta.get_member_role(org_id, user_id).await?.is_none() {
                return Err(TrackdockError::Unauthorized(
                    "you do not belong to this organization".into(),
                )
                .into());
            }
            state.meta.list_projects_for_org(org_id).await?
        } else {
            state.meta.list_projects_for_user(user_id).await?
        }
    } else if is_auth_enforced(&state).await? {
        return Err(TrackdockError::Unauthorized("authentication required".into()).into());
    } else if let Some(org_id) = query.org_id {
        state.meta.list_projects_for_org(org_id).await?
    } else {
        state.meta.list_projects().await?
    };

    let mut out = Vec::with_capacity(projects.len());
    for project in projects {
        let clients = state.meta.list_clients(project.id).await?;
        let default_client_id = pick_preferred_client_id(&clients);
        // SDK snippets are public. Never fall back to the dashboard's management client.
        let sdk_client_id = clients
            .iter()
            .find(|client| client.mode == ClientMode::Write && client.is_active())
            .map(|client| client.client_id.clone());
        out.push(ProjectWithDefaultClient {
            sdk_client_id,
            project,
            default_client_id,
        });
    }
    Ok(Json(json!({ "projects": out })))
}

#[derive(Deserialize)]
pub struct CreateProjectRequest {
    pub org_id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub project_type: ProjectType,
    pub timezone: Option<String>,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub cors_origins: Vec<String>,
    #[serde(default = "default_retention")]
    pub retention_days: u32,
}

impl CreateProjectRequest {
    fn settings(&self) -> Result<ProjectSettings<'_>, TrackdockError> {
        if let Some(zone) = &self.timezone {
            trackdock_core::validate_timezone(zone)?;
        }
        let name = self.name.trim();
        if name.is_empty() || name.len() > 100 {
            return Err(TrackdockError::InvalidInput(
                "project name must be between 1 and 100 characters".into(),
            ));
        }
        Ok(ProjectSettings {
            name,
            project_type: self.project_type,
            timezone: self.timezone.as_deref(),
            domain: self.domain.trim(),
            cors_origins: &self.cors_origins,
            retention_days: self.retention_days,
        })
    }
}

fn default_retention() -> u32 {
    365
}

pub async fn create_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateProjectRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let _ingest = state.dispatcher.begin_ingest().await;
    let settings = req.settings()?;

    let secret = signing_secret(&state);
    let (project, created_client) = if let Some(user_id) = extract_bearer_user_id(&headers, &secret)
    {
        let target_org_id = if let Some(oid) = req.org_id {
            let role = state
                .meta
                .get_member_role(oid, user_id)
                .await?
                .ok_or_else(|| {
                    TrackdockError::Unauthorized("you do not belong to this organization".into())
                })?;
            if !role.can_manage_org() {
                return Err(TrackdockError::Unauthorized(
                    "only organization owners or admins can create projects".into(),
                )
                .into());
            }
            oid
        } else {
            let orgs = state.meta.list_user_orgs(user_id).await?;
            orgs.into_iter()
                .find(|m| m.role.can_manage_org())
                .map(|m| m.org.id)
                .ok_or_else(|| {
                    TrackdockError::Unauthorized(
                        "only organization owners or admins can create projects".into(),
                    )
                })?
        };
        if state
            .meta
            .get_org(target_org_id)
            .await?
            .is_some_and(|o| o.status == "suspended")
        {
            return Err(TrackdockError::Unauthorized("organization is suspended".into()).into());
        }
        state
            .meta
            .create_project_in_org(target_org_id, settings)
            .await?
    } else if is_auth_enforced(&state).await? {
        return Err(TrackdockError::Unauthorized("authentication required".into()).into());
    } else if let Some(oid) = req.org_id {
        if state
            .meta
            .get_org(oid)
            .await?
            .is_some_and(|o| o.status == "suspended")
        {
            return Err(TrackdockError::Unauthorized("organization is suspended".into()).into());
        }
        state.meta.create_project_in_org(oid, settings).await?
    } else {
        state.meta.create_project(settings).await?
    };

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "project": project,
            "client": sanitize_client(&created_client.client),
            "client_secret": created_client.client_secret,
        })),
    ))
}

pub async fn update_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Json(req): Json<CreateProjectRequest>,
) -> Result<Json<ProjectRecord>, ApiError> {
    let authed_pid = resolve_admin_project(&state, &headers).await?;
    if authed_pid != project_id {
        return Err(TrackdockError::Unauthorized("cannot modify another project".into()).into());
    }
    let settings = req.settings()?;
    let updated = state
        .meta
        .update_project(project_id, settings)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
    Ok(Json(updated))
}

#[derive(Deserialize)]
pub struct TransferProjectRequest {
    pub target_org_id: Uuid,
}

pub async fn transfer_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Json(req): Json<TransferProjectRequest>,
) -> Result<Json<ProjectRecord>, ApiError> {
    let project = state
        .meta
        .get_project(project_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;

    // Cross-org transfers require Admin/Owner membership in BOTH source and target organizations
    // so neither a project API key nor a single-org admin can push or pull projects across tenants.
    if is_auth_enforced(&state).await?
        || extract_bearer_user_id(&headers, &signing_secret(&state)).is_some()
    {
        require_org_membership(&state, &headers, project.org_id, RequiredOrgRole::Admin).await?;
        require_org_membership(&state, &headers, req.target_org_id, RequiredOrgRole::Admin).await?;
    }

    let updated = state
        .meta
        .transfer_project(project_id, req.target_org_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
    Ok(Json(updated))
}

pub async fn delete_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let authed_pid = resolve_admin_project(&state, &headers).await?;
    if authed_pid != project_id {
        return Err(TrackdockError::Unauthorized("cannot delete another project".into()).into());
    }
    let proj = state
        .meta
        .get_project(project_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
    let _guard = state
        .dispatcher
        .prepare_erasure(&[project_id], None)
        .await?;
    if state.meta.list_projects_for_org(proj.org_id).await?.len() <= 1 {
        return Err(TrackdockError::InvalidInput(
            "cannot delete the last remaining project in an organization".into(),
        )
        .into());
    }
    state.events.delete_project_data(project_id).await?;
    crate::cache::invalidate_project_queries(&state.cache, project_id).await;
    let deleted = state.meta.delete_project(project_id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("project not found".into()).into());
    }
    reload_alerts(&state).await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Clients (API Keys) CRUD & Revocation
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct SafeClientDto {
    id: Uuid,
    project_id: Uuid,
    name: String,
    client_id: String,
    mode: ClientMode,
    cors_origins: Vec<String>,
    has_secret: bool,
    disabled: bool,
    expires_at: Option<i64>,
}

fn sanitize_client(c: &ClientRecord) -> SafeClientDto {
    SafeClientDto {
        id: c.id,
        project_id: c.project_id,
        name: c.name.clone(),
        client_id: c.client_id.clone(),
        mode: c.mode,
        cors_origins: c.cors_origins.clone(),
        has_secret: !c.secret_hash.is_empty(),
        disabled: c.disabled,
        expires_at: c.expires_at,
    }
}

pub async fn list_clients(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let clients: Vec<SafeClientDto> = state
        .meta
        .list_clients(project_id)
        .await?
        .iter()
        .map(sanitize_client)
        .collect();
    Ok(Json(json!({ "clients": clients })))
}

#[derive(Deserialize)]
pub struct CreateClientRequest {
    pub name: String,
    pub mode: ClientMode,
    #[serde(default)]
    pub cors_origins: Vec<String>,
}

pub async fn create_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateClientRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let client = resolve_client_with_scope(&state, &headers, None, AccessScope::Root).await?;
    let name = req.name.trim();
    if name.is_empty() || name.len() > 100 {
        return Err(TrackdockError::InvalidInput(
            "client name must be between 1 and 100 characters".into(),
        )
        .into());
    }
    let created = state
        .meta
        .create_client(client.project_id, name, req.mode, &req.cors_origins)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "client": sanitize_client(&created.client),
            "client_secret": created.client_secret,
        })),
    ))
}

pub async fn edit_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(policy): Json<trackdock_core::ClientPolicy>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_client_with_scope(&state, &headers, None, AccessScope::Root).await?;
    if caller.id == id && (policy.disabled || policy.expires_at.is_some()) {
        return Err(
            TrackdockError::InvalidInput("cannot disable or expire the active key".into()).into(),
        );
    }
    // Keep expiry representable by the dashboard's four-digit local date field.
    if policy
        .expires_at
        .is_some_and(|ms| !(0..=253_402_214_399_999).contains(&ms))
    {
        return Err(TrackdockError::InvalidInput("invalid expiry timestamp".into()).into());
    }
    crate::security::validate_origins(&policy.cors_origins)?;
    let client = state
        .meta
        .update_client(caller.project_id, id, policy)
        .await?;
    Ok(Json(json!(sanitize_client(&client))))
}

pub async fn rotate_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_client_with_scope(&state, &headers, None, AccessScope::Root).await?;
    // A Write ID can reach Root scope only via an authenticated organization admin.
    if caller.id == id && caller.mode != ClientMode::Write {
        return Err(TrackdockError::InvalidInput("cannot rotate the active key".into()).into());
    }
    let rotated = state.meta.rotate_client(caller.project_id, id).await?;
    Ok(Json(
        json!({"client":sanitize_client(&rotated.client), "client_secret":rotated.client_secret}),
    ))
}

pub async fn revoke_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(client_record_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let caller = resolve_client_with_scope(&state, &headers, None, AccessScope::Root).await?;
    if caller.id == client_record_id {
        return Err(TrackdockError::InvalidInput(
            "cannot revoke the currently active client key".into(),
        )
        .into());
    }
    let revoked = state
        .meta
        .revoke_client(caller.project_id, client_record_id)
        .await?;
    if !revoked {
        return Err(TrackdockError::NotFound("client not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Dashboards Update / Delete
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct UpdateDashboardRequest {
    pub name: String,
    #[serde(default)]
    pub description: String,
}

pub async fn update_dashboard(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dashboard_id): Path<Uuid>,
    Json(req): Json<UpdateDashboardRequest>,
) -> Result<Json<DashboardRecord>, ApiError> {
    let name = req.name.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(TrackdockError::InvalidInput(
            "dashboard name must be between 1 and 120 characters".into(),
        )
        .into());
    }
    let project_id = resolve_write_project(&state, &headers).await?;
    let updated = state
        .meta
        .update_dashboard(project_id, dashboard_id, name, req.description.trim())
        .await?
        .ok_or_else(|| TrackdockError::NotFound("dashboard not found".into()))?;
    Ok(Json(updated))
}

pub async fn delete_dashboard(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dashboard_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let deleted = state
        .meta
        .delete_dashboard(project_id, dashboard_id)
        .await?;
    if !deleted {
        return Err(TrackdockError::NotFound("dashboard not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Share Links & Public Read-Only Share Viewer
// ---------------------------------------------------------------------------

pub async fn list_share_links(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let links = state.meta.list_share_links(project_id).await?;
    Ok(Json(json!({ "shares": links })))
}

#[derive(Deserialize)]
pub struct CreateShareLinkRequest {
    pub dashboard_id: Option<Uuid>,
    pub password: Option<String>,
    pub expires_in_hours: Option<i64>,
}

pub async fn create_share_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateShareLinkRequest>,
) -> Result<(StatusCode, Json<ShareLinkRecord>), ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    if let Some(dash_id) = req.dashboard_id {
        let owned = state
            .meta
            .list_dashboards(project_id)
            .await?
            .into_iter()
            .any(|d| d.id == dash_id);
        if !owned {
            return Err(TrackdockError::NotFound("dashboard not found".into()).into());
        }
    }
    let password_hash = req
        .password
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(hash_secret);
    let expires_at_ms = req
        .expires_in_hours
        .filter(|&h| h > 0)
        .map(|h| {
            let clamped = h.clamp(1, 24 * 365 * 10);
            Utc::now()
                .timestamp_millis()
                .saturating_add(clamped.saturating_mul(3_600_000))
        });

    let created = state
        .meta
        .create_share_link(
            project_id,
            req.dashboard_id,
            password_hash.as_deref(),
            expires_at_ms,
        )
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

pub async fn delete_share_link(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(share_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let deleted = state.meta.delete_share_link(project_id, share_id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("share link not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct PublicShareQuery {
    pub hours: Option<i64>,
}

pub async fn view_public_share(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
    Query(params): Query<PublicShareQuery>,
) -> Result<Json<Value>, ApiError> {
    let (share, password_hash) = state
        .meta
        .resolve_share_link(&token)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("share link not found".into()))?;

    let now_ms = Utc::now().timestamp_millis();
    if let Some(exp) = share.expires_at_ms {
        if now_ms > exp {
            return Err(TrackdockError::Unauthorized("share link has expired".into()).into());
        }
    }
    if let Some(stored_hash) = password_hash.as_deref().filter(|s| !s.is_empty()) {
        let provided = headers
            .get("x-share-password")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !verify_secret(provided, stored_hash) {
            return Err(
                TrackdockError::Unauthorized("valid x-share-password header required".into())
                    .into(),
            );
        }
    }

    let project = state.meta.get_project(share.project_id).await?;
    let timezone = project
        .as_ref()
        .map(|p| p.timezone.clone())
        .unwrap_or_else(trackdock_core::default_utc);
    // Expose project_type in both share responses because unauthenticated viewers cannot query
    // /v1/projects and rely on it to render web/app/backend-specific metrics.
    let project_type = project
        .as_ref()
        .map(|p| p.project_type)
        .unwrap_or_default();
    if let Some(dash_id) = share.dashboard_id {
        let d = state
            .meta
            .list_dashboards(share.project_id)
            .await?
            .into_iter()
            .find(|d| d.id == dash_id)
            .ok_or_else(|| TrackdockError::NotFound("dashboard not found".into()))?;
        let charts: Vec<_> = state
            .meta
            .list_charts(dash_id)
            .await?
            .into_iter()
            .map(|c| json!({"id":c.id,"name":c.name,"chart_type":c.chart_type}))
            .collect();
        return Ok(Json(json!({
            "share":share, "project_name":project.map(|p|p.name),
            "project_type": project_type, "timezone": timezone,
            "dashboard_view":{"dashboard":{"name":d.name,"description":d.description},"charts":charts}
        })));
    }

    let hours = params.hours.unwrap_or(168).clamp(1, 24 * 90);
    // Align public share end_ms upward to coarse boundaries (1m / 5m / 1h) so high-concurrency
    // public traffic hits backend Singleflight + tiered cache instead of stampeding the DB.
    let aligned_end_ms = align_public_share_end_ms(now_ms, hours);
    let range = DateRange {
        start_ms: aligned_end_ms - hours * 3_600_000,
        end_ms: aligned_end_ms,
        timezone: timezone.clone(),
    };
    let bot_exclude_filter = vec![trackdock_core::FilterRule {
        field: trackdock_core::FieldRef::Prop(trackdock_ingest::BOT_PROP_KEY.to_string()),
        op: trackdock_core::FilterOp::IsNotSet,
        value: None,
    }];
    let metrics_q = MetricsQuery {
        project_id: share.project_id,
        range: range.clone(),
        filters: bot_exclude_filter.clone(),
        compare_previous: true,
    };
    let trends_q = TrendQuery {
        project_id: share.project_id,
        range: range.clone(),
        bucket: if hours <= 48 {
            TimeBucket::Hour
        } else {
            TimeBucket::Day
        },
        series: vec![
            SeriesSpec {
                id: "visitors".into(),
                event_name: None,
                agg: MetricAgg::UniqueUsers,
                agg_field: None,
                filters: bot_exclude_filter.clone(),
            },
            SeriesSpec {
                id: "events".into(),
                event_name: None,
                agg: MetricAgg::Count,
                agg_field: None,
                filters: bot_exclude_filter,
            },
        ],
        breakdown: None,
        breakdown_limit: 5,
    };

    let (metrics, trends) = tokio::try_join!(
        crate::cache::cached_query(
            &state.cache,
            "metrics",
            share.project_id,
            &metrics_q,
            &range,
            || state.events.query_metrics(&metrics_q),
        ),
        crate::cache::cached_query(
            &state.cache,
            "trends",
            share.project_id,
            &trends_q,
            &range,
            || state.events.query_trends(&trends_q),
        ),
    )?;

    Ok(Json(json!({
        "share": share,
        "project_name": project.map(|p| p.name).unwrap_or_else(|| "Project".into()),
        "project_type": project_type, "timezone": timezone,
        "dashboard_view": null,
        "metrics": metrics,
        "trends": trends,
    })))
}

fn align_public_share_end_ms(now_ms: i64, hours: i64) -> i64 {
    let step_ms = if hours <= 48 {
        60_000_i64
    } else if hours >= 24 * 60 {
        3_600_000_i64
    } else {
        5 * 60_000_i64
    };
    ((now_ms + step_ms - 1) / step_ms) * step_ms
}

// ---------------------------------------------------------------------------
// Alerts CRUD, Hot-Reload & Delivery Log
// ---------------------------------------------------------------------------

async fn reload_alerts(state: &AppState) {
    if let Ok(rules) = state.meta.list_all_enabled_alerts().await {
        state.dispatcher.alert_engine().replace_rules(rules);
    }
}

pub async fn list_alerts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let mut alerts = state.meta.list_alerts(project_id).await?;
    for alert in &mut alerts {
        alert.channels_spec = Value::Array(
            alert
                .channels_spec
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["type"].as_str())
                .map(|kind| json!({"type":kind}))
                .collect(),
        );
    }
    let mut deliveries = state.meta.list_alert_deliveries(project_id, 30).await?;
    // Redact any embedded webhook URLs (which may contain path tokens or query secrets)
    // while keeping the human-readable rule/metric summary intact for the audit UI.
    for delivery in &mut deliveries {
        delivery.message = redact_urls_in_message(&delivery.message);
    }
    Ok(Json(json!({
        "alerts": alerts,
        "deliveries": deliveries,
    })))
}

fn redact_urls_in_message(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    let mut rest = msg;
    while !rest.is_empty() {
        let lower = rest.to_ascii_lowercase();
        let next_pos = match (lower.find("https://"), lower.find("http://")) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let Some(pos) = next_pos else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..pos]);
        out.push_str("[redacted-url]");
        let after = &rest[pos..];
        let end = after
            .find(|c: char| {
                c.is_whitespace() || matches!(c, ')' | ']' | '>' | '"' | '\'' | ',' | ';')
            })
            .unwrap_or(after.len());
        rest = &after[end..];
    }
    out
}

#[derive(Deserialize)]
pub struct CreateAlertRequest {
    pub name: String,
    #[serde(default = "default_alert_kind")]
    pub kind: String,
    #[serde(default)]
    pub condition_spec: Value,
    #[serde(default)]
    pub channels_spec: Value,
    #[serde(default = "default_cooldown")]
    pub cooldown_seconds: u32,
}

fn default_alert_kind() -> String {
    "event_realtime".into()
}

fn default_cooldown() -> u32 {
    300
}

async fn validate_alert_channels_spec(channels: &Value) -> Result<(), ApiError> {
    if let Some(arr) = channels.as_array() {
        for ch in arr {
            if let Some(url) = ch.get("url").and_then(Value::as_str).map(str::trim) {
                if !url.is_empty() {
                    validate_outbound_webhook_url(url)
                        .await
                        .map_err(TrackdockError::InvalidInput)?;
                }
            }
        }
    }
    Ok(())
}

pub async fn create_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateAlertRequest>,
) -> Result<(StatusCode, Json<AlertRuleRecord>), ApiError> {
    let name = req.name.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(TrackdockError::InvalidInput(
            "alert name must be between 1 and 120 characters".into(),
        )
        .into());
    }
    const ALLOWED_KINDS: &[&str] = &[
        "event_realtime",
        "metric_threshold",
        "funnel_drop",
        "digest",
        "geo_crawler_error_spike",
        "geo_referral_drop",
    ];
    if !ALLOWED_KINDS.contains(&req.kind.as_str()) {
        return Err(TrackdockError::InvalidInput(format!(
            "unsupported alert kind '{}'",
            req.kind
        ))
        .into());
    }
    validate_alert_channels_spec(&req.channels_spec).await?;
    let project_id = resolve_write_project(&state, &headers).await?;
    let created = state
        .meta
        .create_alert(
            project_id,
            name,
            &req.kind,
            &req.condition_spec,
            &req.channels_spec,
            req.cooldown_seconds,
        )
        .await?;
    reload_alerts(&state).await;
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(Deserialize)]
pub struct UpdateAlertRequest {
    pub enabled: Option<bool>,
    pub name: Option<String>,
    pub condition_spec: Option<Value>,
    pub channels_spec: Option<Value>,
    pub cooldown_seconds: Option<u32>,
}

pub async fn update_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(alert_id): Path<Uuid>,
    Json(req): Json<UpdateAlertRequest>,
) -> Result<Json<AlertRuleRecord>, ApiError> {
    let cleaned_name = match req.name.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.len() > 120 {
                return Err(TrackdockError::InvalidInput(
                    "alert name must be between 1 and 120 characters".into(),
                )
                .into());
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    if let Some(ref ch) = req.channels_spec {
        validate_alert_channels_spec(ch).await?;
    }
    let project_id = resolve_write_project(&state, &headers).await?;
    let updated = state
        .meta
        .update_alert(
            project_id,
            alert_id,
            req.enabled,
            cleaned_name.as_deref(),
            req.condition_spec.as_ref(),
            req.channels_spec.as_ref(),
            req.cooldown_seconds,
        )
        .await?
        .ok_or_else(|| TrackdockError::NotFound("alert not found".into()))?;
    reload_alerts(&state).await;
    Ok(Json(updated))
}

pub async fn delete_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(alert_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let deleted = state.meta.delete_alert(project_id, alert_id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("alert not found".into()).into());
    }
    reload_alerts(&state).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn test_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(alert_id): Path<Uuid>,
) -> Result<Json<AlertDeliveryRecord>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let rule = state
        .meta
        .list_alerts(project_id)
        .await?
        .into_iter()
        .find(|a| a.id == alert_id)
        .ok_or_else(|| TrackdockError::NotFound("alert not found".into()))?;
    let item = TriggeredAlert {
        alert_id,
        project_id,
        alert_name: rule.name.clone(),
        event_name: "$test_alert".into(),
        message: format!("Test delivery fired for rule '{}'", rule.name),
        channels_spec: rule.channels_spec.clone(),
    };
    let http = build_safe_webhook_client();
    let (raw_status, msg) = dispatch_alert_channels(&http, &item).await;
    let status = if raw_status == "triggered" {
        "test".to_string()
    } else {
        raw_status
    };
    let mut rec = state
        .meta
        .record_alert_delivery(alert_id, project_id, "$test_alert", &status, &msg)
        .await?;
    rec.message = redact_urls_in_message(&rec.message);
    Ok(Json(rec))
}

// ---------------------------------------------------------------------------
// Payment Revenue Webhooks (Stripe & Polar)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct WebhookQueryParams {
    pub cid: Option<String>,
}

async fn hydrate_webhook_attribution(state: &AppState, ev: &mut trackdock_core::EnrichedEvent) {
    if ev.profile_id.is_empty() {
        return;
    }
    if let Ok(Some(attr)) = state
        .events
        .lookup_last_attribution(ev.project_id, &ev.profile_id)
        .await
    {
        if ev.referrer.is_empty() {
            ev.referrer = attr.referrer;
        }
        if (ev.channel.is_empty() || ev.channel == "direct") && !attr.channel.is_empty() {
            ev.channel = attr.channel;
        }
        if ev.ai_engine.is_empty() {
            ev.ai_engine = attr.ai_engine;
        }
        if ev.utm_source.is_empty() {
            ev.utm_source = attr.utm_source;
        }
        if ev.utm_medium.is_empty() {
            ev.utm_medium = attr.utm_medium;
        }
        if ev.utm_campaign.is_empty() {
            ev.utm_campaign = attr.utm_campaign;
        }
        if ev.country.is_empty() {
            ev.country = attr.country;
        }
        if ev.device.is_empty() {
            ev.device = attr.device;
        }
        if ev.browser.is_empty() {
            ev.browser = attr.browser;
        }
        if ev.os.is_empty() {
            ev.os = attr.os;
        }
    }
}

fn env_payment_webhook_secret(provider: PaymentWebhookProvider) -> Option<String> {
    let raw = match provider {
        PaymentWebhookProvider::Stripe => std::env::var("TRACKDOCK_STRIPE_WEBHOOK_SECRET").ok(),
        PaymentWebhookProvider::Polar => std::env::var("TRACKDOCK_POLAR_WEBHOOK_SECRET").ok(),
        PaymentWebhookProvider::Dodo => std::env::var("TRACKDOCK_DODO_WEBHOOK_SECRET")
            .ok()
            .or_else(|| std::env::var("DODO_PAYMENTS_WEBHOOK_SECRET").ok()),
    };
    raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

#[derive(Serialize)]
pub struct PaymentWebhookSettingView {
    provider: PaymentWebhookProvider,
    configured: bool,
    source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at_ms: Option<i64>,
}

fn build_payment_webhook_view(
    provider: PaymentWebhookProvider,
    record: Option<&trackdock_core::ProjectPaymentWebhookRecord>,
) -> PaymentWebhookSettingView {
    if let Some(rec) = record {
        PaymentWebhookSettingView {
            provider,
            configured: true,
            source: "project",
            secret_hint: Some(rec.secret_hint.clone()),
            updated_at_ms: Some(rec.updated_at_ms),
        }
    } else if env_payment_webhook_secret(provider).is_some() {
        PaymentWebhookSettingView {
            provider,
            configured: true,
            source: "env",
            secret_hint: None,
            updated_at_ms: None,
        }
    } else {
        PaymentWebhookSettingView {
            provider,
            configured: false,
            source: "none",
            secret_hint: None,
            updated_at_ms: None,
        }
    }
}

pub async fn list_payment_webhook_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let rows = state.meta.list_project_payment_webhooks(project_id).await?;
    let by_provider: std::collections::HashMap<_, _> =
        rows.into_iter().map(|r| (r.provider, r)).collect();
    let webhooks: Vec<PaymentWebhookSettingView> = PaymentWebhookProvider::ALL
        .into_iter()
        .map(|provider| build_payment_webhook_view(provider, by_provider.get(&provider)))
        .collect();
    Ok(Json(json!({ "webhooks": webhooks })))
}

#[derive(Deserialize)]
pub struct UpsertPaymentWebhookRequest {
    pub signing_secret: String,
}

pub async fn upsert_payment_webhook_setting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(raw_provider): Path<String>,
    Json(req): Json<UpsertPaymentWebhookRequest>,
) -> Result<Json<PaymentWebhookSettingView>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let provider = PaymentWebhookProvider::from_str_opt(&raw_provider).ok_or_else(|| {
        TrackdockError::InvalidInput(format!("unsupported payment webhook provider: {raw_provider}"))
    })?;
    let secret = req.signing_secret.trim();
    if secret.is_empty() || secret.len() > 512 {
        return Err(TrackdockError::InvalidInput(
            "signing_secret must be between 1 and 512 characters".into(),
        )
        .into());
    }
    let hint = mask_webhook_secret_hint(secret);
    let saved = state
        .meta
        .upsert_project_payment_webhook(project_id, provider, secret, &hint)
        .await?;
    Ok(Json(build_payment_webhook_view(provider, Some(&saved))))
}

pub async fn delete_payment_webhook_setting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(raw_provider): Path<String>,
) -> Result<Json<PaymentWebhookSettingView>, ApiError> {
    let project_id = resolve_write_project(&state, &headers).await?;
    let provider = PaymentWebhookProvider::from_str_opt(&raw_provider).ok_or_else(|| {
        TrackdockError::InvalidInput(format!("unsupported payment webhook provider: {raw_provider}"))
    })?;
    state
        .meta
        .delete_project_payment_webhook(project_id, provider)
        .await?;
    Ok(Json(build_payment_webhook_view(provider, None)))
}

/// Resolves the target project client and effective webhook signing secret.
/// Precedence: project-scoped secret in metadata DB -> global env var fallback.
/// When auth is enforced and neither secret is configured, require a Root client so public
/// browser `td_pub_...` IDs cannot forge `$revenue` webhooks.
async fn resolve_payment_webhook_auth(
    state: &AppState,
    headers: &HeaderMap,
    cid: Option<String>,
    provider: PaymentWebhookProvider,
) -> Result<(ClientRecord, Option<String>), ApiError> {
    let client = resolve_client_with_scope(state, headers, cid.clone(), AccessScope::Write).await?;
    let project_secret = state
        .meta
        .get_project_payment_webhook(client.project_id, provider)
        .await?
        .map(|rec| rec.signing_secret)
        .filter(|s| !s.trim().is_empty());
    let secret = project_secret.or_else(|| env_payment_webhook_secret(provider));

    if secret.is_none() && is_auth_enforced(state).await? {
        let root_client =
            resolve_client_with_scope(state, headers, cid, AccessScope::Root).await?;
        return Ok((root_client, None));
    }
    Ok((client, secret))
}

pub async fn webhook_stripe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WebhookQueryParams>,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    let ingest = state.dispatcher.begin_ingest().await;
    let (client, secret) =
        resolve_payment_webhook_auth(&state, &headers, query.cid, PaymentWebhookProvider::Stripe)
            .await?;

    if let Some(secret) = secret {
        let sig = headers
            .get("stripe-signature")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !verify_stripe_signature(&body, sig, &secret) {
            return Err(TrackdockError::Unauthorized("invalid Stripe-Signature".into()).into());
        }
    }

    let payload: Value = serde_json::from_slice(&body)
        .map_err(|e| TrackdockError::InvalidInput(format!("invalid stripe JSON: {e}")))?;
    let now_ms = Utc::now().timestamp_millis();
    if let Some(mut ev) = parse_stripe_webhook(client.project_id, &payload, now_ms) {
        hydrate_webhook_attribution(&state, &mut ev).await;
        let shard_key = format!("{}:{}", client.project_id, ev.profile_id);
        ingest.submit(&shard_key, WorkerItem::Event(ev)).await?;
        return Ok((StatusCode::ACCEPTED, Json(json!({ "accepted": 1 }))));
    }
    Ok((StatusCode::OK, Json(json!({ "accepted": 0, "ignored": true }))))
}

pub async fn webhook_polar(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WebhookQueryParams>,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    let ingest = state.dispatcher.begin_ingest().await;
    let (client, secret) =
        resolve_payment_webhook_auth(&state, &headers, query.cid, PaymentWebhookProvider::Polar)
            .await?;

    if let Some(secret) = secret {
        let verified = if let (Some(wh_id), Some(wh_ts), Some(wh_sig)) = (
            headers.get("webhook-id").and_then(|v| v.to_str().ok()),
            headers.get("webhook-timestamp").and_then(|v| v.to_str().ok()),
            headers.get("webhook-signature").and_then(|v| v.to_str().ok()),
        ) {
            verify_polar_standard_webhook(&body, wh_id, wh_ts, wh_sig, &secret)
        } else if let Some(hex_sig) = headers
            .get("x-trackdock-signature")
            .and_then(|v| v.to_str().ok())
        {
            verify_hmac_sha256_hex(&body, hex_sig, &secret)
        } else {
            false
        };
        if !verified {
            return Err(TrackdockError::Unauthorized("invalid Polar webhook signature".into()).into());
        }
    }

    let payload: Value = serde_json::from_slice(&body)
        .map_err(|e| TrackdockError::InvalidInput(format!("invalid polar JSON: {e}")))?;
    let now_ms = Utc::now().timestamp_millis();
    if let Some(mut ev) = parse_polar_webhook(client.project_id, &payload, now_ms) {
        hydrate_webhook_attribution(&state, &mut ev).await;
        let shard_key = format!("{}:{}", client.project_id, ev.profile_id);
        ingest.submit(&shard_key, WorkerItem::Event(ev)).await?;
        return Ok((StatusCode::ACCEPTED, Json(json!({ "accepted": 1 }))));
    }
    Ok((StatusCode::OK, Json(json!({ "accepted": 0, "ignored": true }))))
}

pub async fn webhook_dodo(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<WebhookQueryParams>,
    body: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    let ingest = state.dispatcher.begin_ingest().await;
    let (client, secret) =
        resolve_payment_webhook_auth(&state, &headers, query.cid, PaymentWebhookProvider::Dodo)
            .await?;

    if let Some(secret) = secret {
        let verified = if let (Some(wh_id), Some(wh_ts), Some(wh_sig)) = (
            headers.get("webhook-id").and_then(|v| v.to_str().ok()),
            headers.get("webhook-timestamp").and_then(|v| v.to_str().ok()),
            headers.get("webhook-signature").and_then(|v| v.to_str().ok()),
        ) {
            verify_standard_webhook(&body, wh_id, wh_ts, wh_sig, &secret)
        } else if let Some(hex_sig) = headers
            .get("x-trackdock-signature")
            .and_then(|v| v.to_str().ok())
        {
            verify_hmac_sha256_hex(&body, hex_sig, &secret)
        } else {
            false
        };
        if !verified {
            return Err(
                TrackdockError::Unauthorized("invalid Dodo Payments webhook signature".into())
                    .into(),
            );
        }
    }

    let payload: Value = serde_json::from_slice(&body)
        .map_err(|e| TrackdockError::InvalidInput(format!("invalid Dodo Payments JSON: {e}")))?;
    let now_ms = Utc::now().timestamp_millis();
    if let Some(mut ev) = parse_dodo_webhook(client.project_id, &payload, now_ms) {
        hydrate_webhook_attribution(&state, &mut ev).await;
        let shard_key = format!("{}:{}", client.project_id, ev.profile_id);
        ingest.submit(&shard_key, WorkerItem::Event(ev)).await?;
        return Ok((StatusCode::ACCEPTED, Json(json!({ "accepted": 1 }))));
    }
    Ok((StatusCode::OK, Json(json!({ "accepted": 0, "ignored": true }))))
}

// ---------------------------------------------------------------------------
// Session Replay & AI Observability
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct IncomingReplaySegment {
    pub session_id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub seq: u32,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    pub events: Value,
}

pub async fn ingest_replay(
    State(state): State<AppState>,
    extensions: axum::http::Extensions,
    headers: HeaderMap,
    Query(query): Query<WebhookQueryParams>,
    Json(req): Json<IncomingReplaySegment>,
) -> Result<impl IntoResponse, ApiError> {
    let _ingest = state.dispatcher.begin_ingest().await;
    if req.session_id.trim().is_empty() {
        return Err(TrackdockError::InvalidInput("session_id is required".into()).into());
    }
    let client = resolve_client_with_scope(&state, &headers, query.cid, AccessScope::Write).await?;
    let Some(admission) =
        crate::security::Admission::begin(&state, &headers, &extensions, &client).await?
    else {
        return Ok((StatusCode::ACCEPTED, Json(json!({"accepted":0}))));
    };
    admission.policy.page(None, None, &headers)?;
    admission.events(1)?;
    let result = store_replay(&state, client.project_id, req, None).await?;
    Ok((StatusCode::ACCEPTED, Json(result)))
}

pub(super) async fn store_replay(
    state: &AppState,
    project_id: Uuid,
    req: IncomingReplaySegment,
    recorder_start: Option<i64>,
) -> Result<Value, ApiError> {
    let now_ms = Utc::now().timestamp_millis();
    let count = req.events.as_array().map(|a| a.len()).unwrap_or(1) as u32;
    let started = clamp_timestamp_ms(req.started_at_ms, now_ms);
    let ended = clamp_timestamp_ms(req.ended_at_ms, now_ms).max(started);

    // Derive deterministic segment_id from (project_id, session_id, seq) so client network retries
    // deduplicate cleanly on `ON CONFLICT (segment_id)` instead of inserting duplicate frames.
    let mut hasher = blake3::Hasher::new();
    hasher.update(project_id.as_bytes());
    hasher.update(b":replay:");
    hasher.update(req.session_id.as_bytes());
    hasher.update(&req.seq.to_le_bytes());
    // OpenPanel restarts chunk_index at zero after navigation within the same session.
    if let Some(start) = recorder_start {
        hasher.update(&start.to_le_bytes());
    }
    let mut seg_bytes = [0u8; 16];
    seg_bytes.copy_from_slice(&hasher.finalize().as_bytes()[..16]);

    let seg = ReplaySegment {
        segment_id: Uuid::from_bytes(seg_bytes),
        project_id,
        session_id: req.session_id,
        profile_id: req.profile_id,
        seq: req.seq,
        started_at_ms: started,
        ended_at_ms: ended,
        event_count: count,
        payload: req.events,
        created_at_ms: now_ms,
    };
    state.events.insert_replay_segment(&seg).await?;
    Ok(json!({ "segment_id": seg.segment_id, "event_count": count }))
}

#[derive(Deserialize)]
pub struct ReplayListRequest {
    pub range: DateRange,
    #[serde(default = "default_replay_limit")]
    pub limit: u32,
}

fn default_replay_limit() -> u32 {
    30
}

pub async fn list_replays(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ReplayListRequest>,
) -> Result<Json<Vec<ReplaySessionSummary>>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let sessions = state
        .events
        .list_replay_sessions(project_id, &req.range, req.limit)
        .await?;
    Ok(Json(sessions))
}

pub async fn get_replay_segments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<Vec<ReplaySegment>>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let mut segs = state
        .events
        .query_replay_segments(project_id, &session_id)
        .await?;
    // Stores sort by sequence. A repeated sequence signals a recorder restart within this session.
    if segs.windows(2).any(|pair| pair[0].seq == pair[1].seq) {
        segs.sort_by_key(|seg| (seg.started_at_ms, seg.seq));
    }
    Ok(Json(segs))
}

#[derive(Deserialize)]
pub struct AiObservabilityRequest {
    pub range: DateRange,
}

pub async fn query_ai_observability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AiObservabilityRequest>,
) -> Result<Json<AiObservabilityResult>, ApiError> {
    let project_id = resolve_read_project(&state, &headers).await?;
    let res = crate::cache::cached_query(
        &state.cache,
        "ai_observability",
        project_id,
        &req.range,
        &req.range,
        || state.events.query_ai_observability(project_id, &req.range),
    )
    .await?;
    Ok(Json(res))
}

// ---------------------------------------------------------------------------
// Multi-Tenant Auth, Organizations, RBAC Memberships & Invitations
// ---------------------------------------------------------------------------

pub async fn auth_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _ = state.meta.ensure_default_project().await?;
    let count = state.meta.count_users().await?;
    let settings = effective_instance_settings(&state).await?;
    let secret = signing_secret(&state);
    let user = if let Some(uid) = extract_bearer_user_id(&headers, &secret) {
        state
            .meta
            .get_user(uid)
            .await?
            .filter(|u| u.disabled_at_ms.is_none())
    } else {
        None
    };
    let orgs: Vec<OrgMembershipSummary> = if let Some(ref u) = user {
        state.meta.list_user_orgs(u.id).await?
    } else if count == 0 && !state.config.require_auth {
        state
            .meta
            .list_all_orgs()
            .await?
            .into_iter()
            .map(|org| OrgMembershipSummary {
                org,
                role: OrgRole::Owner,
            })
            .collect()
    } else {
        Vec::new()
    };

    Ok(Json(json!({
        "has_owner": count > 0,
        "require_auth": state.config.require_auth,
        "allow_registration": settings.allow_registration,
        "allow_invitation": settings.allow_invitation,
        "authenticated": user.is_some(),
        "user": user,
        "orgs": orgs,
        "oauth_providers": crate::oauth::public_providers(&state.config),
    })))
}

#[derive(Deserialize)]
pub struct RegisterRequest {
    pub email: String,
    pub name: String,
    pub password: String,
    #[serde(default)]
    pub org_name: Option<String>,
    #[serde(default)]
    pub invite_token: Option<String>,
}

pub async fn auth_register(
    State(state): State<AppState>,
    Json(req): Json<RegisterRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let _ = state.meta.ensure_default_project().await?;
    let existing_users = state.meta.count_users().await?;
    let email = req.email.trim().to_ascii_lowercase();
    let name = req.name.trim();
    if !email.contains('@') || name.is_empty() || req.password.len() < 8 {
        return Err(TrackdockError::InvalidInput(
            "valid email, name, and password (min 8 chars) required".into(),
        )
        .into());
    }

    // Validate invite token up front before creating the user row so invalid tokens fail cleanly.
    let pending_invite = if let Some(raw_token) = req
        .invite_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let inv = state
            .meta
            .resolve_org_invite(raw_token)
            .await?
            .ok_or_else(|| TrackdockError::NotFound("invitation not found".into()))?;
        if inv.accepted_at_ms.is_some() {
            return Err(TrackdockError::InvalidInput("invitation already accepted".into()).into());
        }
        if Utc::now().timestamp_millis() > inv.expires_at_ms {
            return Err(TrackdockError::Unauthorized("invitation has expired".into()).into());
        }
        if !inv.email.eq_ignore_ascii_case(&email) {
            return Err(TrackdockError::Unauthorized(
                "registration email must match the invited email address".into(),
            )
            .into());
        }
        Some(inv)
    } else {
        None
    };

    let settings = effective_instance_settings(&state).await?;
    if existing_users > 0 && pending_invite.is_none() && !settings.allow_registration {
        return Err(TrackdockError::Unauthorized(
            "public registration is disabled; an organization invite is required".into(),
        )
        .into());
    }

    let pw_hash = tokio::task::spawn_blocking(move || crate::auth::hash_password(&req.password))
        .await
        .map_err(|_| TrackdockError::Internal("password hashing failed".into()))?;
    let label = req
        .org_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (user, personal) = state
        .meta
        .register_user(
            &email,
            name,
            &pw_hash,
            pending_invite.as_ref(),
            settings.allow_registration,
            label,
        )
        .await?;
    if personal {
        let org_label = label
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{name}'s Workspace"));
        state.meta.create_org(&org_label, user.id).await?;
    }
    let orgs = state.meta.list_user_orgs(user.id).await?;
    let token = issue_session_token(user.id, 7 * 86_400_000, &signing_secret(&state));
    Ok((
        StatusCode::CREATED,
        Json(json!({ "user": user, "token": token, "orgs": orgs })),
    ))
}

#[derive(Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

pub async fn auth_login(
    State(state): State<AppState>,
    Json(req): Json<LoginRequest>,
) -> Result<Json<Value>, ApiError> {
    let (user, stored_hash) = state
        .meta
        .find_user_with_hash(&req.email)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("invalid email or password".into()))?;
    let (valid, upgrade, stored_hash) = tokio::task::spawn_blocking(move || {
        let valid = crate::auth::verify_password(&req.password, &stored_hash);
        let upgrade = (valid && !stored_hash.starts_with("pbkdf2-sha256:"))
            .then(|| crate::auth::hash_password(&req.password));
        (valid, upgrade, stored_hash)
    })
    .await
    .map_err(|_| TrackdockError::Internal("password verification failed".into()))?;
    if let Some(hash) = upgrade {
        state
            .meta
            .upgrade_password(user.id, &stored_hash, &hash)
            .await?;
    }
    if !valid {
        return Err(TrackdockError::Unauthorized("invalid email or password".into()).into());
    }
    if user.disabled_at_ms.is_some() {
        return Err(TrackdockError::Unauthorized("account is disabled".into()).into());
    }
    let orgs = state.meta.list_user_orgs(user.id).await?;
    let token = issue_session_token(user.id, 7 * 86_400_000, &signing_secret(&state));
    Ok(Json(json!({ "user": user, "token": token, "orgs": orgs })))
}

// ---------------------------------------------------------------------------
// Personal Account Settings (Profile, Password & Linked OAuth Providers)
// ---------------------------------------------------------------------------

pub async fn get_account(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let user = crate::auth::require_active_user(&state, &headers).await?;
    let (_, stored_hash) = state
        .meta
        .get_user_with_hash(user.id)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("authentication required".into()))?;
    let has_password = !stored_hash.starts_with("oauth-disabled:");
    let oauth_accounts = state.meta.list_user_oauth_accounts(user.id).await?;
    Ok(Json(json!({
        "user": user,
        "has_password": has_password,
        "oauth_accounts": oauth_accounts,
        "oauth_providers": crate::oauth::public_providers(&state.config),
    })))
}

#[derive(Deserialize)]
pub struct UpdateAccountRequest {
    pub name: String,
}

pub async fn update_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpdateAccountRequest>,
) -> Result<Json<Value>, ApiError> {
    let user = crate::auth::require_active_user(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(
            TrackdockError::InvalidInput("name must be between 1 and 120 characters".into()).into(),
        );
    }
    let updated = state
        .meta
        .update_user_name(user.id, name)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("user not found".into()))?;
    Ok(Json(json!({ "user": updated })))
}

#[derive(Deserialize)]
pub struct UpdatePasswordRequest {
    #[serde(default)]
    pub current_password: Option<String>,
    pub new_password: String,
}

pub async fn update_account_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpdatePasswordRequest>,
) -> Result<Json<Value>, ApiError> {
    let user = crate::auth::require_active_user(&state, &headers).await?;
    if req.new_password.len() < 8 {
        return Err(
            TrackdockError::InvalidInput("password must be at least 8 characters".into()).into(),
        );
    }
    let (_, stored_hash) = state
        .meta
        .get_user_with_hash(user.id)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("authentication required".into()))?;
    let has_password = !stored_hash.starts_with("oauth-disabled:");
    if has_password {
        let current = req
            .current_password
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| TrackdockError::InvalidInput("current_password is required".into()))?
            .to_owned();
        let stored_clone = stored_hash.clone();
        let valid = tokio::task::spawn_blocking(move || {
            crate::auth::verify_password(&current, &stored_clone)
        })
        .await
        .map_err(|_| TrackdockError::Internal("password verification failed".into()))?;
        if !valid {
            return Err(TrackdockError::Unauthorized("current password is incorrect".into()).into());
        }
    }
    let new_pw = req.new_password;
    let new_hash = tokio::task::spawn_blocking(move || crate::auth::hash_password(&new_pw))
        .await
        .map_err(|_| TrackdockError::Internal("password hashing failed".into()))?;
    state.meta.set_user_password(user.id, &new_hash).await?;
    Ok(Json(json!({ "ok": true, "has_password": true })))
}

// ---------------------------------------------------------------------------
// Organizations CRUD
// ---------------------------------------------------------------------------

pub async fn list_orgs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _ = state.meta.ensure_default_project().await?;
    let secret = signing_secret(&state);
    let orgs: Vec<OrgMembershipSummary> = if let Some(uid) = extract_bearer_user_id(&headers, &secret)
    {
        state.meta.list_user_orgs(uid).await?
    } else if is_auth_enforced(&state).await? {
        return Err(TrackdockError::Unauthorized("authentication required".into()).into());
    } else {
        state
            .meta
            .list_all_orgs()
            .await?
            .into_iter()
            .map(|org| OrgMembershipSummary {
                org,
                role: OrgRole::Owner,
            })
            .collect()
    };
    Ok(Json(json!({ "orgs": orgs })))
}

#[derive(Deserialize)]
pub struct CreateOrgRequest {
    pub name: String,
}

pub async fn create_org(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateOrgRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let user = require_active_user(&state, &headers).await?;
    let user_id = user.id;
    let name = req.name.trim();
    if name.is_empty() || name.len() > 100 {
        return Err(TrackdockError::InvalidInput(
            "organization name must be between 1 and 100 characters".into(),
        )
        .into());
    }
    let (org, project, created_client) = state.meta.create_org(name, user_id).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "org": org,
            "role": OrgRole::Owner,
            "default_project": project,
            "default_client_id": created_client.client.client_id,
        })),
    ))
}

pub async fn update_org(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
    Json(req): Json<CreateOrgRequest>,
) -> Result<Json<OrganizationRecord>, ApiError> {
    let _ = require_org_membership(&state, &headers, org_id, RequiredOrgRole::Admin).await?;
    let name = req.name.trim();
    if name.is_empty() || name.len() > 100 {
        return Err(TrackdockError::InvalidInput(
            "organization name must be between 1 and 100 characters".into(),
        )
        .into());
    }
    let updated = state
        .meta
        .update_org(org_id, name)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("organization not found".into()))?;
    Ok(Json(updated))
}

pub async fn delete_org(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let (user_id, _) =
        require_org_membership(&state, &headers, org_id, RequiredOrgRole::Owner).await?;
    if state.meta.list_user_orgs(user_id).await?.len() <= 1 {
        return Err(TrackdockError::InvalidInput(
            "cannot delete your last remaining organization".into(),
        )
        .into());
    }
    let org_projects = state.meta.list_projects_for_org(org_id).await?;
    let ids = org_projects.iter().map(|p| p.id).collect::<Vec<_>>();
    let _guard = state.dispatcher.prepare_erasure(&ids, None).await?;
    for proj in org_projects {
        state.events.delete_project_data(proj.id).await?;
        crate::cache::invalidate_project_queries(&state.cache, proj.id).await;
    }
    if !state.meta.delete_org(org_id).await? {
        return Err(TrackdockError::NotFound("organization not found".into()).into());
    }
    reload_alerts(&state).await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Organization Members (RBAC)
// ---------------------------------------------------------------------------

pub async fn list_org_members(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
) -> Result<Json<Value>, ApiError> {
    let _ = require_org_membership(&state, &headers, org_id, RequiredOrgRole::Read).await?;
    let members: Vec<OrgMemberRecord> = state.meta.list_org_members(org_id).await?;
    Ok(Json(json!({ "members": members })))
}

#[derive(Deserialize)]
pub struct UpdateMemberRoleRequest {
    pub role: OrgRole,
}

pub async fn update_org_member_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((org_id, target_user_id)): Path<(Uuid, Uuid)>,
    Json(req): Json<UpdateMemberRoleRequest>,
) -> Result<Json<Value>, ApiError> {
    let (_, actor_role) =
        require_org_membership(&state, &headers, org_id, RequiredOrgRole::Admin).await?;
    let current_role = state
        .meta
        .get_member_role(org_id, target_user_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("member not found".into()))?;

    // Only an Owner can promote to Owner or change an existing Owner's role.
    if (req.role == OrgRole::Owner || current_role == OrgRole::Owner)
        && actor_role != OrgRole::Owner
    {
        return Err(TrackdockError::Unauthorized(
            "only an organization owner can assign or revoke the owner role".into(),
        )
        .into());
    }

    if current_role == OrgRole::Owner
        && req.role != OrgRole::Owner
        && state.meta.count_org_owners(org_id).await? <= 1
    {
        return Err(TrackdockError::InvalidInput(
            "organization must retain at least one owner".into(),
        )
        .into());
    }

    state
        .meta
        .upsert_org_member(org_id, target_user_id, req.role)
        .await?;
    Ok(Json(json!({
        "org_id": org_id,
        "user_id": target_user_id,
        "role": req.role,
    })))
}

pub async fn remove_org_member(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((org_id, target_user_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, ApiError> {
    let (actor_id, actor_role) =
        require_org_membership(&state, &headers, org_id, RequiredOrgRole::Read).await?;
    let target_role = state
        .meta
        .get_member_role(org_id, target_user_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("member not found".into()))?;

    // Members may leave on their own; removing someone else requires Admin/Owner.
    if actor_id != target_user_id && !actor_role.can_manage_org() {
        return Err(TrackdockError::Unauthorized(
            "only owners or admins can remove other members".into(),
        )
        .into());
    }
    if target_role == OrgRole::Owner && actor_role != OrgRole::Owner {
        return Err(TrackdockError::Unauthorized(
            "only an organization owner can remove another owner".into(),
        )
        .into());
    }
    if target_role == OrgRole::Owner && state.meta.count_org_owners(org_id).await? <= 1 {
        return Err(TrackdockError::InvalidInput(
            "cannot remove the last remaining owner of an organization".into(),
        )
        .into());
    }

    let removed = state.meta.remove_org_member(org_id, target_user_id).await?;
    if !removed {
        return Err(TrackdockError::NotFound("member not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Organization Invitations
// ---------------------------------------------------------------------------

pub async fn list_org_invites(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
) -> Result<Json<Value>, ApiError> {
    let _ = require_org_membership(&state, &headers, org_id, RequiredOrgRole::Admin).await?;
    let invites: Vec<OrgInviteRecord> = state.meta.list_org_invites(org_id).await?;
    Ok(Json(json!({ "invites": invites })))
}

#[derive(Deserialize)]
pub struct CreateOrgInviteRequest {
    pub email: String,
    #[serde(default = "default_invite_role")]
    pub role: OrgRole,
    #[serde(default = "default_invite_hours")]
    pub expires_in_hours: i64,
}

fn default_invite_role() -> OrgRole {
    OrgRole::Write
}

fn default_invite_hours() -> i64 {
    168 // 7 days
}

pub async fn create_org_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
    Json(req): Json<CreateOrgInviteRequest>,
) -> Result<(StatusCode, Json<OrgInviteRecord>), ApiError> {
    let settings = effective_instance_settings(&state).await?;
    if !settings.allow_invitation {
        return Err(TrackdockError::Unauthorized(
            "organization invitations are disabled by server configuration".into(),
        )
        .into());
    }
    let (actor_id, actor_role) =
        require_org_membership(&state, &headers, org_id, RequiredOrgRole::Admin).await?;
    if state
        .meta
        .get_org(org_id)
        .await?
        .is_some_and(|o| o.status == "suspended")
    {
        return Err(TrackdockError::Unauthorized("organization is suspended".into()).into());
    }
    if req.role == OrgRole::Owner && actor_role != OrgRole::Owner {
        return Err(TrackdockError::Unauthorized(
            "only an organization owner can invite another owner".into(),
        )
        .into());
    }
    let email = req.email.trim().to_ascii_lowercase();
    if !email.contains('@') {
        return Err(TrackdockError::InvalidInput("valid email address required".into()).into());
    }
    let ttl_hours = req.expires_in_hours.clamp(1, 720);
    let expires_at = Utc::now().timestamp_millis() + ttl_hours * 3_600_000;
    let invite = state
        .meta
        .create_org_invite(org_id, &email, req.role, Some(actor_id), expires_at)
        .await?;
    Ok((StatusCode::CREATED, Json(invite)))
}

pub async fn delete_org_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((org_id, invite_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, ApiError> {
    let _ = require_org_membership(&state, &headers, org_id, RequiredOrgRole::Admin).await?;
    let deleted = state.meta.delete_org_invite(org_id, invite_id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("invitation not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn get_public_invite(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let inv = state
        .meta
        .resolve_org_invite(&token)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("invitation not found".into()))?;
    let expired = Utc::now().timestamp_millis() > inv.expires_at_ms;
    Ok(Json(json!({
        "org_id": inv.org_id,
        "org_name": inv.org_name,
        "email": inv.email,
        "role": inv.role,
        "expired": expired,
        "accepted": inv.accepted_at_ms.is_some(),
        "expires_at_ms": inv.expires_at_ms,
    })))
}

pub async fn accept_org_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let user_id = require_bearer_user_id(&state, &headers)?;
    let user = state
        .meta
        .get_user(user_id)
        .await?
        .ok_or_else(|| TrackdockError::Unauthorized("user account not found".into()))?;
    let inv = state
        .meta
        .resolve_org_invite(&token)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("invitation not found".into()))?;
    if inv.accepted_at_ms.is_some() {
        return Err(TrackdockError::InvalidInput("invitation already accepted".into()).into());
    }
    if Utc::now().timestamp_millis() > inv.expires_at_ms {
        return Err(TrackdockError::Unauthorized("invitation has expired".into()).into());
    }
    if !inv.email.eq_ignore_ascii_case(&user.email) {
        return Err(TrackdockError::Unauthorized(
            "this invitation was issued for a different email address".into(),
        )
        .into());
    }
    let effective_role = state.meta.accept_invite(&inv, &user).await?;
    let orgs = state.meta.list_user_orgs(user_id).await?;
    Ok(Json(json!({
        "joined_org_id": inv.org_id,
        "role": effective_role,
        "orgs": orgs,
    })))
}

// ---------------------------------------------------------------------------
// Streamable HTTP MCP Server (`POST /v1/mcp`)
// ---------------------------------------------------------------------------

#[derive(Deserialize, Default)]
pub struct McpQuery {
    pub token: Option<String>,
}

fn infer_base_url(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let proto = if state.config.trust_proxy {
        headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .filter(|p| matches!(*p, "http" | "https"))
            .unwrap_or("http")
    } else {
        "http"
    };
    Some(format!("{proto}://{host}"))
}

async fn resolve_mcp_context(
    state: &AppState,
    headers: &HeaderMap,
    query: &McpQuery,
) -> Result<McpContext, ApiError> {
    let base_url = infer_base_url(state, headers);

    // 1. OpenPanel-compatible MCP token via `?token=<base64(client_id:client_secret)>`
    //    or `Authorization: Bearer <base64(client_id:client_secret)>`.
    let raw_mcp_token = query.token.as_deref().or_else(|| {
        headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::trim)
    });

    if let Some((cid, sec)) = raw_mcp_token.and_then(decode_mcp_token) {
        let client = state
            .meta
            .resolve_client(&cid)
            .await?
            .ok_or_else(|| TrackdockError::Unauthorized("unknown or revoked MCP client_id".into()))?;
        if !matches!(client.mode, ClientMode::Read | ClientMode::Root) {
            return Err(TrackdockError::Unauthorized(
                "MCP requires a read or root API client".into(),
            )
            .into());
        }
        if client.secret_hash.is_empty()
            || !crate::auth::verify_secret_cached(&sec, &client.secret_hash).await
        {
            return Err(TrackdockError::Unauthorized("invalid MCP client secret".into()).into());
        }
        let project = state
            .meta
            .get_project(client.project_id)
            .await?
            .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
        let is_root = client.mode == ClientMode::Root;
        return Ok(McpContext {
            default_project_id: client.project_id,
            org_id: Some(project.org_id),
            can_write: is_root,
            can_list_org_projects: is_root,
            base_url,
            gsc: Some(std::sync::Arc::new(crate::gsc::GscRuntime::from_state(state))),
        });
    }

    // 2. Trackdock / OpenPanel standard headers (`trackdock-client-id` + `trackdock-client-secret`)
    //    or Web UI authenticated Bearer session token + `trackdock-client-id`.
    let client = resolve_client_with_scope(state, headers, None, AccessScope::Read).await?;
    let project = state
        .meta
        .get_project(client.project_id)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;

    let (can_write, can_list_org_projects) =
        if let Some(user_id) = extract_bearer_user_id(headers, &signing_secret(state)) {
            let role = state
                .meta
                .get_member_role(project.org_id, user_id)
                .await?
                .ok_or_else(|| {
                    TrackdockError::Unauthorized("you do not belong to this organization".into())
                })?;
            (role.can_write_analytics(), true)
        } else {
            // Protected/unprotected API key path: only Root keys get write + org-wide project listing.
            let is_root = client.mode == ClientMode::Root;
            (is_root, is_root)
        };

    Ok(McpContext {
        default_project_id: client.project_id,
        org_id: Some(project.org_id),
        can_write,
        can_list_org_projects,
        base_url,
        gsc: Some(std::sync::Arc::new(crate::gsc::GscRuntime::from_state(state))),
    })
}

pub async fn mcp_http(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<McpQuery>,
    Json(req): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let ctx = resolve_mcp_context(&state, &headers, &query).await?;
    let resp = handle_mcp_jsonrpc_with_ctx(&state.events, &state.meta, &ctx, &req).await;
    Ok(Json(resp))
}

#[cfg(test)]
mod tests {
    use super::{align_public_share_end_ms, redact_urls_in_message};

    #[test]
    fn redacts_embedded_urls_while_preserving_alert_summary() {
        let raw = "Event '$revenue' matched rule 'VIP' (webhook: error sending request for url (https://user:pass@hooks.example.test/services/T123/secret?tok=abc))";
        let sanitized = redact_urls_in_message(raw);
        assert!(!sanitized.contains("hooks.example.test"));
        assert!(!sanitized.contains("secret"));
        assert!(sanitized.contains("Event '$revenue' matched rule 'VIP'"));
        assert!(sanitized.contains("[redacted-url]"));

        let clean = "Metric alert 'High Traffic': total_events is 120.00 (gt 50.00) over last 60m";
        assert_eq!(redact_urls_in_message(clean), clean);
    }

    #[test]
    fn aligns_public_share_end_ms_to_cache_friendly_boundaries() {
        let base = 1_760_054_400_000_i64; // exact UTC hour
        // Two viewers arriving 25 seconds apart within the same minute share an identical end_ms for 24h
        let a24 = align_public_share_end_ms(base + 5_000, 24);
        let b24 = align_public_share_end_ms(base + 30_000, 24);
        assert_eq!(a24, b24);
        assert_eq!(a24 % 60_000, 0);
        assert!(a24 >= base + 30_000);

        // 7d aligns to 5 minutes
        let a7d = align_public_share_end_ms(base + 10_000, 168);
        let b7d = align_public_share_end_ms(base + 200_000, 168);
        assert_eq!(a7d, b7d);
        assert_eq!(a7d % 300_000, 0);

        // 90d aligns to exact UTC hour (unlocks ClickHouse Overview MV fast-path)
        let a90d = align_public_share_end_ms(base + 10_000, 24 * 90);
        let b90d = align_public_share_end_ms(base + 2_000_000, 24 * 90);
        assert_eq!(a90d, b90d);
        assert_eq!(a90d % 3_600_000, 0);
    }
}
