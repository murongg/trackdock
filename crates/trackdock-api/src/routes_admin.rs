use std::collections::HashMap;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use trackdock_core::{
    AdminOrgSummary, AdminOrgUpdate, AdminUserUpdate, DateRange, InstanceSettings, MetricsQuery,
    OrganizationRecord, TrackdockError, UserRecord,
};
use uuid::Uuid;

use crate::auth::{effective_instance_settings, require_instance_admin};
use crate::{ApiError, AppState};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProjectUsageCounts {
    events_24h: u64,
    events_30d: u64,
}

async fn load_project_usage(
    state: &AppState,
    project_ids: &[Uuid],
) -> Result<HashMap<Uuid, ProjectUsageCounts>, ApiError> {
    if project_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let now_ms = Utc::now().timestamp_millis();
    let range_24h = DateRange {
        start_ms: now_ms - 86_400_000,
        end_ms: now_ms,
        timezone: "UTC".into(),
    };
    let range_30d = DateRange {
        start_ms: now_ms - 30 * 86_400_000,
        end_ms: now_ms,
        timezone: "UTC".into(),
    };

    let mut out = HashMap::with_capacity(project_ids.len());
    for &pid in project_ids {
        let cache_key = format!("admin:usage:{pid}");
        if let Ok(Some(raw)) = state.cache.get_bytes(&cache_key).await {
            if let Ok(cached) = serde_json::from_slice::<ProjectUsageCounts>(&raw) {
                out.insert(pid, cached);
                continue;
            }
        }
        let m24 = state
            .events
            .query_metrics(&MetricsQuery {
                project_id: pid,
                range: range_24h.clone(),
                filters: Vec::new(),
                compare_previous: false,
            })
            .await?;
        let m30 = state
            .events
            .query_metrics(&MetricsQuery {
                project_id: pid,
                range: range_30d.clone(),
                filters: Vec::new(),
                compare_previous: false,
            })
            .await?;
        let counts = ProjectUsageCounts {
            events_24h: m24.total_events,
            events_30d: m30.total_events,
        };
        if let Ok(bytes) = serde_json::to_vec(&counts) {
            let _ = state
                .cache
                .set_bytes(&cache_key, bytes, Duration::from_secs(60))
                .await;
        }
        out.insert(pid, counts);
    }
    Ok(out)
}

#[derive(Serialize)]
struct AdminOrgDto {
    org: OrganizationRecord,
    member_count: u64,
    project_count: u64,
    events_24h: u64,
    events_30d: u64,
}

fn enrich_orgs(
    summaries: Vec<AdminOrgSummary>,
    usage: &HashMap<Uuid, ProjectUsageCounts>,
) -> Vec<AdminOrgDto> {
    summaries
        .into_iter()
        .map(|s| {
            let mut events_24h = 0u64;
            let mut events_30d = 0u64;
            for pid in &s.project_ids {
                if let Some(u) = usage.get(pid) {
                    events_24h = events_24h.saturating_add(u.events_24h);
                    events_30d = events_30d.saturating_add(u.events_30d);
                }
            }
            AdminOrgDto {
                org: s.org,
                member_count: s.member_count,
                project_count: s.project_count,
                events_24h,
                events_30d,
            }
        })
        .collect()
}

pub async fn admin_overview(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;
    let org_summaries = state.meta.list_admin_org_summaries().await?;
    let user_summaries = state.meta.list_admin_user_summaries().await?;
    let settings = effective_instance_settings(&state).await?;

    let all_project_ids: Vec<Uuid> = org_summaries
        .iter()
        .flat_map(|s| s.project_ids.iter().copied())
        .collect();
    let usage = load_project_usage(&state, &all_project_ids).await?;
    let mut enriched_orgs = enrich_orgs(org_summaries, &usage);

    let total_orgs = enriched_orgs.len() as u64;
    let active_orgs = enriched_orgs
        .iter()
        .filter(|o| o.org.status == "active")
        .count() as u64;
    let suspended_orgs = total_orgs.saturating_sub(active_orgs);
    let total_projects = all_project_ids.len() as u64;

    let total_users = user_summaries.len() as u64;
    let disabled_users = user_summaries
        .iter()
        .filter(|u| u.user.disabled_at_ms.is_some())
        .count() as u64;
    let active_admins = user_summaries
        .iter()
        .filter(|u| u.user.is_instance_admin && u.user.disabled_at_ms.is_none())
        .count() as u64;

    let total_events_24h: u64 = enriched_orgs.iter().map(|o| o.events_24h).sum();
    let total_events_30d: u64 = enriched_orgs.iter().map(|o| o.events_30d).sum();

    enriched_orgs.sort_by(|a, b| b.events_30d.cmp(&a.events_30d));
    let top_orgs: Vec<AdminOrgDto> = enriched_orgs.into_iter().take(10).collect();

    let topology = trackdock_core::config::TopologySummary {
        cache: state.cache.backend(),
        realtime: state.realtime.backend(),
        ..state.config.topology_summary()
    };
    let tier = if topology.cache == "redis" || topology.cache == "valkey" {
        "l4"
    } else if topology.realtime == "nats" || topology.queue == "nats" {
        "l3"
    } else if topology.events == "clickhouse" {
        "l2"
    } else if topology.meta == "postgres" {
        "l1"
    } else {
        "l0"
    };

    Ok(Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "topology": {
            "tier": tier,
            "meta": topology.meta,
            "events": topology.events,
            "queue": topology.queue,
            "mode": topology.mode,
            "realtime": topology.realtime,
            "cache": topology.cache,
            "storage": topology.storage,
        },
        "settings": settings,
        "stats": {
            "total_orgs": total_orgs,
            "active_orgs": active_orgs,
            "suspended_orgs": suspended_orgs,
            "total_projects": total_projects,
            "total_users": total_users,
            "disabled_users": disabled_users,
            "active_admins": active_admins,
            "total_events_24h": total_events_24h,
            "total_events_30d": total_events_30d,
        },
        "top_orgs": top_orgs,
    })))
}

