use serde_json::{json, Value};

fn read_tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": properties
    });
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    json!({
        "name": name,
        "description": description,
        "inputSchema": schema,
        "annotations": {
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": true
        }
    })
}

fn write_tool(
    name: &str,
    description: &str,
    properties: Value,
    required: &[&str],
    destructive: bool,
) -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": properties
    });
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    json!({
        "name": name,
        "description": description,
        "inputSchema": schema,
        "annotations": {
            "readOnlyHint": false,
            "destructiveHint": destructive,
            "idempotentHint": false
        }
    })
}

/// Returns the MCP tool catalog.
/// Just like OpenPanel MCP: Read clients only receive read-only tools; Root clients / Write+ org
/// members / local stdio receive all 40 tools including dashboard, chart, alert, and share management.
pub(crate) fn mcp_tool_definitions(can_write: bool) -> Value {
    let mut tools = vec![
        // --- A. Workspace & Project Discovery ---
        read_tool(
            "list_projects",
            "List accessible projects (Read clients see their scoped project; Root clients see all projects in the organization).",
            json!({}),
            &[],
        ),
        read_tool(
            "get_project_info",
            "Get metadata for the active (or specified) project, storage engine, and top tracked event names.",
            json!({
                "project_id": { "type": "string", "description": "Optional project UUID (Root/org credentials only)" },
                "project_slug": { "type": "string", "description": "Optional project slug (Root/org credentials only)" }
            }),
            &[],
        ),
        read_tool(
            "get_dashboard_urls",
            "Return clickable deep-link URLs to Trackdock Web UI views (Overview, Realtime, Dashboards, Report Studio, Funnels, Retention, Revenue, Events, Profiles, Replays, AI & GEO, Alerts, Settings) and each saved dashboard.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "base_url": { "type": "string", "description": "Optional override for Trackdock UI origin (e.g. https://analytics.example.com)" }
            }),
            &[],
        ),
        // --- B. Core Analytics & Traffic ---
        read_tool(
            "query_metrics",
            "Query overview KPIs (total_events, unique_visitors, total_sessions, pageviews, bounce_rate, avg_session_duration_ms, total_revenue, revenue_by_currency) with optional previous-period comparison and filters.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 24, max 8760)" },
                "start_ms": { "type": "integer", "description": "Optional explicit range start (epoch ms)" },
                "end_ms": { "type": "integer", "description": "Optional explicit range end (epoch ms)" },
                "compare_previous": { "type": "boolean", "description": "Compare against previous period (default true)" },
                "filters": { "type": "array", "description": "Optional FilterRule array" }
            }),
            &[],
        ),
        read_tool(
            "query_live_stats",
            "Get real-time online visitors (last 5m), AI search live visitors, active sessions, top active pages/countries (last 30m), and 30-minute per-minute activity.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" }
            }),
            &[],
        ),
        read_tool(
            "get_top_pages",
            "Get top pages, entry pages, or exit pages ranked by pageviews or sessions.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "mode": { "type": "string", "enum": ["top", "entry", "exit"], "description": "top (pageviews), entry (landing sessions), or exit (exit sessions). Default: top" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max rows (default 15, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "get_top_referrers",
            "Get top traffic sources, referrers, channels, AI engines, or UTM parameters.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "dimension": {
                    "type": "string",
                    "enum": ["referrer", "channel", "ai_engine", "utm_source", "utm_medium", "utm_campaign", "origin"],
                    "description": "Traffic attribution dimension (default: referrer)"
                },
                "agg": { "type": "string", "enum": ["unique_users", "unique_sessions", "count"], "description": "Aggregation metric (default: unique_sessions)" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max rows (default 15, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "get_geo_breakdown",
            "Break down visitors by geography (country, region, or city).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "level": { "type": "string", "enum": ["country", "region", "city"], "description": "Geographic level (default: country)" },
                "agg": { "type": "string", "enum": ["unique_users", "unique_sessions", "count"], "description": "Default: unique_users" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max rows (default 20, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "get_tech_breakdown",
            "Break down visitors by technology or ingest source (device, os, browser, or source: web/mobile/desktop/server/webhook).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "dimension": { "type": "string", "enum": ["device", "os", "browser", "source"], "description": "Default: browser" },
                "agg": { "type": "string", "enum": ["unique_users", "unique_sessions", "count"], "description": "Default: unique_users" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max rows (default 15, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "list_event_names",
            "Discover all tracked event names in the project ranked by volume. Call this first before constructing custom funnels, trends, or reports.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 720 / 30d)" },
                "limit": { "type": "integer", "description": "Max event names (default 50, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "query_trends",
            "Execute a time-series TrendQuery. Accepts either a full `query` object or ergonomic flat params (`events`, `agg`, `bucket`, `hours`, `breakdown`, `filters`).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "query": { "type": "object", "description": "Full TrendQuery JSON (optional if flat params are supplied)" },
                "events": { "type": "array", "items": { "type": "string" }, "description": "Event names to plot (e.g. [\"screen_view\", \"signup_completed\"]; use \"$all\" for all events)" },
                "agg": { "type": "string", "enum": ["count", "unique_users", "unique_sessions", "events_per_user", "sum", "avg", "p95"], "description": "Default: unique_users" },
                "bucket": { "type": "string", "enum": ["minute", "hour", "day", "week", "month"], "description": "Default: day" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "breakdown": { "type": "string", "description": "Optional breakdown column (e.g. channel, country, path, ai_engine) or props.<key>" },
                "filters": { "type": "array" }
            }),
            &[],
        ),
        read_tool(
            "query_breakdown",
            "Break down events by any standard column (name, path, channel, ai_engine, referrer, country, region, city, asn, network_provider, device, browser, os, source, currency) or custom property (`props.<key>`). Accepts full `query` or flat params.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "query": { "type": "object", "description": "Full BreakdownQuery JSON (optional if flat params are supplied)" },
                "dimension": { "type": "string", "description": "Column name or props.<key> (e.g. channel, path, country, props.plan)" },
                "event_name": { "type": "string", "description": "Optional event name filter (omit or \"$all\" for all events)" },
                "agg": { "type": "string", "enum": ["count", "unique_users", "unique_sessions", "sum", "avg", "p95", "events_per_user"], "description": "Default: count" },
                "agg_field": { "type": "string", "description": "Numeric field for sum/avg/p95 (e.g. revenue or props.latency_ms)" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max rows (default 15, max 100)" },
                "filters": { "type": "array" }
            }),
            &[],
        ),
        read_tool(
            "query_session_breakdown",
            "Break down sessions by session-level dimensions (entry_path, exit_path, referrer, channel, ai_engine, country, device, browser, os).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "dimension": {
                    "type": "string",
                    "enum": ["entry_path", "exit_path", "referrer", "channel", "ai_engine", "country", "device", "browser", "os"]
                },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max rows (default 15, max 100)" }
            }),
            &["dimension"],
        ),
        read_tool(
            "query_funnel",
            "Evaluate a 2-8 step conversion funnel (loose or strict order) with window_seconds. Accepts full `query` or flat `steps` array of event names.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "query": { "type": "object", "description": "Full FunnelQuery JSON (optional if flat `steps` are supplied)" },
                "steps": { "type": "array", "description": "Array of 2-8 event name strings or {label, event_name, filters} objects" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "window_seconds": { "type": "integer", "description": "Conversion window in seconds (default 604800 / 7d)" },
                "order": { "type": "string", "enum": ["loose", "strict"], "description": "Default: loose" }
            }),
            &[],
        ),
        read_tool(
            "query_retention",
            "Compute a cohort retention matrix over day/week/month periods. Accepts full `query` or flat params (`start_event`, `return_event`, `period`, `periods`, `hours`).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "query": { "type": "object", "description": "Full RetentionQuery JSON (optional if flat params are supplied)" },
                "start_event": { "type": "string", "description": "Cohort entry event name (default: screen_view)" },
                "return_event": { "type": "string", "description": "Return event name (omit for same/any return event)" },
                "period": { "type": "string", "enum": ["day", "week", "month"], "description": "Default: day" },
                "periods": { "type": "integer", "description": "Number of retention buckets (default 7, max 30)" },
                "hours": { "type": "integer", "description": "Lookback hours (default 336 / 14d)" }
            }),
            &[],
        ),
        read_tool(
            "list_recent_events",
            "List recent raw events with optional event_name or profile_id filter.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 24)" },
                "event_name": { "type": "string" },
                "profile_id": { "type": "string" },
                "limit": { "type": "integer", "description": "Max events (default 50, max 200)" }
            }),
            &[],
        ),
        read_tool(
            "list_sessions",
            "List visitor sessions with entry/exit pages, duration, bounce status, referrer, location, OS, and browser, with optional search and filters.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "search": { "type": "string", "description": "Search by path, referrer, session_id, profile_id, country, OS, or browser" },
                "bounce": { "type": "boolean", "description": "Filter bounced (true) or engaged (false) sessions" },
                "country": { "type": "string" },
                "channel": { "type": "string" },
                "os": { "type": "string" },
                "browser": { "type": "string" },
                "limit": { "type": "integer", "description": "Default 50, max 200" },
                "offset": { "type": "integer", "description": "Default 0" }
            }),
            &[],
        ),
        // --- C. Revenue & Attribution ---
        read_tool(
            "query_revenue_summary",
            "Comprehensive $revenue report: total revenue, paying customers, ARPU, AOV, currency map, breakdown by channel/country/ai_engine/plan, and recent $revenue transactions.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 720 / 30d)" },
                "recent_limit": { "type": "integer", "description": "Number of recent transactions to include (default 15, max 50)" }
            }),
            &[],
        ),
        // --- D. Profiles & Session Replays ---
        read_tool(
            "list_profiles",
            "Search and list user profiles by email, profile_id, name, or custom properties.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "search": { "type": "string", "description": "Optional search query (email, profile_id, name, plan)" },
                "limit": { "type": "integer", "description": "Default 20, max 100" },
                "offset": { "type": "integer", "description": "Default 0" }
            }),
            &[],
        ),
        read_tool(
            "get_profile_timeline",
            "Inspect a single user's stitched anonymous+identified event timeline and profile counters.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "profile_id": { "type": "string" },
                "limit": { "type": "integer", "description": "Default 50, max 200" }
            }),
            &["profile_id"],
        ),
        read_tool(
            "list_replay_sessions",
            "List recorded rrweb session replays with duration, event counts, paths, and profile IDs.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Default 20, max 100" }
            }),
            &[],
        ),
        read_tool(
            "get_replay_session",
            "Inspect segment metadata and summary for a specific recorded replay session_id.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "session_id": { "type": "string" },
                "include_payload": { "type": "boolean", "description": "Include raw rrweb JSON payload (default false to keep context compact)" }
            }),
            &["session_id"],
        ),
        // --- E. AI Search (GEO), Crawlers & LLM Observability ---
        read_tool(
            "query_ai_referrals",
            "Analyze AI Search Engine (GEO) traffic attribution (ChatGPT, Perplexity, Claude, DeepSeek, Kimi, Gemini), AI visitor share, and top landing paths from AI search.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" }
            }),
            &[],
        ),
        read_tool(
            "query_crawler_summary",
            "Summarize GEO AI crawler telemetry (OAI-SearchBot, PerplexityBot, ClaudeBot, GPTBot, etc.), intent categories, error/block counts, and top crawled paths.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" }
            }),
            &[],
        ),
        read_tool(
            "query_geo_pages",
            "Correlate per-path AI crawler hits/errors with AI search referral sessions, bounce rate, duration, revenue, and diagnostic status (performing, blocked, crawled_no_referrals, under_crawled).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max paths to return (default 50, max 200)" }
            }),
            &[],
        ),
        read_tool(
            "query_geo_trends",
            "Query time-series GEO activity trends comparing AI search referral sessions against search_index, live_fetch, training crawler hits and 4xx/5xx crawler errors.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "bucket": { "type": "string", "enum": ["hour", "day", "week"], "description": "Time bucket granularity (default day)" }
            }),
            &[],
        ),
        read_tool(
            "query_geo_path_detail",
            "Drill down into a single path's GEO telemetry: AI bots, HTTP status codes, AI referral engines, and downstream events triggered by AI-referred sessions.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "path": { "type": "string", "description": "Page path to inspect (e.g. /docs/quickstart)" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" }
            }),
            &["path"],
        ),
        read_tool(
            "query_search_engines",
            "Break down organic search engines (Google, Bing, DuckDuckGo, Baidu, Brave, Kagi, Yandex, Yahoo, etc.) alongside AI search engines (ChatGPT, Perplexity, Claude, Gemini, DeepSeek, Kimi) with sessions, bounce rate, duration, and attributed revenue.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" },
                "limit": { "type": "integer", "description": "Max engines to return (default 25, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "query_gsc_overview",
            "Query connected Google Search Console overview KPIs (clicks, impressions, CTR, avg position with previous-period deltas), daily trend, branded vs non-branded split, and device/country breakdown.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 672 / 28d)" }
            }),
            &[],
        ),
        read_tool(
            "query_gsc_queries",
            "Query top Google Search Console search terms with branded flags, period-over-period deltas, and curated SEO opportunities (strike_zone rank 4-15, low_ctr top 5, rising, falling).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 672 / 28d)" },
                "limit": { "type": "integer", "description": "Max queries to return (default 50)" }
            }),
            &[],
        ),
        read_tool(
            "query_gsc_pages",
            "Correlate Google Search Console page clicks, impressions, CTR, and rank with Trackdock onsite sessions, AI crawler hits, AI search referrals, revenue, and SEO×GEO diagnostic signals (ai_overview_risk, seo_strong_geo_weak, geo_leading_seo).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 672 / 28d)" },
                "limit": { "type": "integer", "description": "Max pages to return (default 50)" }
            }),
            &[],
        ),
        read_tool(
            "query_ai_observability",
            "Summarize LLM $ai_generation calls, token usage, cost_usd, average and P95 latency per model.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "hours": { "type": "integer", "description": "Lookback hours (default 168 / 7d)" }
            }),
            &[],
        ),
        // --- F. Dashboards & Saved Reports (Read + Execute) ---
        read_tool(
            "list_dashboards",
            "List all dashboards in the project with chart counts and chart group names.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" }
            }),
            &[],
        ),
        read_tool(
            "get_dashboard",
            "Get a specific dashboard by dashboard_id along with all of its saved charts and query specs.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "dashboard_id": { "type": "string" }
            }),
            &["dashboard_id"],
        ),
        read_tool(
            "list_reports",
            "List saved charts/reports in a specific dashboard (or across all dashboards in the project).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "dashboard_id": { "type": "string", "description": "Optional dashboard UUID; omit to list charts across all dashboards" }
            }),
            &[],
        ),
        read_tool(
            "get_report_data",
            "Execute a saved chart/report by chart_id and return its live analytical data (trends, breakdowns, funnels, retention, or KPI metrics).",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "chart_id": { "type": "string", "description": "UUID of the saved chart/report" },
                "hours": { "type": "integer", "description": "Optional lookback hours override (defaults to the chart's saved range)" }
            }),
            &["chart_id"],
        ),
        // --- G. Alerts & Public Shares (Read) ---
        read_tool(
            "list_alerts",
            "List configured real-time alert rules and recent alert trigger/delivery history.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" },
                "delivery_limit": { "type": "integer", "description": "Max recent delivery rows (default 20, max 100)" }
            }),
            &[],
        ),
        read_tool(
            "list_share_links",
            "List active public read-only share links for the project.",
            json!({
                "project_id": { "type": "string" },
                "project_slug": { "type": "string" }
            }),
            &[],
        ),
    ];

    // --- H. Write / Management Tools (Root Client / Write+ Org Member / Local Stdio only) ---
    if can_write {
        tools.extend([
            write_tool(
                "create_dashboard",
                "Create a new dashboard in the project (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "name": { "type": "string", "description": "Dashboard title (1-100 chars)" },
                    "description": { "type": "string", "description": "Optional description" }
                }),
                &["name"],
                false,
            ),
            write_tool(
                "update_dashboard",
                "Rename or update the description of an existing dashboard (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "dashboard_id": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" }
                }),
                &["dashboard_id", "name"],
                false,
            ),
            write_tool(
                "delete_dashboard",
                "Permanently delete a dashboard and its pinned charts (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "dashboard_id": { "type": "string" }
                }),
                &["dashboard_id"],
                true,
            ),
            write_tool(
                "create_report",
                "Create and pin a new chart/report to a dashboard. Supports full `query_spec` or ergonomic fields (`events`, `agg`, `breakdown`, `range`, `group`, `span`, `funnel_steps`) compatible with Trackdock's Web UI.",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "dashboard_id": { "type": "string", "description": "Target dashboard UUID (omit to pin to the project's default dashboard)" },
                    "name": { "type": "string", "description": "Chart title" },
                    "chart_type": { "type": "string", "enum": ["line", "area", "bar", "donut", "funnel", "retention", "metric", "table"] },
                    "group": { "type": "string", "description": "Optional dashboard collapsible group/section name (e.g. Growth, Revenue)" },
                    "span": { "type": "integer", "enum": [1, 2], "description": "Card width: 1 (half) or 2 (full)" },
                    "range": { "type": "string", "enum": ["24h", "7d", "30d", "90d"], "description": "Default: 7d" },
                    "events": { "type": "array", "items": { "type": "string" }, "description": "Event names for trend/bar/donut/metric charts" },
                    "agg": { "type": "string", "enum": ["count", "unique_users", "unique_sessions", "events_per_user", "sum", "avg", "p95"] },
                    "breakdown": { "type": "string", "description": "Breakdown dimension (e.g. channel, country, path, ai_engine, props.plan)" },
                    "funnel_steps": { "type": "array", "items": { "type": "string" }, "description": "2-8 event names when chart_type is funnel" },
                    "query_spec": { "type": "object", "description": "Optional explicit CustomChartSpec JSON (merged with above fields)" }
                }),
                &["name", "chart_type"],
                false,
            ),
            write_tool(
                "update_report",
                "Update a saved chart/report's name, chart_type, group, or query_spec (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "chart_id": { "type": "string" },
                    "name": { "type": "string" },
                    "chart_type": { "type": "string", "enum": ["line", "area", "bar", "donut", "funnel", "retention", "metric", "table"] },
                    "group": { "type": "string" },
                    "query_spec": { "type": "object" }
                }),
                &["chart_id"],
                false,
            ),
            write_tool(
                "delete_report",
                "Delete a saved chart/report from its dashboard (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "chart_id": { "type": "string" }
                }),
                &["chart_id"],
                true,
            ),
            write_tool(
                "create_alert",
                "Create a real-time or scheduled alert rule (`event_realtime`, `metric_threshold`, `funnel_drop`, `digest`, `geo_crawler_error_spike`, or `geo_referral_drop`) with optional validated Slack/Discord/Webhook channels.",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "name": { "type": "string" },
                    "kind": { "type": "string", "enum": ["event_realtime", "metric_threshold", "funnel_drop", "digest", "geo_crawler_error_spike", "geo_referral_drop"] },
                    "condition_spec": { "type": "object", "description": "Condition JSON (e.g. {\"event_name\": \"$revenue\", \"min_revenue\": 50} or {\"threshold\": 20, \"min_hits\": 5})" },
                    "channels_spec": { "type": "array", "description": "Optional webhook channels [{\"type\": \"slack\"|\"discord\"|\"webhook\", \"url\": \"https://...\"}]" },
                    "cooldown_seconds": { "type": "integer", "description": "Cooldown seconds (default 120)" }
                }),
                &["name", "kind", "condition_spec"],
                false,
            ),
            write_tool(
                "run_geo_site_audit",
                "Audit a site's /robots.txt bot policies (and WAF conflicts), /llms.txt readiness, and /sitemap.xml AI crawler coverage against live telemetry (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "origin": { "type": "string", "description": "Optional target origin (defaults to the project's configured domain)" },
                    "hours": { "type": "integer", "description": "Lookback hours for telemetry correlation (default 720 / 30d)" }
                }),
                &[],
                false,
            ),
            write_tool(
                "update_alert",
                "Enable, pause, or edit an existing alert rule (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "alert_id": { "type": "string" },
                    "enabled": { "type": "boolean" },
                    "name": { "type": "string" },
                    "condition_spec": { "type": "object" },
                    "channels_spec": { "type": "array" },
                    "cooldown_seconds": { "type": "integer" }
                }),
                &["alert_id"],
                false,
            ),
            write_tool(
                "delete_alert",
                "Delete an alert rule (Root / Write+ permission required).",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "alert_id": { "type": "string" }
                }),
                &["alert_id"],
                true,
            ),
            write_tool(
                "create_share_link",
                "Create a public read-only share link for the project or a specific dashboard, with optional password protection.",
                json!({
                    "project_id": { "type": "string" },
                    "project_slug": { "type": "string" },
                    "dashboard_id": { "type": "string", "description": "Optional dashboard UUID to share" },
                    "password": { "type": "string", "description": "Optional password to protect the link" },
                    "expires_in_hours": { "type": "integer", "description": "Optional expiration TTL in hours" }
                }),
                &[],
                false,
            ),
        ]);
    }

    Value::Array(tools)
}

