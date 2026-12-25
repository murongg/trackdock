mod catalog;
mod tools;

use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use trackdock_core::{
    BreakdownQuery, DateRange, EventStore, FieldRef, MetadataStore, MetricAgg, ProjectRecord,
    StandardColumn, TrackdockError,
};
use uuid::Uuid;

use self::catalog::{
    mcp_prompt_definitions, mcp_resource_definitions, mcp_tool_definitions, render_prompt,
};
use self::tools::execute_tool;

/// Permission and tenant context for an MCP request (shared across Streamable HTTP and stdio CLI).
#[derive(Debug, Clone)]
pub struct McpContext {
    pub default_project_id: Uuid,
    /// Owning organization of `default_project_id` (None for unrestricted local stdio mode).
    pub org_id: Option<Uuid>,
    /// True for Root API clients, authenticated org Write+/Admin/Owner members, or local stdio CLI.
    pub can_write: bool,
    /// True for Root API clients, authenticated org members, or local stdio CLI.
    pub can_list_org_projects: bool,
    /// Optional public origin (e.g. `https://analytics.example.com`) for generating clickable UI links.
    pub base_url: Option<String>,
    /// Optional runtime handle enabling live Google Search Console MCP queries.
    pub gsc: Option<Arc<crate::gsc::GscRuntime>>,
}

impl McpContext {
    pub fn local_stdio(default_project_id: Uuid) -> Self {
        Self {
            default_project_id,
            org_id: None,
            can_write: true,
            can_list_org_projects: true,
            base_url: None,
            gsc: None,
        }
    }
}

/// Backward-compatible entrypoint used by `trackdock mcp` stdio CLI and tests.
pub async fn handle_mcp_jsonrpc(
    events: &Arc<dyn EventStore>,
    meta: &Arc<dyn MetadataStore>,
    default_project_id: Uuid,
    req: &Value,
) -> Value {
    let ctx = McpContext::local_stdio(default_project_id);
    handle_mcp_jsonrpc_with_ctx(events, meta, &ctx, req).await
}

/// Handles a single JSON-RPC 2.0 MCP request (`initialize`, `ping`, `tools/*`, `resources/*`, `prompts/*`).
/// Shared identically between `POST /v1/mcp` / `POST /mcp` (Streamable HTTP) and `trackdock mcp` (stdio CLI).
pub async fn handle_mcp_jsonrpc_with_ctx(
    events: &Arc<dyn EventStore>,
    meta: &Arc<dyn MetadataStore>,
    ctx: &McpContext,
    req: &Value,
) -> Value {
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(json!({}));

    match method {
        "initialize" => {
            let requested_version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-03-26");
            let protocol_version = match requested_version {
                "2024-11-05" | "2025-03-26" => requested_version,
                _ => "2025-03-26",
            };
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": protocol_version,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false },
                        "prompts": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "trackdock-mcp",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "Trackdock Analytics & AI/GEO MCP Server. Start with `list_projects`, `get_project_info`, or `list_event_names` to inspect available events before running funnels, breakdowns, or building dashboards."
                }
            })
        }
        "notifications/initialized" | "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": mcp_tool_definitions(ctx.can_write)
            }
        }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match execute_tool(events, meta, ctx, name, args).await {
                Ok(data) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&data).unwrap_or_else(|_| "{}".into())
                        }]
                    }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "isError": true,
                        "content": [{
                            "type": "text",
                            "text": err.to_string()
                        }]
                    }
                }),
            }
        }
        "resources/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "resources": mcp_resource_definitions()
            }
        }),
        "resources/read" => {
            let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
            match read_resource(events, meta, ctx, uri).await {
                Ok(payload) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "contents": [{
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into())
                        }]
                    }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": -32002,
                        "message": err.to_string()
                    }
                }),
            }
        }
        "prompts/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "prompts": mcp_prompt_definitions()
            }
        }),
        "prompts/get" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            match render_prompt(name, &arguments) {
                Ok(result) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": result
                }),
                Err(msg) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": -32602,
                        "message": msg
                    }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("unsupported MCP method: {other}")
            }
        }),
    }
}

async fn read_resource(
    events: &Arc<dyn EventStore>,
    meta: &Arc<dyn MetadataStore>,
    ctx: &McpContext,
    uri: &str,
) -> Result<Value, TrackdockError> {
    match uri {
        "trackdock://project/current" => {
            let project = meta
                .get_project(ctx.default_project_id)
                .await?
                .ok_or_else(|| TrackdockError::NotFound("default project not found".into()))?;
            Ok(json!({
                "project": project,
                "engine": events.engine_name(),
                "can_write": ctx.can_write,
                "can_list_org_projects": ctx.can_list_org_projects,
            }))
        }
        "trackdock://project/events" => {
            let now = Utc::now().timestamp_millis();
            let range = DateRange {
                start_ms: now - 30 * 24 * 3_600_000,
                end_ms: now,
                timezone: "UTC".into(),
            };
            let rows = events
                .query_breakdown(&BreakdownQuery {
                    project_id: ctx.default_project_id,
                    range,
                    event_name: None,
                    dimension: FieldRef::Column(StandardColumn::Name),
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![],
                    limit: 50,
                })
                .await?;
            Ok(json!({
                "project_id": ctx.default_project_id,
                "window_days": 30,
                "events": rows.rows,
            }))
        }
        "trackdock://project/dashboards" => {
            let dashboards = meta.list_dashboards(ctx.default_project_id).await?;
            let mut items = Vec::with_capacity(dashboards.len());
            for d in dashboards {
                let charts = meta.list_charts(d.id).await?;
                items.push(json!({
                    "dashboard": d,
                    "chart_count": charts.len(),
                    "charts": charts.iter().map(|c| json!({
                        "id": c.id,
                        "name": c.name,
                        "chart_type": c.chart_type,
                        "group": c.query_spec.get("group").and_then(Value::as_str),
                    })).collect::<Vec<_>>(),
                }));
            }
            Ok(json!({
                "project_id": ctx.default_project_id,
                "dashboards": items,
            }))
        }
        other => Err(TrackdockError::NotFound(format!(
            "unknown MCP resource URI: {other}"
        ))),
    }
}