pub async fn admin_list_orgs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;
    let org_summaries = state.meta.list_admin_org_summaries().await?;
    let all_project_ids: Vec<Uuid> = org_summaries
        .iter()
        .flat_map(|s| s.project_ids.iter().copied())
        .collect();
    let usage = load_project_usage(&state, &all_project_ids).await?;
    let orgs = enrich_orgs(org_summaries, &usage);
    Ok(Json(json!({ "orgs": orgs })))
}

/// Distinguishes omitted JSON keys (`None`) from explicit `null` (`Some(None)`) for nullable fields.
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
pub struct AdminUpdateOrgRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub monthly_event_limit: Option<Option<i64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub retention_days: Option<Option<i32>>,
}

pub async fn admin_update_org(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
    Json(req): Json<AdminUpdateOrgRequest>,
) -> Result<Json<OrganizationRecord>, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;

    let mut patch = AdminOrgUpdate::default();
    if let Some(raw_name) = req.name {
        let trimmed = raw_name.trim();
        if trimmed.is_empty() || trimmed.len() > 100 {
            return Err(TrackdockError::InvalidInput(
                "organization name must be between 1 and 100 characters".into(),
            )
            .into());
        }
        patch.name = Some(trimmed.to_string());
    }
    if let Some(raw_plan) = req.plan {
        let plan = raw_plan.trim().to_ascii_lowercase();
        if plan.is_empty()
            || plan.len() > 32
            || !plan
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        {
            return Err(TrackdockError::InvalidInput(
                "plan must be 1..=32 lowercase alphanumeric/underscore/hyphen characters".into(),
            )
            .into());
        }
        patch.plan = Some(plan);
    }
    if let Some(raw_status) = req.status {
        let status = raw_status.trim().to_ascii_lowercase();
        if status != "active" && status != "suspended" {
            return Err(TrackdockError::InvalidInput(
                "status must be 'active' or 'suspended'".into(),
            )
            .into());
        }
        patch.status = Some(status);
    }
    if let Some(limit_opt) = req.monthly_event_limit {
        if let Some(limit) = limit_opt {
            if limit <= 0 {
                return Err(TrackdockError::InvalidInput(
                    "monthly_event_limit must be positive or null for unlimited".into(),
                )
                .into());
            }
        }
        patch.monthly_event_limit = Some(limit_opt);
    }
    if let Some(ret_opt) = req.retention_days {
        if let Some(days) = ret_opt {
            if !(7..=3650).contains(&days) {
                return Err(TrackdockError::InvalidInput(
                    "retention_days must be between 7 and 3650 or null".into(),
                )
                .into());
            }
        }
        patch.retention_days = Some(ret_opt);
    }

    let updated = state
        .meta
        .admin_update_org(org_id, &patch)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("organization not found".into()))?;
    Ok(Json(updated))
}

pub async fn admin_delete_org(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(org_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;
    let deleted = state.meta.delete_org(org_id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("organization not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn admin_list_users(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;
    let users = state.meta.list_admin_user_summaries().await?;
    Ok(Json(json!({ "users": users })))
}

#[derive(Deserialize)]
pub struct AdminUpdateUserRequest {
    #[serde(default)]
    pub is_instance_admin: Option<bool>,
    #[serde(default)]
    pub disabled: Option<bool>,
}

pub async fn admin_update_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<Uuid>,
    Json(req): Json<AdminUpdateUserRequest>,
) -> Result<Json<UserRecord>, ApiError> {
    let actor = require_instance_admin(&state, &headers).await?;
    let patch = AdminUserUpdate {
        is_instance_admin: req.is_instance_admin,
        disabled: req.disabled,
    };
    let updated = state
        .meta
        .admin_update_user(user_id, actor.id, &patch)
        .await?
        .ok_or_else(|| TrackdockError::NotFound("user not found".into()))?;
    Ok(Json(updated))
}

pub async fn admin_delete_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let actor = require_instance_admin(&state, &headers).await?;
    let deleted = state.meta.admin_delete_user(user_id, actor.id).await?;
    if !deleted {
        return Err(TrackdockError::NotFound("user not found".into()).into());
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn admin_get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<InstanceSettings>, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;
    let settings = effective_instance_settings(&state).await?;
    Ok(Json(settings))
}

#[derive(Deserialize)]
pub struct AdminUpdateSettingsRequest {
    #[serde(default)]
    pub allow_registration: Option<bool>,
    #[serde(default)]
    pub allow_invitation: Option<bool>,
}

pub async fn admin_update_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AdminUpdateSettingsRequest>,
) -> Result<Json<InstanceSettings>, ApiError> {
    let _admin = require_instance_admin(&state, &headers).await?;
    let updated = state
        .meta
        .update_instance_settings(
            req.allow_registration,
            req.allow_invitation,
            state.config.allow_registration,
            state.config.allow_invitation,
        )
        .await?;
    Ok(Json(updated))
}
