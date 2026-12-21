use std::sync::Arc;

use chrono::Utc;
use serde_json::json;
use trackdock_core::{
    AiCrawlerHit, EnrichedEvent, EventSource, EventStore, MetadataStore, ProfileMutation,
    ReplaySegment, SessionDelta, TrackdockResult,
};
use trackdock_ingest::classify_traffic;
use uuid::Uuid;

pub struct SeedReport {
    pub events: usize,
    pub sessions: usize,
    pub profiles: usize,
    pub crawler_hits: usize,
}

/// Generates deterministic-distribution synthetic analytics & GEO data across the last 24 hours.
/// Strictly synthetic fixtures only (`synth_user_*`, `*.example.test`) for local preview & testing.
pub async fn seed_synthetic_data(
    store: &Arc<dyn EventStore>,
    project_id: Uuid,
    event_count: usize,
) -> TrackdockResult<SeedReport> {
    let now_ms = Utc::now().timestamp_millis();
    let count = event_count.max(20);

    let referrers: &[(&str, &str)] = &[
        ("https://chatgpt.com/", "chatgpt.com"),
        ("https://chatgpt.com/", ""),
        ("https://www.perplexity.ai/search/analytics", ""),
        ("https://claude.ai/", ""),
        ("https://chat.deepseek.com/", ""),
        ("https://kimi.moonshot.cn/", ""),
        ("https://gemini.google.com/", ""),
        ("https://www.google.com/", ""),
        ("https://www.google.com/", ""),
        ("https://news.ycombinator.com/", ""),
        ("https://github.com/trackdock/trackdock", ""),
        ("", ""),
    ];

    let paths = ["/", "/docs", "/pricing", "/features", "/geo", "/signup", "/checkout"];
    let countries = ["US", "CN", "DE", "GB", "JP", "SG", "CA", "FR"];
    let regions = ["California", "Beijing", "Bavaria", "London", "Tokyo", "Central", "Ontario", "Ile-de-France"];
    let cities = ["San Francisco", "Beijing", "Munich", "London", "Tokyo", "Singapore", "Toronto", "Paris"];
    let devices = ["desktop", "desktop", "desktop", "mobile", "tablet"];
    let browsers = ["Chrome", "Safari", "Firefox", "Edge", "Arc"];
    let os_list = ["macOS", "Windows", "Linux", "iOS", "Android"];
    let plans = ["free", "pro", "team", "enterprise"];
    let llm_models: &[(&str, &str, u64, u64, f64, f64)] = &[
        ("claude-3.7-sonnet", "anthropic", 920, 340, 0.0079, 860.0),
        ("gpt-4o-mini", "openai", 640, 220, 0.0012, 410.0),
        ("gemini-2.5-pro", "google", 1180, 410, 0.0046, 720.0),
        ("deepseek-r1", "deepseek", 780, 520, 0.0019, 980.0),
    ];

    let mut events = Vec::with_capacity(count);
    let mut sessions = Vec::new();
    let mut mutations = Vec::new();

    let user_pool = (count / 4).clamp(12, 80);

    // Seed synthetic user profiles & counters first
    for u in 0..user_pool {
        let profile_id = format!("synth_user_{:03}", u + 1);
        let device_id = format!("dev_synth_{:03}", u + 1);
        let seen_at = now_ms - ((u as i64) * 900_000) % (24 * 3_600_000);
        let plan = plans[u % plans.len()];

        mutations.push(ProfileMutation::Identify {
            project_id,
            profile_id: profile_id.clone(),
            device_id: Some(device_id),
            email: Some(format!("user{:03}@example.test", u + 1)),
            first_name: Some(format!("User{:03}", u + 1)),
            last_name: Some("Synthetic".into()),
            avatar: None,
            properties: json!({ "plan": plan, "cohort": "2026-W51" }),
            seen_at_ms: seen_at,
        });
        mutations.push(ProfileMutation::Increment {
            operation_id: Uuid::now_v7(),
            project_id,
            profile_id,
            metric_key: "events_sent".into(),
            delta: ((u % 9) + 1) as f64,
            updated_at_ms: seen_at,
        });
    }

    // Seed synthetic events & matching sessions across the last 7 days (dense in last 24h & 30m
    // so 24h/7d/30d views, previous-period comparison, funnels, and daily retention cohorts all shine).
    for i in 0..count {
        let u = i % user_pool;
        let profile_id = format!("synth_user_{:03}", u + 1);
        let device_id = format!("dev_synth_{:03}", u + 1);
        let session_idx = i / 3;
        let session_id = format!("sess_synth_{:04}", session_idx + 1);

        let progress = (i as f64) / (count as f64);
        let created_at_ms = if i >= count.saturating_sub(18) {
            // Recent 25 minutes for live online pulse & 30m sparkline
            let min_ago = ((count - i) as i64) * 80_000;
            now_ms - min_ago
        } else if i % 3 == 0 {
            // Spread 1/3 across 24h..7d for comparison deltas & multi-day retention cohorts
            let days_ago = 1.0 + ((i % 6) as f64) + (progress * 0.8);
            now_ms - (days_ago * 86_400_000.0) as i64
        } else {
            // Dense 24h diurnal wave
            let wave_shift =
                ((progress * std::f64::consts::TAU * 2.0).sin() * 0.045).clamp(-0.045, 0.045);
            let hour_offset = ((1.0 - progress + wave_shift).clamp(0.01, 0.99)) * 23.0;
            now_ms - (hour_offset * 3_600_000.0) as i64
        };

        let (referrer, utm_source) = referrers[(i * 5 + (i / 11)) % referrers.len()];
        let (channel, ai_engine) = classify_traffic(referrer, utm_source);
        let path = paths[(i + u) % paths.len()];
        let geo_idx = (u * 3 + i) % countries.len();
        let country = countries[geo_idx];
        let region = regions[geo_idx];
        let city = cities[geo_idx];
        let device = devices[(u + i) % devices.len()];
        let browser = browsers[(u + i * 2) % browsers.len()];
        let os = os_list[(u + i) % os_list.len()];
        let plan = plans[u % plans.len()];

        let (name, revenue, currency, properties) = match i % 12 {
            0 | 1 | 2 | 3 | 4 => (
                "screen_view",
                None,
                None,
                json!({ "plan": plan, "seats": (u % 5) + 1, "synthetic": true }),
            ),
            5 | 6 => (
                "button_click",
                None,
                None,
                json!({ "plan": plan, "cta": "get_started", "synthetic": true }),
            ),
            7 => (
                "signup_completed",
                None,
                None,
                json!({ "plan": plan, "seats": (u % 5) + 1, "synthetic": true }),
            ),
            8 => (
                "sdk_connected",
                None,
                None,
                json!({ "plan": plan, "sdk": "@trackdock/web", "synthetic": true }),
            ),
            9 => (
                "feature_used",
                None,
                None,
                json!({ "plan": plan, "feature": "chart_studio", "synthetic": true }),
            ),
            10 => {
                // Divide by 12 before indexing so `i % 12 == 10` rotates across all 4 models instead of sticking on index 2.
                let (model, provider, in_t, out_t, cost, lat) = llm_models[(i / 12) % llm_models.len()];
                let jitter = ((i % 7) as f64 - 3.0) * 45.0;
                (
                    "$ai_generation",
                    None,
                    None,
                    json!({
                        "model": model,
                        "provider": provider,
                        "input_tokens": in_t + ((i % 5) as u64 * 40),
                        "output_tokens": out_t + ((i % 4) as u64 * 25),
                        "cost_usd": cost,
                        "latency_ms": (lat + jitter).max(120.0),
                        "status": if i % 37 == 0 { "error" } else { "ok" },
                        "plan": plan,
                        "synthetic": true
                    }),
                )
            }
            _ => {
                let amount = match plan {
                    "enterprise" => 199.0,
                    "team" => 79.0,
                    "pro" => 29.0,
                    _ => 9.0,
                };
                (
                    "$revenue",
                    Some(amount),
                    Some("USD".to_string()),
                    json!({ "plan": plan, "seats": (u % 5) + 1, "synthetic": true }),
                )
            }
        };

        events.push(EnrichedEvent {
            event_id: Uuid::now_v7(),
            project_id,
            name: name.to_string(),
            source: EventSource::Web,
            profile_id: profile_id.clone(),
            device_id: device_id.clone(),
            session_id: session_id.clone(),
            created_at_ms,
            path: path.to_string(),
            origin: "https://app.example.test".to_string(),
            referrer: referrer.to_string(),
            channel: channel.to_string(),
            ai_engine: ai_engine.to_string(),
            utm_source: utm_source.to_string(),
            utm_medium: if channel == "ai_search" {
                "ai".into()
            } else {
                String::new()
            },
            utm_campaign: if i % 4 == 0 {
                "launch_q4".into()
            } else {
                String::new()
            },
            country: country.to_string(),
            region: region.to_string(),
            city: city.to_string(),
            asn: format!("AS{}", 64500 + geo_idx % 3),
            network_provider: format!("Synthetic Network {}", 1 + geo_idx % 3),
            device: device.to_string(),
            browser: browser.to_string(),
            os: os.to_string(),
            revenue,
            currency,
            properties,
        });

        if i % 3 == 0 {
            let duration_ms = (((i % 7) + 1) * 42_000) as u64;
            sessions.push(SessionDelta {
                project_id,
                session_id,
                profile_id,
                device_id,
                started_at_ms: created_at_ms,
                ended_at_ms: created_at_ms + duration_ms as i64,
                duration_ms,
                event_count: 3,
                pageview_count: 2,
                entry_path: path.to_string(),
                exit_path: "/pricing".to_string(),
                referrer: referrer.to_string(),
                channel: channel.to_string(),
                ai_engine: ai_engine.to_string(),
                utm_source: utm_source.to_string(),
                utm_medium: String::new(),
                utm_campaign: String::new(),
                country: country.to_string(),
                device: device.to_string(),
                browser: browser.to_string(),
                os: os.to_string(),
                updated_at_ms: now_ms,
            });
        }
    }

    // Seed synthetic GEO AI crawler telemetry
    let bots: &[(&str, &str)] = &[
        ("OAI-SearchBot", "search_index"),
        ("ChatGPT-User", "live_fetch"),
        ("PerplexityBot", "search_index"),
        ("ClaudeBot", "training"),
        ("Claude-User", "live_fetch"),
        ("GPTBot", "training"),
    ];
    let crawler_paths = ["/", "/docs", "/llms.txt", "/pricing", "/robots.txt"];
    let mut crawler_hits = Vec::with_capacity(48);
    for i in 0..48 {
        let (bot_name, bot_category) = bots[i % bots.len()];
        let status_code = if i % 19 == 0 { 403 } else { 200 };
        crawler_hits.push(AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: bot_name.to_string(),
            bot_category: bot_category.to_string(),
            verification: Default::default(),
            network: String::new(),
            method: "GET".to_string(),
            path: crawler_paths[i % crawler_paths.len()].to_string(),
            status_code,
            latency_ms: 18 + (i as u32 % 45),
            response_bytes: 12_400 + (i as u32 * 310),
            user_agent: format!("Mozilla/5.0 (compatible; {bot_name}/1.0)"),
            created_at_ms: now_ms - (i as i64 * 1_500_000),
        });
    }

    store.apply_profile_mutations(&mutations).await?;
    store.insert_events(&events, true).await?;
    store.upsert_sessions(&sessions).await?;
    store.insert_crawler_hits(&crawler_hits).await?;

    // Seed a few synthetic Session Replay segments for playback testing
    for r in 0..5 {
        let start = now_ms - ((r as i64 + 1) * 1_800_000);
        let seg = ReplaySegment {
            segment_id: Uuid::now_v7(),
            project_id,
            session_id: format!("sess_synth_{:04}", r + 1),
            profile_id: format!("synth_user_{:03}", r + 1),
            seq: 0,
            started_at_ms: start,
            ended_at_ms: start + 95_000,
            event_count: 18 + (r as u32 * 5),
            payload: json!([
                { "type": "meta", "href": "https://app.example.test/pricing", "width": 1440, "height": 900, "timestamp": start },
                { "type": "click", "target": "button[data-track='start_trial']", "timestamp": start + 24_000 },
                { "type": "navigate", "path": "/signup", "timestamp": start + 48_000 },
                { "type": "submit", "target": "form#signup", "timestamp": start + 95_000 }
            ]),
            created_at_ms: now_ms,
        };
        store.insert_replay_segment(&seg).await?;
    }

    Ok(SeedReport {
        events: events.len(),
        sessions: sessions.len(),
        profiles: user_pool,
        crawler_hits: crawler_hits.len(),
    })
}