pub(crate) fn mcp_resource_definitions() -> Value {
    json!([
        {
            "uri": "trackdock://project/current",
            "name": "Active Project Metadata",
            "description": "Project metadata, storage engine, and current MCP permission scope.",
            "mimeType": "application/json"
        },
        {
            "uri": "trackdock://project/events",
            "name": "Tracked Event Catalog (30d)",
            "description": "All tracked event names and their 30-day counts in the active project.",
            "mimeType": "application/json"
        },
        {
            "uri": "trackdock://project/dashboards",
            "name": "Project Dashboards & Charts",
            "description": "All saved dashboards and pinned charts (including chart groups) in the active project.",
            "mimeType": "application/json"
        }
    ])
}

pub(crate) fn mcp_prompt_definitions() -> Value {
    json!([
        {
            "name": "executive_summary",
            "description": "Generate an executive product & growth summary (KPIs, period-over-period growth, top pages, traffic sources, revenue, and AI Search share).",
            "arguments": [
                { "name": "hours", "description": "Lookback hours (default 168 for 7d)", "required": false },
                { "name": "project_slug", "description": "Optional target project slug", "required": false }
            ]
        },
        {
            "name": "conversion_audit",
            "description": "Audit signup & purchase conversion funnels, retention cohorts, and top drop-off pages.",
            "arguments": [
                { "name": "hours", "description": "Lookback hours (default 336 for 14d)", "required": false },
                { "name": "project_slug", "description": "Optional target project slug", "required": false }
            ]
        },
        {
            "name": "ai_geo_report",
            "description": "Produce a full AI Search (GEO), AI Crawler coverage, and LLM Observability cost/latency report.",
            "arguments": [
                { "name": "hours", "description": "Lookback hours (default 168 for 7d)", "required": false },
                { "name": "project_slug", "description": "Optional target project slug", "required": false }
            ]
        },
        {
            "name": "revenue_attribution",
            "description": "Break down $revenue by channel, plan, country, and AI search engine, and inspect recent high-value customers.",
            "arguments": [
                { "name": "hours", "description": "Lookback hours (default 720 for 30d)", "required": false },
                { "name": "project_slug", "description": "Optional target project slug", "required": false }
            ]
        },
        {
            "name": "build_dashboard",
            "description": "Inspect live project events and create a well-organized grouped Trackdock dashboard with charts (requires Root/Write+ MCP token).",
            "arguments": [
                { "name": "goal", "description": "Dashboard focus (e.g. Growth, AI & GEO, Revenue, Mobile Health)", "required": false },
                { "name": "project_slug", "description": "Optional target project slug", "required": false }
            ]
        }
    ])
}

