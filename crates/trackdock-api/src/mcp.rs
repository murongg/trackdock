use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use trackdock_core::{
    BreakdownQuery, DateRange, EventListQuery, EventStore, FunnelQuery, MetadataStore,
    MetricsQuery, ProfileTimelineQuery, RetentionQuery, TrackdockError, TrendQuery,
};
use uuid::Uuid;

/// Handles a single JSON-RPC 2.0 MCP request (`initialize`, `tools/list`, `tools/call`).
/// Shared identically between `POST /v1/mcp` (Streamable HTTP) and `trackdock mcp` (stdio CLI).
pub async fn handle_mcp_jsonrpc(
    events: &Arc<dyn EventStore>,
    meta: &Arc<dyn MetadataStore>,
    default_project_id: Uuid,
    req: &Value,
) -> Value {
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or(json!({}));

    match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "trackdock-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        }),
        "notifications/initialized" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": mcp_tool_definitions()
            }
        }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match execute_tool(events, meta, default_project_id, name, args).await {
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

fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "query_metrics",
            "description": "Query overview KPIs (events, unique visitors, sessions, pageviews, bounce rate, avg duration, revenue) with optional previous-period comparison and filters.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "hours": { "type": "integer", "description": "Lookback hours (default 24)" },
                    "compare_previous": { "type": "boolean" },
                    "filters": { "type": "array" }
                }
            }
        },
        {
            "name": "query_live_stats",
            "description": "Get real-time online visitors (last 5m), AI search live visitors, and 30-minute per-minute activity.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "query_trends",
            "description": "Execute a TrendQuery time-series with optional breakdown and aggregation.",
            "inputSchema": { "type": "object", "required": ["query"], "properties": { "query": { "type": "object" } } }
        },
        {
            "name": "query_breakdown",
            "description": "Break down events by any standard column (path, channel, ai_engine, country, browser, os, device) or custom property.",
            "inputSchema": { "type": "object", "required": ["query"], "properties": { "query": { "type": "object" } } }
        },
        {
            "name": "query_funnel",
            "description": "Evaluate a 2-8 step conversion funnel (loose or strict order) with window_seconds.",
            "inputSchema": { "type": "object", "required": ["query"], "properties": { "query": { "type": "object" } } }
        },
        {
            "name": "query_retention",
            "description": "Compute cohort retention matrix over day/week/month periods.",
            "inputSchema": { "type": "object", "required": ["query"], "properties": { "query": { "type": "object" } } }
        },
        {
            "name": "get_profile_timeline",
            "description": "Inspect a single user's stitched anonymous+identified event timeline and profile counters.",
            "inputSchema": {
                "type": "object",
                "required": ["profile_id"],
                "properties": {
                    "profile_id": { "type": "string" },
                    "limit": { "type": "integer" }
                }
            }
        },
        {
            "name": "query_crawler_summary",
            "description": "Summarize GEO AI crawler telemetry (OAI-SearchBot, PerplexityBot, ClaudeBot, etc.) and top crawled paths.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "hours": { "type": "integer", "description": "Lookback hours (default 24)" }
                }
            }
        },
        {
            "name": "query_ai_observability",
            "description": "Summarize LLM $ai_generation calls, tokens, cost_usd, average and P95 latency per model.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "hours": { "type": "integer", "description": "Lookback hours (default 24)" }
                }
            }
        },
        {
            "name": "list_recent_events",
            "description": "List recent raw events with optional event_name or profile_id filter.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "hours": { "type": "integer" },
                    "event_name": { "type": "string" },
                    "profile_id": { "type": "string" },
                    "limit": { "type": "integer" }
                }
            }
        }
    ])
}

fn default_range_from_hours(args: &Value) -> DateRange {
    let hours = args
        .get("hours")
        .and_then(Value::as_i64)
        .unwrap_or(24)
        .clamp(1, 24 * 365);
    let now = Utc::now().timestamp_millis();
    DateRange {
        start_ms: now - hours * 3_600_000,
        end_ms: now,
        timezone: "UTC".into(),
    }
}

async fn execute_tool(
    events: &Arc<dyn EventStore>,
    meta: &Arc<dyn MetadataStore>,
    project_id: Uuid,
    name: &str,
    args: Value,
) -> Result<Value, TrackdockError> {
    let _ = meta;
    match name {
        "query_metrics" => {
            let range = match args.get("range") {
                Some(v) => serde_json::from_value::<DateRange>(v.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid range: {e}")))?,
                None => default_range_from_hours(&args),
            };
            let filters = match args.get("filters") {
                Some(v) => serde_json::from_value(v.clone())
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid filters: {e}")))?,
                None => Vec::new(),
            };
            let compare_previous = args
                .get("compare_previous")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let res = events
                .query_metrics(&MetricsQuery {
                    project_id,
                    range,
                    filters,
                    compare_previous,
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_live_stats" => {
            let res = events
                .query_live_stats(project_id, Utc::now().timestamp_millis())
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_trends" => {
            let mut q: TrendQuery =
                serde_json::from_value(args.get("query").cloned().unwrap_or(args))
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid TrendQuery: {e}")))?;
            q.project_id = project_id;
            let res = events.query_trends(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_breakdown" => {
            let mut q: BreakdownQuery =
                serde_json::from_value(args.get("query").cloned().unwrap_or(args)).map_err(|e| {
                    TrackdockError::InvalidInput(format!("invalid BreakdownQuery: {e}"))
                })?;
            q.project_id = project_id;
            let res = events.query_breakdown(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_funnel" => {
            let mut q: FunnelQuery =
                serde_json::from_value(args.get("query").cloned().unwrap_or(args))
                    .map_err(|e| TrackdockError::InvalidInput(format!("invalid FunnelQuery: {e}")))?;
            q.project_id = project_id;
            let res = events.query_funnel(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_retention" => {
            let mut q: RetentionQuery =
                serde_json::from_value(args.get("query").cloned().unwrap_or(args)).map_err(|e| {
                    TrackdockError::InvalidInput(format!("invalid RetentionQuery: {e}"))
                })?;
            q.project_id = project_id;
            let res = events.query_retention(&q).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "get_profile_timeline" => {
            let profile_id = args
                .get("profile_id")
                .and_then(Value::as_str)
                .ok_or_else(|| TrackdockError::InvalidInput("profile_id is required".into()))?
                .to_string();
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50) as u32;
            let res = events
                .query_profile_timeline(&ProfileTimelineQuery {
                    project_id,
                    profile_id,
                    include_anonymous_history: true,
                    cursor: None,
                    limit: limit.clamp(1, 200),
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_crawler_summary" => {
            let range = default_range_from_hours(&args);
            let res = events.query_crawler_summary(project_id, &range).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "query_ai_observability" => {
            let range = default_range_from_hours(&args);
            let res = events.query_ai_observability(project_id, &range).await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        "list_recent_events" => {
            let range = default_range_from_hours(&args);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50) as u32;
            let res = events
                .query_events(&EventListQuery {
                    project_id,
                    range,
                    event_name: args
                        .get("event_name")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    profile_id: args
                        .get("profile_id")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    filters: vec![],
                    cursor: None,
                    limit: limit.clamp(1, 200),
                })
                .await?;
            Ok(serde_json::to_value(res).unwrap_or(Value::Null))
        }
        other => Err(TrackdockError::NotFound(format!("unknown MCP tool: {other}"))),
    }
}