/// Resolves the target project for an MCP tool call, enforcing strict tenant isolation:
/// - Read-only API clients are locked to `ctx.default_project_id`.
/// - Root API clients and org members can switch across projects inside `ctx.org_id` via
///   `project_id` (UUID) or `project_slug`.
pub(crate) async fn resolve_target_project(
    meta: &Arc<dyn MetadataStore>,
    ctx: &McpContext,
    args: &Value,
) -> Result<ProjectRecord, TrackdockError> {
    let requested_id = args
        .get("project_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let requested_slug = args
        .get("project_slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if requested_id.is_none() && requested_slug.is_none() {
        return meta
            .get_project(ctx.default_project_id)
            .await?
            .ok_or_else(|| TrackdockError::NotFound("project not found".into()));
    }

    let accessible = list_accessible_projects(meta, ctx).await?;
    if let Some(pid_raw) = requested_id {
        let pid = Uuid::parse_str(pid_raw)
            .map_err(|_| TrackdockError::InvalidInput(format!("invalid project_id: {pid_raw}")))?;
        return accessible
            .into_iter()
            .find(|p| p.id == pid)
            .ok_or_else(|| {
                TrackdockError::Unauthorized(
                    "project_id is not accessible with current MCP credentials".into(),
                )
            });
    }

    if let Some(slug) = requested_slug {
        return accessible
            .into_iter()
            .find(|p| p.slug.eq_ignore_ascii_case(slug) || p.name.eq_ignore_ascii_case(slug))
            .ok_or_else(|| {
                TrackdockError::NotFound(format!(
                    "project '{slug}' not found or not accessible with current MCP credentials"
                ))
            });
    }

    unreachable!()
}

pub(crate) async fn list_accessible_projects(
    meta: &Arc<dyn MetadataStore>,
    ctx: &McpContext,
) -> Result<Vec<ProjectRecord>, TrackdockError> {
    if !ctx.can_list_org_projects {
        let proj = meta
            .get_project(ctx.default_project_id)
            .await?
            .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
        return Ok(vec![proj]);
    }
    match ctx.org_id {
        Some(org_id) => meta.list_projects_for_org(org_id).await,
        None => meta.list_projects().await,
    }
}

/// Decodes an OpenPanel-compatible MCP token (`base64(client_id:client_secret)` or raw `client_id:client_secret`)
/// into `(client_id, client_secret)`. Returns `None` if the token is not a valid client credential pair
/// (for instance, Trackdock user session tokens `<uuid>.<exp>.<hex_sig>`).
pub fn decode_mcp_token(raw: &str) -> Option<(String, String)> {
    let token = raw.trim();
    if token.is_empty() {
        return None;
    }
    // User session tokens always have two dots (`<uuid>.<exp>.<sig>`); skip base64 decoding for them.
    if token.split('.').count() == 3 {
        return None;
    }
    if let Some((cid, sec)) = token.split_once(':') {
        if !cid.is_empty() && !sec.is_empty() {
            return Some((cid.to_string(), sec.to_string()));
        }
    }
    let decoded = decode_base64_str(token)?;
    let (cid, sec) = decoded.split_once(':')?;
    if cid.is_empty() || sec.is_empty() {
        return None;
    }
    Some((cid.to_string(), sec.to_string()))
}

/// Minimal RFC 4648 base64 decoder (standard + URL-safe alphabets, optional padding) to avoid adding
/// an extra crate dependency solely for `client_id:client_secret` MCP token parsing.
fn decode_base64_str(input: &str) -> Option<String> {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    for b in input.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => continue,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        vals.push(v);
    }
    if vals.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= vals.len() {
        let n = ((vals[i] as u32) << 18)
            | ((vals[i + 1] as u32) << 12)
            | ((vals[i + 2] as u32) << 6)
            | (vals[i + 3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }
    match vals.len() - i {
        2 => {
            let n = ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12);
            out.push(((n >> 16) & 0xff) as u8);
        }
        3 => {
            let n = ((vals[i] as u32) << 18)
                | ((vals[i + 1] as u32) << 12)
                | ((vals[i + 2] as u32) << 6);
            out.push(((n >> 16) & 0xff) as u8);
            out.push(((n >> 8) & 0xff) as u8);
        }
        _ => {}
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::decode_mcp_token;

    #[test]
    fn decodes_openpanel_style_base64_mcp_token() {
        // base64("td_read_123:td_sec_abc") = "dGRfcmVhZF8xMjM6dGRfc2VjX2FiYw=="
        let parsed = decode_mcp_token("dGRfcmVhZF8xMjM6dGRfc2VjX2FiYw==").unwrap();
        assert_eq!(parsed, ("td_read_123".into(), "td_sec_abc".into()));
        // Also supports unpadded URL-safe base64
        let parsed_unpadded = decode_mcp_token("dGRfcmVhZF8xMjM6dGRfc2VjX2FiYw").unwrap();
        assert_eq!(parsed_unpadded, ("td_read_123".into(), "td_sec_abc".into()));
        // Does not misclassify user session JWT-like tokens
        assert!(decode_mcp_token("01900000-0000-7000-8000-000000000000.1999999999999.deadbeef").is_none());
    }
}