pub(crate) fn render_prompt(name: &str, args: &Value) -> Result<Value, String> {
    let hours = args
        .get("hours")
        .and_then(|v| v.as_str().map(ToOwned::to_owned).or_else(|| v.as_i64().map(|n| n.to_string())))
        .unwrap_or_else(|| "168".into());
    let project_hint = args
        .get("project_slug")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| format!(" for project `{s}`"))
        .unwrap_or_default();

    let (description, instruction) = match name {
        "executive_summary" => (
            "Executive analytics & growth summary",
            format!(
                "Produce a concise executive analytics report{project_hint} covering the last {hours} hours. \
                 Call `query_metrics` (compare_previous=true), `get_top_pages`, `get_top_referrers` (dimension=channel), \
                 `query_revenue_summary`, `query_ai_referrals`, and `get_dashboard_urls`. Highlight key KPI deltas, \
                 top growth drivers, anomalies, and include clickable Trackdock dashboard links."
            ),
        ),
        "conversion_audit" => (
            "Funnel & retention conversion audit",
            format!(
                "Run a conversion & retention audit{project_hint} over the last {hours} hours. \
                 First call `list_event_names` to verify real tracked events, then run `query_funnel`, \
                 `query_retention`, and `get_top_pages` (mode=exit). Identify the biggest drop-off step and \
                 recommend 3 concrete product experiments."
            ),
        ),
        "ai_geo_report" => (
            "AI Search (GEO), Crawler & LLM Observability report",
            format!(
                "Prepare an AI & GEO intelligence report{project_hint} for the last {hours} hours. \
                 Call `query_ai_referrals`, `query_crawler_summary`, and `query_ai_observability`. \
                 Compare human AI-search referral volume against AI bot crawl frequency, flag any blocked/5xx crawled paths, \
                 and summarize LLM token spend & P95 latency per model."
            ),
        ),
        "revenue_attribution" => (
            "Revenue & channel attribution report",
            format!(
                "Analyze monetization & attribution{project_hint} over the last {hours} hours. \
                 Call `query_revenue_summary`, inspect the top 2 recent paying customers via `get_profile_timeline`, \
                 and explain which channels, plans, and AI search engines drive the highest ARPU and conversion."
            ),
        ),
        "build_dashboard" => {
            let goal = args
                .get("goal")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("Core Growth & Conversion");
            (
                "Create a curated grouped dashboard",
                format!(
                    "Design and create a Trackdock dashboard focused on \"{goal}\"{project_hint}. \
                     1) Call `get_project_info` and `list_event_names` to inspect real events. \
                     2) Call `create_dashboard` with a clear title and description. \
                     3) Pin 4-6 complementary charts via `create_report` organized into 2 clean `group` sections \
                     (mixing line/area trends, bar/donut breakdowns, and a funnel or retention chart). \
                     4) Return `get_dashboard_urls` so the user can open it immediately."
                ),
            )
        }
        other => return Err(format!("unknown MCP prompt: {other}")),
    };

    Ok(json!({
        "description": description,
        "messages": [
            {
                "role": "user",
                "content": {
                    "type": "text",
                    "text": instruction
                }
            }
        ]
    }))
}