/// Seeds starter default dashboards & alert rules once when a project is freshly seeded.
pub async fn seed_default_metadata(
    meta: &Arc<dyn MetadataStore>,
    project_id: Uuid,
) -> TrackdockResult<()> {
    if meta.list_dashboards(project_id).await?.is_empty() {
        let growth = meta
            .create_dashboard(
                project_id,
                "Growth Executive",
                "Core activation, traffic velocity, revenue by plan, and conversion funnel",
            )
            .await?;
        meta.create_chart(
            growth.id,
            project_id,
            "Signups & Pageviews Trend",
            "linear",
            &json!({
                "chartType": "line",
                "range": "7d",
                "bucket": "day",
                "breakdown": "none",
                "series": [
                    { "id": "s1", "event": "screen_view", "agg": "unique_users" },
                    { "id": "s2", "event": "signup_completed", "agg": "unique_users" }
                ],
                "filters": [],
                "funnelSteps": ["screen_view", "signup_completed", "sdk_connected", "$revenue"],
                "funnelWindow": "7d",
                "funnelOrder": "loose",
                "retentionPeriod": "day",
                "cumulative": false,
                "comparePrevious": true,
                "span": 2
            }),
        )
        .await?;
        meta.create_chart(
            growth.id,
            project_id,
            "Activation Funnel",
            "funnel",
            &json!({
                "chartType": "funnel",
                "range": "7d",
                "bucket": "day",
                "breakdown": "none",
                "series": [{ "id": "s1", "event": "screen_view", "agg": "unique_users" }],
                "filters": [],
                "funnelSteps": ["screen_view", "signup_completed", "$revenue"],
                "funnelWindow": "7d",
                "funnelOrder": "loose",
                "retentionPeriod": "day",
                "cumulative": false,
                "comparePrevious": false,
                "span": 1
            }),
        )
        .await?;
        meta.create_chart(
            growth.id,
            project_id,
            "Revenue by Plan Tier",
            "bar",
            &json!({
                "chartType": "bar",
                "range": "7d",
                "bucket": "day",
                "breakdown": "props.plan",
                "series": [{ "id": "s1", "event": "$revenue", "agg": "sum", "numericField": "revenue" }],
                "filters": [],
                "funnelSteps": ["screen_view", "signup_completed"],
                "funnelWindow": "7d",
                "funnelOrder": "loose",
                "retentionPeriod": "day",
                "cumulative": false,
                "comparePrevious": false,
                "span": 1
            }),
        )
        .await?;
    }

    if meta.list_alerts(project_id).await?.is_empty() {
        meta.create_alert(
            project_id,
            "New Pro/Enterprise $revenue event",
            "event_realtime",
            &json!({ "event_name": "$revenue", "min_revenue": 29.0 }),
            &json!([{ "type": "webhook", "target": "Slack #revenue" }]),
            300,
        )
        .await?;
        meta.create_alert(
            project_id,
            "New Signup Completed",
            "event_realtime",
            &json!({ "event_name": "signup_completed" }),
            &json!([{ "type": "webhook", "target": "Discord #growth" }]),
            60,
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use trackdock_core::{DateRange, MetricsQuery};
    use trackdock_store_sqlite::SqliteStore;

    #[tokio::test]
    async fn seeds_expected_synthetic_counts() {
        let store: Arc<dyn EventStore> = Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let project_id = Uuid::now_v7();
        assert!(!store.has_events().await.unwrap());
        let report = seed_synthetic_data(&store, project_id, 60).await.unwrap();
        assert!(store.has_events().await.unwrap());
        assert_eq!(report.events, 60);
        assert_eq!(report.crawler_hits, 48);

        let now = Utc::now().timestamp_millis();
        let metrics = store
            .query_metrics(&MetricsQuery {
                project_id,
                range: DateRange {
                    start_ms: now - 8 * 86_400_000,
                    end_ms: now + 60_000,
                    timezone: "UTC".into(),
                },
                filters: vec![],
                compare_previous: false,
            })
            .await
            .unwrap();

        assert_eq!(metrics.total_events, 60);
        assert!(metrics.unique_visitors >= 10);
        assert!(metrics.total_revenue > 0.0);
    }
}
