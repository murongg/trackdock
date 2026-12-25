use serde_json::json;
use trackdock_core::{
    AiCrawlerHit, BreakdownQuery, DateRange, EnrichedEvent, EventListQuery, EventSource,
    EventStore, FieldRef, FilterOp, FilterRule, FunnelOrder, FunnelQuery, FunnelStep,
    GeoPageStatus, GeoPagesQuery, GeoPathDetailQuery, GeoTrendsQuery, MetricAgg, MetricsQuery,
    ProfileListQuery, ProfileMutation, ProfileTimelineQuery, ReplaySegment, RetentionQuery,
    SearchEnginesQuery, SeriesSpec, SessionBreakdownQuery, SessionDelta, SessionDimension,
    StandardColumn, TimeBucket, TrendQuery,
};
use uuid::Uuid;

fn synthetic_event(
    project_id: Uuid,
    name: &str,
    profile_id: &str,
    session_id: &str,
    created_at_ms: i64,
    revenue: Option<f64>,
) -> EnrichedEvent {
    EnrichedEvent {
        event_id: Uuid::now_v7(),
        project_id,
        name: name.to_string(),
        source: EventSource::Web,
        profile_id: profile_id.to_string(),
        device_id: format!("dev_{profile_id}"),
        session_id: session_id.to_string(),
        created_at_ms,
        path: "/pricing".to_string(),
        origin: "https://example.test".to_string(),
        referrer: "https://chatgpt.com/".to_string(),
        channel: "ai_search".to_string(),
        ai_engine: "chatgpt".to_string(),
        utm_source: "chatgpt.com".to_string(),
        utm_medium: String::new(),
        utm_campaign: String::new(),
        country: "US".to_string(),
        region: String::new(),
        city: String::new(),
        asn: String::new(),
        network_provider: String::new(),
        device: "desktop".to_string(),
        browser: "Chrome".to_string(),
        os: "macOS".to_string(),
        revenue,
        currency: revenue.map(|_| "USD".to_string()),
        properties: json!({ "plan": "pro", "seats": 3 }),
    }
}

/// Shared cross-engine conformance suite.
/// Every `EventStore` implementation (SQLite, PostgreSQL, ClickHouse) must pass this suite
/// using synthetic fixtures to guarantee identical analytics semantics across tiers.
pub async fn run_event_store_conformance<S: EventStore>(store: &S) {
    let a = Uuid::now_v7();
    let b = Uuid::now_v7();
    assert!(!store.has_project_events(a).await.unwrap());
    assert!(!store.has_project_events(b).await.unwrap());
    for project in [a, b] {
        store
            .insert_events(
                &[synthetic_event(project, "old", "synth", "s", 1, None)],
                true,
            )
            .await
            .unwrap();
    }
    assert!(store.has_project_events(a).await.unwrap());
    assert!(store.has_project_events(b).await.unwrap());
    assert!(!store.has_project_events(Uuid::now_v7()).await.unwrap());
    store.run_project_maintenance(a, 7).await.unwrap();
    assert!(!store.has_project_events(a).await.unwrap());
    assert!(store.has_project_events(b).await.unwrap());
    assert_eq!(store.delete_profile_data(a, "synth").await.unwrap(), 0);
    assert_eq!(store.delete_profile_data(b, "synth").await.unwrap(), 1);
    assert!(!store.has_project_events(b).await.unwrap());
    test_insert_idempotency_and_metrics(store).await;
    test_multiple_currencies(store).await;
    test_shared_device_erasure(store).await;
    test_keyset_pagination_order(store).await;
    test_profile_mutations_and_timeline(store).await;
    test_filters_with_json_properties(store).await;
    test_visitor_networks(store).await;
    test_funnel_loose_strict_and_window(store).await;
    test_retention_cohorts(store).await;
    test_project_timezone(store).await;
    test_crawler_summary_and_gdpr_delete(store).await;
    test_geo_pages_trends_and_path_detail(store).await;
    test_live_sessions_profiles_replay_and_ai_observability(store).await;
}

async fn test_insert_idempotency_and_metrics<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let base_ts = 1_766_000_000_000_i64;

    let e1 = synthetic_event(project_id, "screen_view", "u_1", "s_1", base_ts, None);
    let e2 = synthetic_event(project_id, "signup", "u_1", "s_1", base_ts + 1_000, None);
    let e3 = synthetic_event(
        project_id,
        "$revenue",
        "u_2",
        "s_2",
        base_ts + 2_000,
        Some(49.5),
    );

    // Insert twice with idempotent=true; duplicate event_ids must not inflate metrics.
    store
        .insert_events(&[e1.clone(), e2.clone(), e3.clone()], true)
        .await
        .expect("initial batch insert");
    store
        .insert_events(&[e1, e2, e3], true)
        .await
        .expect("duplicate idempotent insert");

    let metrics = store
        .query_metrics(&MetricsQuery {
            project_id,
            range: DateRange {
                start_ms: base_ts - 1_000,
                end_ms: base_ts + 10_000,
                timezone: "UTC".into(),
            },
            filters: vec![],
            compare_previous: false,
        })
        .await
        .expect("query metrics");

    assert_eq!(metrics.total_events, 3);
    assert_eq!(metrics.unique_visitors, 2);
    assert_eq!(metrics.total_sessions, 2);
    assert_eq!(metrics.pageviews, 1);
    assert!((metrics.total_revenue - 49.5).abs() < 1e-6);

    let ai_breakdown = store
        .query_breakdown(&BreakdownQuery {
            project_id,
            range: DateRange {
                start_ms: base_ts - 1_000,
                end_ms: base_ts + 10_000,
                timezone: "UTC".into(),
            },
            event_name: None,
            dimension: FieldRef::Column(StandardColumn::AiEngine),
            agg: MetricAgg::Count,
            agg_field: None,
            filters: vec![],
            limit: 10,
        })
        .await
        .expect("query breakdown");
    assert_eq!(ai_breakdown.rows.len(), 1);
    assert_eq!(ai_breakdown.rows[0].key, "chatgpt");
    assert!((ai_breakdown.rows[0].value - 3.0).abs() < 1e-6);

    let trends = store
        .query_trends(&TrendQuery {
            project_id,
            range: DateRange {
                start_ms: base_ts - 3_600_000,
                end_ms: base_ts + 3_600_000,
                timezone: "UTC".into(),
            },
            bucket: TimeBucket::Hour,
            series: vec![SeriesSpec {
                id: "events".into(),
                event_name: None,
                agg: MetricAgg::Count,
                agg_field: None,
                filters: vec![],
            }],
            breakdown: None,
            breakdown_limit: 10,
        })
        .await
        .expect("query trends");
    assert_eq!(trends.series.len(), 1);
    let total_trend: f64 = trends.series[0].points.iter().map(|p| p.value).sum();
    assert!((total_trend - 3.0).abs() < 1e-6);
}

async fn test_keyset_pagination_order<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let base_ts = 1_766_010_000_000_i64;
    let batch: Vec<_> = (0..5)
        .map(|i| synthetic_event(project_id, "click", "u_page", "s_page", base_ts + i * 1000, None))
        .collect();

    store.insert_events(&batch, true).await.expect("insert 5");

    let page1 = store
        .query_events(&EventListQuery {
            project_id,
            range: DateRange {
                start_ms: base_ts - 1000,
                end_ms: base_ts + 10_000,
                timezone: "UTC".into(),
            },
            event_name: Some("click".into()),
            profile_id: None,
            filters: vec![],
            cursor: None,
            limit: 2,
        })
        .await
        .expect("page 1");
    assert_eq!(page1.events.len(), 2);
    assert!(page1.events[0].created_at_ms >= page1.events[1].created_at_ms);
    let cursor = page1.next_cursor.expect("cursor for page 2");

    let page2 = store
        .query_events(&EventListQuery {
            project_id,
            range: DateRange {
                start_ms: base_ts - 1000,
                end_ms: base_ts + 10_000,
                timezone: "UTC".into(),
            },
            event_name: Some("click".into()),
            profile_id: None,
            filters: vec![],
            cursor: Some(cursor),
            limit: 10,
        })
        .await
        .expect("page 2");
    assert_eq!(page2.events.len(), 3);
    assert!(page2.next_cursor.is_none());
}

async fn test_profile_mutations_and_timeline<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let ts = 1_766_020_000_000_i64;

    let mutations = [
        ProfileMutation::Identify {
            project_id,
            profile_id: "usr_synth_1".into(),
            device_id: Some("dev_anon_1".into()),
            email: Some("user@example.test".into()),
            first_name: Some("Alex".into()),
            last_name: None,
            avatar: None,
            properties: json!({ "tier": "starter" }),
            seen_at_ms: ts,
        },
        ProfileMutation::Increment {
            operation_id: Uuid::now_v7(),
            project_id,
            profile_id: "usr_synth_1".into(),
            metric_key: "credits_used".into(),
            delta: 10.0,
            updated_at_ms: ts + 100,
        },
        ProfileMutation::Increment {
            operation_id: Uuid::now_v7(),
            project_id,
            profile_id: "usr_synth_1".into(),
            metric_key: "credits_used".into(),
            delta: 5.0,
            updated_at_ms: ts + 200,
        },
    ];
    // A replay after a partial dual-write must not apply counter deltas twice.
    for _ in 0..2 {
        store
            .apply_profile_mutations(&mutations)
            .await
            .expect("apply mutations");
    }

    let mut anon_ev = synthetic_event(
        project_id,
        "screen_view",
        "dev_anon_1",
        "s_a",
        ts - 500,
        None,
    );
    anon_ev.device_id = "dev_anon_1".into();
    let authed_ev = synthetic_event(project_id, "signup", "usr_synth_1", "s_a", ts, None);

    store
        .insert_events(&[anon_ev, authed_ev], true)
        .await
        .expect("insert timeline events");

    let timeline = store
        .query_profile_timeline(&ProfileTimelineQuery {
            project_id,
            profile_id: "usr_synth_1".into(),
            include_anonymous_history: true,
            cursor: None,
            limit: 10,
        })
        .await
        .expect("query timeline");

    assert_eq!(timeline.events.len(), 2);
    assert_eq!(timeline.counters.len(), 1);
    assert_eq!(timeline.counters[0].0, "credits_used");
    assert!((timeline.counters[0].1 - 15.0).abs() < 1e-6);
}

async fn test_visitor_networks<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let ts = 1_766_030_000_000_i64;
    let range = DateRange {
        start_ms: ts,
        end_ms: ts + 10_000,
        timezone: "UTC".into(),
    };
    let mut events = Vec::new();
    for (i, (user, asn)) in [
        ("synth_a", "AS64500"),
        ("synth_a", "AS64500"),
        ("synth_b", "AS64501"),
    ]
    .iter()
    .enumerate()
    {
        let mut event = synthetic_event(project_id, "visit", user, user, ts + i as i64, None);
        event.asn = asn.to_string();
        event.network_provider = "Synthetic Network".into();
        events.push(event);
    }
    let mut legacy = serde_json::to_value(&events[0]).unwrap();
    legacy.as_object_mut().unwrap().remove("asn");
    legacy.as_object_mut().unwrap().remove("network_provider");
    let old: EnrichedEvent = serde_json::from_value(legacy).unwrap();
    assert!(old.asn.is_empty() && old.network_provider.is_empty());
    let live = trackdock_core::LiveEventDto::from(&events[0]);
    assert_eq!(live.asn, "AS64500");
    assert_eq!(live.network_provider, "Synthetic Network");
    store.insert_events(&events, true).await.unwrap();

    let mut query = BreakdownQuery {
        project_id,
        range: range.clone(),
        event_name: None,
        dimension: FieldRef::Column(StandardColumn::NetworkProvider),
        agg: MetricAgg::UniqueUsers,
        agg_field: None,
        filters: vec![],
        limit: 10,
    };
    let rows = store.query_breakdown(&query).await.unwrap().rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].key, "Synthetic Network");
    assert_eq!(rows[0].value, 2.0);
    query.filters.push(FilterRule {
        field: query.dimension.clone(),
        op: FilterOp::Eq,
        value: Some(json!("Synthetic Network")),
    });
    query.dimension = FieldRef::Column(StandardColumn::Asn);
    let rows = store.query_breakdown(&query).await.unwrap().rows;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r.value == 1.0));
    let page = store
        .query_events(&EventListQuery {
            project_id,
            range,
            event_name: None,
            profile_id: None,
            cursor: None,
            limit: 10,
            filters: vec![FilterRule {
                field: query.dimension,
                op: FilterOp::Eq,
                value: Some(json!("AS64501")),
            }],
        })
        .await
        .unwrap();
    assert_eq!(page.events.len(), 1);
    assert_eq!(page.events[0].profile_id, "synth_b");
    assert_eq!(page.events[0].network_provider, "Synthetic Network");
    let timeline = store
        .query_profile_timeline(&ProfileTimelineQuery {
            project_id,
            profile_id: "synth_b".into(),
            include_anonymous_history: true,
            cursor: None,
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(timeline.events[0].asn, "AS64501");
}

async fn test_filters_with_json_properties<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let ts = 1_766_030_000_000_i64;

    let mut pro = synthetic_event(project_id, "signup", "u_pro", "s_1", ts, Some(79.0));
    pro.properties = json!({ "plan": "pro", "seats": 5 });
    let mut free = synthetic_event(project_id, "signup", "u_free", "s_2", ts + 500, None);
    free.properties = json!({ "plan": "free", "seats": 1 });
    free.ai_engine = "perplexity".into();

    store.insert_events(&[pro, free], true).await.unwrap();

    let metrics = store
        .query_metrics(&MetricsQuery {
            project_id,
            range: DateRange {
                start_ms: ts - 1000,
                end_ms: ts + 10_000,
                timezone: "UTC".into(),
            },
            filters: vec![
                FilterRule {
                    field: FieldRef::Prop("plan".into()),
                    op: FilterOp::Eq,
                    value: Some(json!("pro")),
                },
                FilterRule {
                    field: FieldRef::Prop("seats".into()),
                    op: FilterOp::Gte,
                    value: Some(json!(3)),
                },
            ],
            compare_previous: false,
        })
        .await
        .expect("filtered metrics");

    assert_eq!(metrics.total_events, 1);
    assert_eq!(metrics.unique_visitors, 1);
    assert!((metrics.total_revenue - 79.0).abs() < 1e-6);
}

async fn test_funnel_loose_strict_and_window<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let base = 1_766_040_000_000_i64;

    // u1 completes all 3 steps within 10s, with an unrelated event between step 1 and 2
    let u1_s1 = synthetic_event(project_id, "screen_view", "u1", "s1", base, None);
    let u1_mid = synthetic_event(project_id, "scroll", "u1", "s1", base + 2_000, None);
    let u1_s2 = synthetic_event(project_id, "signup", "u1", "s1", base + 5_000, None);
    let u1_s3 = synthetic_event(project_id, "$revenue", "u1", "s1", base + 8_000, Some(29.0));

    // u2 completes step 1 -> step 2 within window, but step 3 is outside the 60s window
    let u2_s1 = synthetic_event(project_id, "screen_view", "u2", "s2", base, None);
    let u2_s2 = synthetic_event(project_id, "signup", "u2", "s2", base + 10_000, None);
    let u2_s3 = synthetic_event(project_id, "$revenue", "u2", "s2", base + 120_000, Some(29.0));

    // u3 only completes step 1
    let u3_s1 = synthetic_event(project_id, "screen_view", "u3", "s3", base, None);

    store
        .insert_events(&[u1_s1, u1_mid, u1_s2, u1_s3, u2_s1, u2_s2, u2_s3, u3_s1], true)
        .await
        .unwrap();

    let steps = vec![
        FunnelStep {
            label: "Pricing".into(),
            event_name: "screen_view".into(),
            filters: vec![FilterRule {
                field: FieldRef::Column(StandardColumn::Path),
                op: FilterOp::Eq,
                value: Some(json!("/pricing")),
            }],
        },
        FunnelStep {
            label: "Signup".into(),
            event_name: "signup".into(),
            filters: vec![],
        },
        FunnelStep {
            label: "Paid".into(),
            event_name: "$revenue".into(),
            filters: vec![],
        },
    ];

    let loose = store
        .query_funnel(&FunnelQuery {
            project_id,
            range: DateRange {
                start_ms: base - 1000,
                end_ms: base + 200_000,
                timezone: "UTC".into(),
            },
            steps: steps.clone(),
            window_seconds: 60,
            order: FunnelOrder::Loose,
            breakdown: None,
        })
        .await
        .expect("loose funnel");

    assert_eq!(loose.steps.len(), 3);
    assert_eq!(loose.steps[0].users, 3);
    assert_eq!(loose.steps[1].users, 2);
    assert_eq!(loose.steps[2].users, 1);

    let strict = store
        .query_funnel(&FunnelQuery {
            project_id,
            range: DateRange {
                start_ms: base - 1000,
                end_ms: base + 200_000,
                timezone: "UTC".into(),
            },
            steps,
            window_seconds: 60,
            order: FunnelOrder::Strict,
            breakdown: None,
        })
        .await
        .expect("strict funnel");

    // In strict mode, u1's intervening `scroll` breaks step1->step2, while u2 has direct step1->step2.
    assert_eq!(strict.steps[0].users, 3);
    assert_eq!(strict.steps[1].users, 1);
    assert_eq!(strict.steps[2].users, 0);
}

async fn test_retention_cohorts<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let day_ms = 86_400_000_i64;
    // Align to UTC day boundary
    let day0 = (1_766_100_000_000_i64 / day_ms) * day_ms + 3_600_000;

    // Two users sign up on day0; u1 returns on day1 and day2, u2 returns only on day1
    let events = vec![
        synthetic_event(project_id, "signup", "r_u1", "s1", day0, None),
        synthetic_event(project_id, "signup", "r_u2", "s2", day0 + 1000, None),
        synthetic_event(project_id, "feature_used", "r_u1", "s3", day0 + day_ms, None),
        synthetic_event(project_id, "feature_used", "r_u2", "s4", day0 + day_ms + 1000, None),
        synthetic_event(project_id, "feature_used", "r_u1", "s5", day0 + 2 * day_ms, None),
    ];
    store.insert_events(&events, true).await.unwrap();

    let ret = store
        .query_retention(&RetentionQuery {
            project_id,
            range: DateRange {
                start_ms: day0 - 3_600_000,
                end_ms: day0 + 4 * day_ms,
                timezone: "UTC".into(),
            },
            start_event: FunnelStep {
                label: "Signup".into(),
                event_name: "signup".into(),
                filters: vec![],
            },
            return_event: Some(FunnelStep {
                label: "Active".into(),
                event_name: "feature_used".into(),
                filters: vec![],
            }),
            period: TimeBucket::Day,
            periods: 3,
        })
        .await
        .expect("retention query");

    assert_eq!(ret.cohorts.len(), 1);
    assert_eq!(ret.cohorts[0].cohort_size, 2);
    assert_eq!(ret.cohorts[0].retained, vec![2, 2, 1]);

    // Live-range maturity check: adding new signups today must not emit immature D1/D2 zero slots
    // that would dilute the D2 retention rate of cohorts from 2 days ago.
    let live_pid = Uuid::now_v7();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let today_start = (now_ms / day_ms) * day_ms;
    let two_days_ago = today_start - 2 * day_ms + 60_000;
    let live_events = vec![
        synthetic_event(live_pid, "signup", "old_1", "ls1", two_days_ago, None),
        synthetic_event(live_pid, "signup", "old_2", "ls2", two_days_ago + 1000, None),
        synthetic_event(live_pid, "signup", "old_3", "ls3", two_days_ago + 2000, None),
        synthetic_event(live_pid, "signup", "old_4", "ls4", two_days_ago + 3000, None),
        synthetic_event(live_pid, "signup", "old_5", "ls5", two_days_ago + 4000, None),
        // 2 of 5 (40%) return on day 2 (today)
        synthetic_event(live_pid, "signup", "old_1", "ls6", today_start + 10_000, None),
        synthetic_event(live_pid, "signup", "old_2", "ls7", today_start + 11_000, None),
        // 5 brand-new users sign up today — they haven't reached D1 or D2 yet
        synthetic_event(live_pid, "signup", "new_1", "ls8", today_start + 20_000, None),
        synthetic_event(live_pid, "signup", "new_2", "ls9", today_start + 21_000, None),
        synthetic_event(live_pid, "signup", "new_3", "ls10", today_start + 22_000, None),
        synthetic_event(live_pid, "signup", "new_4", "ls11", today_start + 23_000, None),
        synthetic_event(live_pid, "signup", "new_5", "ls12", today_start + 24_000, None),
    ];
    store.insert_events(&live_events, true).await.unwrap();

    let live_ret = store
        .query_retention(&RetentionQuery {
            project_id: live_pid,
            range: DateRange {
                start_ms: today_start - 3 * day_ms,
                end_ms: now_ms + 60_000,
                timezone: "UTC".into(),
            },
            start_event: FunnelStep {
                label: "Signup".into(),
                event_name: "signup".into(),
                filters: vec![],
            },
            return_event: Some(FunnelStep {
                label: "Signup".into(),
                event_name: "signup".into(),
                filters: vec![],
            }),
            period: TimeBucket::Day,
            periods: 7,
        })
        .await
        .expect("live retention query");

    assert_eq!(live_ret.cohorts.len(), 2);
    // Cohort from 2 days ago has D0, D1, D2 mature (len 3) with 2/5 (40%) retained on D2.
    assert_eq!(live_ret.cohorts[0].cohort_size, 5);
    assert_eq!(live_ret.cohorts[0].retained, vec![5, 0, 2]);
    // Today's cohort only has D0 mature (len 1), so it cannot dilute D1 or D2.
    assert_eq!(live_ret.cohorts[1].cohort_size, 5);
    assert_eq!(live_ret.cohorts[1].retained, vec![5]);

    // Verify per-page analytics query aggregates views, sessions, prev_sessions, title, bounce & duration.
    let pages_pid = Uuid::now_v7();
    let p_start = 1_766_300_000_000_i64;
    let p_end = p_start + day_ms;
    let mut e1 = synthetic_event(pages_pid, "screen_view", "pu1", "ps1", p_start + 10_000, None);
    e1.path = "/pricing".into();
    e1.properties = json!({ "title": "Pricing - Trackdock" });
    let mut e2 = synthetic_event(pages_pid, "screen_view", "pu2", "ps2", p_start + 20_000, None);
    e2.path = "/pricing".into();
    e2.properties = json!({ "title": "Pricing - Trackdock" });
    // Server-side screen_view has empty session_id and must not inflate page session counts.
    let mut e_server = synthetic_event(pages_pid, "screen_view", "pu_srv", "", p_start + 25_000, None);
    e_server.path = "/pricing".into();
    let mut e_prev = synthetic_event(pages_pid, "screen_view", "pu0", "ps0", p_start - 10_000, None);
    e_prev.path = "/pricing".into();
    store.insert_events(&[e1, e2, e_server, e_prev], true).await.unwrap();
    store
        .upsert_sessions(&[
            SessionDelta {
                project_id: pages_pid,
                session_id: "ps1".into(),
                profile_id: "pu1".into(),
                device_id: "dev_pu1".into(),
                started_at_ms: p_start + 10_000,
                ended_at_ms: p_start + 40_000,
                duration_ms: 30_000,
                event_count: 3,
                pageview_count: 2,
                entry_path: "/pricing".into(),
                exit_path: "/checkout".into(),
                referrer: String::new(),
                channel: "direct".into(),
                ai_engine: String::new(),
                utm_source: String::new(),
                utm_medium: String::new(),
                utm_campaign: String::new(),
                country: "US".into(),
                device: "desktop".into(),
                browser: "Chrome".into(),
                os: "macOS".into(),
                updated_at_ms: p_start + 40_000,
            },
            SessionDelta {
                project_id: pages_pid,
                session_id: "ps2".into(),
                profile_id: "pu2".into(),
                device_id: "dev_pu2".into(),
                started_at_ms: p_start + 20_000,
                ended_at_ms: p_start + 20_450,
                // Sub-second duration (< 1000ms) from same-page render-burst events must be
                // excluded from engaged avg duration (matching OpenPanel integer-second duration).
                duration_ms: 450,
                // Single pageview + passive custom event still counts as bounced (OpenPanel parity).
                event_count: 2,
                pageview_count: 1,
                entry_path: "/pricing".into(),
                exit_path: "/pricing".into(),
                referrer: String::new(),
                channel: "direct".into(),
                ai_engine: String::new(),
                utm_source: String::new(),
                utm_medium: String::new(),
                utm_campaign: String::new(),
                country: "US".into(),
                device: "desktop".into(),
                browser: "Chrome".into(),
                os: "macOS".into(),
                updated_at_ms: p_start + 20_000,
            },
        ])
        .await
        .unwrap();

    let pages_res = store
        .query_pages(&trackdock_core::PagesQuery {
            project_id: pages_pid,
            range: DateRange {
                start_ms: p_start,
                end_ms: p_end,
                timezone: "UTC".into(),
            },
            limit: 50,
        })
        .await
        .expect("query_pages");
    assert_eq!(pages_res.pages.len(), 1);
    let row = &pages_res.pages[0];
    assert_eq!(row.path, "/pricing");
    assert_eq!(row.title.as_deref(), Some("Pricing - Trackdock"));
    assert_eq!(row.views, 3);
    assert_eq!(row.sessions, 2);
    assert_eq!(row.prev_sessions, 1);
    assert_eq!(row.entries, 2);
    assert_eq!(row.exits, 1);
    assert!((row.bounce_rate - 50.0).abs() < 0.1);
    // Engaged avg duration excludes 0ms bounced sessions (OpenPanel parity).
    assert!((row.avg_duration_ms - 30_000.0).abs() < 1.0);

    // Suspected datacenter bots (`properties.__bot = "1"`) are excluded from live stats and
    // cleanly toggleable via `IsNotSet` / `IsSet` filters on `FieldRef::Prop("__bot")`.
    let bot_pid = Uuid::now_v7();
    let bot_now = 1_766_095_000_000_i64;
    let human_ev = synthetic_event(bot_pid, "screen_view", "u_human", "s_human", bot_now - 30_000, None);
    let mut bot_ev = synthetic_event(bot_pid, "screen_view", "u_bot", "s_bot", bot_now - 20_000, None);
    bot_ev.properties = json!({
        "__bot": "1",
        "__bot_reasons": "datacenter_ip:AS45102,header:missing_sec_fetch"
    });
    store.insert_events(&[human_ev, bot_ev], true).await.unwrap();

    let live = store.query_live_stats(bot_pid, bot_now).await.unwrap();
    assert_eq!(live.online_visitors, 1);
    assert_eq!(live.active_sessions, 1);
    assert_eq!(live.per_minute.iter().sum::<u64>(), 1);

    let bot_range = DateRange {
        start_ms: bot_now - 60_000,
        end_ms: bot_now + 60_000,
        timezone: "UTC".into(),
    };
    let clean_metrics = store
        .query_metrics(&MetricsQuery {
            project_id: bot_pid,
            range: bot_range.clone(),
            filters: vec![FilterRule {
                field: FieldRef::Prop("__bot".into()),
                op: FilterOp::IsNotSet,
                value: None,
            }],
            compare_previous: false,
        })
        .await
        .unwrap();
    assert_eq!(clean_metrics.unique_visitors, 1);
    assert_eq!(clean_metrics.pageviews, 1);

    let only_bots = store
        .query_metrics(&MetricsQuery {
            project_id: bot_pid,
            range: bot_range,
            filters: vec![FilterRule {
                field: FieldRef::Prop("__bot".into()),
                op: FilterOp::IsSet,
                value: None,
            }],
            compare_previous: false,
        })
        .await
        .unwrap();
    assert_eq!(only_bots.unique_visitors, 1);
    assert_eq!(only_bots.pageviews, 1);
}

async fn test_crawler_summary_and_gdpr_delete<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let ts = 1_766_050_000_000_i64;

    store
        .insert_crawler_hits(&[
            AiCrawlerHit {
                hit_id: Uuid::now_v7(),
                project_id,
                bot_name: "OAI-SearchBot".into(),
                bot_category: "search_index".into(),
                verification: trackdock_core::CrawlerVerification::Verified,
                network: "AS64500 Synthetic".into(),
                method: "GET".into(),
                path: "/llms.txt".into(),
                status_code: 200,
                latency_ms: 20,
                response_bytes: 2048,
                user_agent: "OAI-SearchBot/1.0".into(),
                created_at_ms: ts,
            },
            AiCrawlerHit {
                hit_id: Uuid::now_v7(),
                project_id,
                bot_name: "OAI-SearchBot".into(),
                bot_category: "search_index".into(),
                verification: trackdock_core::CrawlerVerification::Unverified,
                network: "".into(),
                method: "GET".into(),
                path: "/pricing".into(),
                status_code: 403,
                latency_ms: 12,
                response_bytes: 256,
                user_agent: "OAI-SearchBot/1.0".into(),
                created_at_ms: ts + 1000,
            },
        ])
        .await
        .unwrap();

    let summary = store
        .query_crawler_summary(
            project_id,
            &DateRange {
                start_ms: ts - 1000,
                end_ms: ts + 10_000,
                timezone: "UTC".into(),
            },
        )
        .await
        .expect("crawler summary");
    assert_eq!(summary.total_hits, 2);
    assert_eq!(summary.error_hits, 1);
    assert_eq!(summary.by_bot[0].bot_name, "OAI-SearchBot");

    assert_eq!(summary.by_bot.len(), 1);
    assert_eq!(summary.by_bot[0].hits, 2);
    assert_eq!(summary.by_source.len(), 2);
    let verified = summary
        .by_source
        .iter()
        .find(|r| r.network == "AS64500 Synthetic")
        .unwrap();
    assert_eq!(
        verified.verification,
        trackdock_core::CrawlerVerification::Verified
    );
    assert_eq!((verified.hits, verified.error_hits), (1, 0));
    let range = DateRange {
        start_ms: ts,
        end_ms: ts + 2000,
        timezone: "UTC".into(),
    };
    let (hits, _) = store
        .query_crawler_hits(project_id, &range, None, 10)
        .await
        .unwrap();
    assert_eq!(hits[1].network, verified.network);
    assert_eq!(hits[1].verification, verified.verification);
    let mut legacy = serde_json::to_value(&hits[1]).unwrap();
    legacy.as_object_mut().unwrap().remove("network");
    legacy.as_object_mut().unwrap().remove("verification");
    let old: AiCrawlerHit = serde_json::from_value(legacy).unwrap();
    assert_eq!(
        old.verification,
        trackdock_core::CrawlerVerification::Unverified
    );
    assert!(old.network.is_empty());

    // GDPR delete must remove events, profile, and counters for target profile_id
    let ev = synthetic_event(project_id, "signup", "gdpr_user", "s_g", ts, None);
    let mut other = synthetic_event(project_id, "signup", "other_user", "s_o", ts, None);
    other.device_id = ev.device_id.clone();
    store
        .apply_profile_mutations(&[ProfileMutation::Alias {
            project_id,
            device_id: ev.device_id.clone(),
            profile_id: ev.profile_id.clone(),
            updated_at_ms: ts,
        }])
        .await
        .unwrap();
    store.insert_events(&[ev, other], true).await.unwrap();
    let deleted = store
        .delete_profile_data(project_id, "gdpr_user")
        .await
        .expect("gdpr delete");
    assert_eq!(deleted, 1);

    let timeline = store
        .query_profile_timeline(&ProfileTimelineQuery {
            project_id,
            profile_id: "gdpr_user".into(),
            include_anonymous_history: true,
            cursor: None,
            limit: 10,
        })
        .await
        .unwrap();
    assert!(timeline.events.is_empty());
}

async fn test_live_sessions_profiles_replay_and_ai_observability<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let now_ms = 1_766_500_000_000_i64;

    // 1. Previous-period comparison + live stats
    let prev_ev = synthetic_event(project_id, "screen_view", "cmp_u1", "cmp_s1", now_ms - 120_000, None);
    let cur_ev1 = synthetic_event(project_id, "screen_view", "cmp_u1", "cmp_s2", now_ms - 30_000, None);
    let cur_ev2 = synthetic_event(project_id, "$revenue", "cmp_u2", "cmp_s3", now_ms - 10_000, Some(99.0));
    let mut ai_ev = synthetic_event(project_id, "$ai_generation", "cmp_u2", "cmp_s3", now_ms - 5_000, None);
    ai_ev.properties = json!({
        "model": "gpt-4o-mini",
        "provider": "openai",
        "input_tokens": 420,
        "output_tokens": 180,
        "cost_usd": 0.0024,
        "latency_ms": 640.0,
        "status": "ok"
    });
    store
        .insert_events(&[prev_ev, cur_ev1, cur_ev2, ai_ev], true)
        .await
        .unwrap();

    let metrics = store
        .query_metrics(&MetricsQuery {
            project_id,
            range: DateRange {
                start_ms: now_ms - 60_000,
                end_ms: now_ms,
                timezone: "UTC".into(),
            },
            filters: vec![],
            compare_previous: true,
        })
        .await
        .expect("metrics with compare_previous");
    assert_eq!(metrics.total_events, 3);
    let prev = metrics.previous.expect("previous comparison present");
    assert_eq!(prev.total_events, 1);

    let live = store.query_live_stats(project_id, now_ms).await.expect("live stats");
    assert_eq!(live.online_visitors, 2);
    assert_eq!(live.ai_online_visitors, 2);
    assert_eq!(live.per_minute.len(), 30);
    assert!(live.per_minute.iter().sum::<u64>() >= 4);

    // 2. Session breakdown (entry_path / exit_path)
    store
        .upsert_sessions(&[SessionDelta {
            project_id,
            session_id: "cmp_s2".into(),
            profile_id: "cmp_u1".into(),
            device_id: "dev_cmp_u1".into(),
            started_at_ms: now_ms - 30_000,
            ended_at_ms: now_ms - 5_000,
            duration_ms: 25_000,
            event_count: 2,
            pageview_count: 1,
            entry_path: "/docs".into(),
            exit_path: "/checkout".into(),
            referrer: "https://chatgpt.com/".into(),
            channel: "ai_search".into(),
            ai_engine: "chatgpt".into(),
            utm_source: String::new(),
            utm_medium: String::new(),
            utm_campaign: String::new(),
            country: "US".into(),
            device: "desktop".into(),
            browser: "Chrome".into(),
            os: "macOS".into(),
            updated_at_ms: now_ms,
        }])
        .await
        .unwrap();

    let session_range = DateRange {
        start_ms: now_ms - 60_000,
        end_ms: now_ms,
        timezone: "UTC".into(),
    };
    let snapshots = store.session_page(project_id, &session_range, "").await.unwrap();
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0].duration_ms, 25_000);
    assert_eq!(snapshots[0].exit_path, "/checkout");
    assert!(store.session_page(project_id, &session_range, "cmp_s2").await.unwrap().is_empty());

    let entry_bd = store
        .query_session_breakdown(&SessionBreakdownQuery {
            project_id,
            range: DateRange {
                start_ms: now_ms - 60_000,
                end_ms: now_ms,
                timezone: "UTC".into(),
            },
            dimension: SessionDimension::EntryPath,
            filters: vec![],
            limit: 10,
        })
        .await
        .expect("session entry breakdown");
    assert_eq!(entry_bd.rows.len(), 1);
    assert_eq!(entry_bd.rows[0].key, "/docs");

    let filtered_entry_bd = store
        .query_session_breakdown(&SessionBreakdownQuery {
            project_id,
            range: DateRange {
                start_ms: now_ms - 60_000,
                end_ms: now_ms,
                timezone: "UTC".into(),
            },
            dimension: SessionDimension::EntryPath,
            filters: vec![FilterRule {
                field: FieldRef::Column(StandardColumn::Country),
                op: FilterOp::Eq,
                value: Some(json!("ZZ")),
            }],
            limit: 10,
        })
        .await
        .expect("filtered session entry breakdown");
    assert!(filtered_entry_bd.rows.is_empty());

    test_session_attribution(store, &snapshots[0], session_range.clone()).await;

    // 3. Profiles directory search
    store
        .apply_profile_mutations(&[ProfileMutation::Identify {
            project_id,
            profile_id: "cmp_u2".into(),
            device_id: Some("dev_cmp_u2".into()),
            email: Some("cmp2@example.test".into()),
            first_name: Some("Synthetic".into()),
            last_name: Some("Buyer".into()),
            avatar: None,
            properties: json!({ "plan": "pro" }),
            seen_at_ms: now_ms,
        }])
        .await
        .unwrap();

    let profiles = store
        .query_profiles(&ProfileListQuery {
            project_id,
            search: Some("cmp2@example.test".into()),
            limit: 20,
            offset: 0,
        })
        .await
        .expect("query profiles");
    assert_eq!(profiles.total, 1);
    assert_eq!(profiles.profiles[0].profile_id, "cmp_u2");
    assert!((profiles.profiles[0].total_revenue - 99.0).abs() < 0.01);

    // 4. Session Replay segments
    store
        .insert_replay_segment(&ReplaySegment {
            segment_id: Uuid::now_v7(),
            project_id,
            session_id: "cmp_s2".into(),
            profile_id: "cmp_u1".into(),
            seq: 0,
            started_at_ms: now_ms - 30_000,
            ended_at_ms: now_ms - 10_000,
            event_count: 14,
            payload: json!([{ "type": 2, "timestamp": now_ms - 30_000 }]),
            created_at_ms: now_ms,
        })
        .await
        .expect("insert replay segment");

    let replays = store
        .list_replay_sessions(
            project_id,
            &DateRange {
                start_ms: now_ms - 60_000,
                end_ms: now_ms,
                timezone: "UTC".into(),
            },
            10,
        )
        .await
        .expect("list replay sessions");
    assert_eq!(replays.len(), 1);
    assert_eq!(replays[0].session_id, "cmp_s2");
    let segs = store
        .query_replay_segments(project_id, "cmp_s2")
        .await
        .expect("query replay segments");
    assert_eq!(segs.len(), 1);

    // 5. AI Observability ($ai_generation)
    let ai = store
        .query_ai_observability(
            project_id,
            &DateRange {
                start_ms: now_ms - 60_000,
                end_ms: now_ms,
                timezone: "UTC".into(),
            },
        )
        .await
        .expect("ai observability");
    assert_eq!(ai.total_calls, 1);
    assert_eq!(ai.total_input_tokens, 420);
    assert_eq!(ai.total_output_tokens, 180);
    assert_eq!(ai.by_model[0].model, "gpt-4o-mini");
}

async fn test_multiple_currencies<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let ts = 1_766_000_000_000;
    let a = synthetic_event(project_id, "$revenue", "synth", "s1", ts, Some(20.0));
    let mut b = synthetic_event(project_id, "$revenue", "synth", "s2", ts + 100, Some(10.0));
    b.currency = Some("EUR".into());
    store.insert_events(&[a, b], true).await.unwrap();
    let m = store
        .query_metrics(&MetricsQuery {
            project_id,
            range: DateRange {
                start_ms: ts,
                end_ms: ts + 1000,
                timezone: "UTC".into(),
            },
            filters: vec![],
            compare_previous: false,
        })
        .await
        .unwrap();
    assert_eq!(m.total_revenue, 0.0);
    assert_eq!(m.revenue_by_currency["USD"], 20.0);
    assert_eq!(m.revenue_by_currency["EUR"], 10.0);
    store
        .apply_profile_mutations(&[ProfileMutation::Identify {
            project_id,
            profile_id: "synth".into(),
            device_id: None,
            email: None,
            first_name: None,
            last_name: None,
            avatar: None,
            properties: json!({}),
            seen_at_ms: ts,
        }])
        .await
        .unwrap();
    let page = store
        .query_profiles(&ProfileListQuery {
            project_id,
            search: None,
            limit: 10,
            offset: 0,
        })
        .await
        .unwrap();
    assert_eq!(page.profiles[0].revenue_by_currency, m.revenue_by_currency);
    let q = BreakdownQuery {
        project_id,
        range: DateRange {
            start_ms: ts,
            end_ms: ts + 1000,
            timezone: "UTC".into(),
        },
        event_name: Some("$revenue".into()),
        dimension: FieldRef::Column(StandardColumn::Country),
        agg: MetricAgg::Sum,
        agg_field: None,
        filters: vec![],
        limit: 10,
    };
    assert!(store.query_breakdown(&q).await.is_err());
    assert_eq!(
        store
            .query_breakdown(&BreakdownQuery {
                dimension: FieldRef::Column(StandardColumn::Currency),
                ..q
            })
            .await
            .unwrap()
            .rows
            .len(),
        2
    );
}

async fn test_shared_device_erasure<S: EventStore>(store: &S) {
    let pid = Uuid::now_v7();
    let start = 1_766_000_000_000;
    let events = ["synth_anon", "synth_one", "synth_two"]
        .into_iter()
        .map(|id| {
            let mut event = synthetic_event(pid, "screen_view", id, id, start, None);
            event.device_id = "synth_anon".into();
            event
        })
        .collect::<Vec<_>>();
    store.insert_events(&events, true).await.unwrap();
    store
        .apply_profile_mutations(&[ProfileMutation::Alias {
            project_id: pid,
            device_id: "synth_anon".into(),
            profile_id: "synth_two".into(),
            updated_at_ms: start,
        }])
        .await
        .unwrap();
    assert!(store
        .alias_page(pid, "", Some("synth_one"))
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .alias_page(pid, "", Some("synth_two"))
            .await
            .unwrap()
            .len(),
        1
    );
    let q = MetricsQuery {
        project_id: pid,
        range: DateRange {
            start_ms: start,
            end_ms: start + 1000,
            timezone: "UTC".into(),
        },
        filters: vec![],
        compare_previous: false,
    };
    assert_eq!(store.query_metrics(&q).await.unwrap().unique_visitors, 2);
    assert_eq!(
        store.delete_profile_data(pid, "synth_two").await.unwrap(),
        2
    );
    assert_eq!(store.query_metrics(&q).await.unwrap().total_events, 1);
    assert_eq!(
        store.delete_profile_data(pid, "synth_one").await.unwrap(),
        1
    );
}

async fn test_project_timezone<S: EventStore>(store: &S) {
    let hour = 3_600_000;
    for (zone, start, length) in [
        // Spring forward, fall back, and midnight inside a UTC hourly rollup.
        ("America/New_York", 1_741_496_400_000, 23),
        ("America/New_York", 1_762_056_000_000, 25),
        (
            "Asia/Kolkata",
            20_000 * 86_400_000 - 5 * hour - hour / 2,
            24,
        ),
    ] {
        let project_id = Uuid::now_v7();
        let next = start + length * hour;
        let range = DateRange {
            start_ms: start,
            end_ms: next + 86_400_000,
            timezone: zone.into(),
        };
        store
            .insert_events(
                &[
                    synthetic_event(project_id, "signup", "synth", "a", next - 1, None),
                    synthetic_event(project_id, "active", "synth", "b", next, None),
                ],
                true,
            )
            .await
            .unwrap();
        let trends = store
            .query_trends(&TrendQuery {
                project_id,
                range: range.clone(),
                bucket: TimeBucket::Day,
                series: vec![SeriesSpec {
                    id: "events".into(),
                    event_name: None,
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![],
                }],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await
            .unwrap();
        let points = &trends.series[0].points;
        assert_eq!(
            points
                .iter()
                .map(|p| (p.bucket_ms, p.value))
                .collect::<Vec<_>>(),
            vec![(start, 1.0), (next, 1.0)]
        );
        let result = store
            .query_retention(&RetentionQuery {
                project_id,
                range,
                start_event: FunnelStep {
                    label: "Signup".into(),
                    event_name: "signup".into(),
                    filters: vec![],
                },
                return_event: None,
                period: TimeBucket::Day,
                periods: 2,
            })
            .await
            .unwrap();
        assert_eq!(result.cohorts[0].cohort_ms, start);
        assert_eq!(result.cohorts[0].retained, vec![1, 1]);
    }
}

async fn test_geo_pages_trends_and_path_detail<S: EventStore>(store: &S) {
    let project_id = Uuid::now_v7();
    let day = 86_400_000_i64;
    // Align to a clean UTC midnight so day buckets are exact.
    let day0 = 20_500 * day;
    let day1 = day0 + day;
    let range = DateRange {
        start_ms: day0,
        end_ms: day1 + day,
        timezone: "UTC".into(),
    };

    // Crawler hits across 3 paths:
    // 1. /docs/quickstart: 3 ok hits (2 OAI-SearchBot search_index, 1 ChatGPT-User live_fetch) -> Performing
    // 2. /blog/vs: 3 ok hits (GPTBot training) & 0 AI sessions -> CrawledNoReferrals
    // 3. /pricing: 2 hits with 1x 403 error (50% error rate) -> Blocked
    let hits = vec![
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "OAI-SearchBot".into(),
            bot_category: "search_index".into(),
            verification: trackdock_core::CrawlerVerification::Verified,
            network: "AS64500 Synthetic".into(),
            method: "GET".into(),
            path: "/docs/quickstart".into(),
            status_code: 200,
            latency_ms: 40,
            response_bytes: 2048,
            user_agent: "OAI-SearchBot/1.0".into(),
            created_at_ms: day0 + 1_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "OAI-SearchBot".into(),
            bot_category: "search_index".into(),
            verification: trackdock_core::CrawlerVerification::Verified,
            network: "AS64500 Synthetic".into(),
            method: "GET".into(),
            path: "/docs/quickstart".into(),
            status_code: 200,
            latency_ms: 60,
            response_bytes: 2048,
            user_agent: "OAI-SearchBot/1.0".into(),
            created_at_ms: day0 + 2_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "ChatGPT-User".into(),
            bot_category: "live_fetch".into(),
            verification: trackdock_core::CrawlerVerification::Unverified,
            network: String::new(),
            method: "GET".into(),
            path: "/docs/quickstart".into(),
            status_code: 200,
            latency_ms: 50,
            response_bytes: 1024,
            user_agent: "ChatGPT-User/1.0".into(),
            created_at_ms: day1 + 1_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "GPTBot".into(),
            bot_category: "training".into(),
            verification: trackdock_core::CrawlerVerification::Unverified,
            network: String::new(),
            method: "GET".into(),
            path: "/blog/vs".into(),
            status_code: 200,
            latency_ms: 30,
            response_bytes: 4096,
            user_agent: "GPTBot/1.0".into(),
            created_at_ms: day0 + 3_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "GPTBot".into(),
            bot_category: "training".into(),
            verification: trackdock_core::CrawlerVerification::Unverified,
            network: String::new(),
            method: "GET".into(),
            path: "/blog/vs".into(),
            status_code: 200,
            latency_ms: 30,
            response_bytes: 4096,
            user_agent: "GPTBot/1.0".into(),
            created_at_ms: day0 + 4_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "GPTBot".into(),
            bot_category: "training".into(),
            verification: trackdock_core::CrawlerVerification::Unverified,
            network: String::new(),
            method: "GET".into(),
            path: "/blog/vs".into(),
            status_code: 200,
            latency_ms: 30,
            response_bytes: 4096,
            user_agent: "GPTBot/1.0".into(),
            created_at_ms: day1 + 2_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "PerplexityBot".into(),
            bot_category: "search_index".into(),
            verification: trackdock_core::CrawlerVerification::Suspected,
            network: "AS64501 Synthetic".into(),
            method: "GET".into(),
            path: "/pricing".into(),
            status_code: 403,
            latency_ms: 10,
            response_bytes: 128,
            user_agent: "PerplexityBot/1.0".into(),
            created_at_ms: day1 + 3_000,
        },
        AiCrawlerHit {
            hit_id: Uuid::now_v7(),
            project_id,
            bot_name: "PerplexityBot".into(),
            bot_category: "search_index".into(),
            verification: trackdock_core::CrawlerVerification::Verified,
            network: "AS64500 Synthetic".into(),
            method: "GET".into(),
            path: "/pricing".into(),
            status_code: 200,
            latency_ms: 20,
            response_bytes: 512,
            user_agent: "PerplexityBot/1.0".into(),
            created_at_ms: day1 + 4_000,
        },
    ];
    store.insert_crawler_hits(&hits).await.expect("insert geo hits");

    // AI-referred sessions:
    // - 2 sessions landing on /docs/quickstart (chatgpt non-bounce + perplexity bounce)
    // - 1 session landing on /guide/rust (chatgpt, 0 crawler hits -> UnderCrawled)
    // - 1 non-AI organic session on /docs/quickstart (must NOT be counted as AI referral)
    let make_session = |sid: &str,
                        uid: &str,
                        entry: &str,
                        engine: &str,
                        channel: &str,
                        ts: i64,
                        pvs: u32,
                        dur: u64| SessionDelta {
        project_id,
        session_id: sid.into(),
        profile_id: uid.into(),
        device_id: format!("dev_{uid}"),
        started_at_ms: ts,
        ended_at_ms: ts + dur as i64,
        duration_ms: dur,
        event_count: pvs + 1,
        pageview_count: pvs,
        entry_path: entry.into(),
        exit_path: "/checkout".into(),
        referrer: if channel == "organic_search" {
            "https://www.google.com/search?q=analytics".into()
        } else {
            String::new()
        },
        channel: channel.into(),
        ai_engine: engine.into(),
        utm_source: String::new(),
        utm_medium: String::new(),
        utm_campaign: String::new(),
        country: "US".into(),
        device: "desktop".into(),
        browser: "Chrome".into(),
        os: "macOS".into(),
        updated_at_ms: ts + dur as i64,
    };
    let mut utm_bing = make_session("s_utm_bing", "u_utm_bing", "/docs/quickstart", "", "organic_search", day0 + 7_000, 2, 45_000);
    utm_bing.referrer.clear();
    utm_bing.utm_source = "bing".into();
    let mut non_search_also = make_session("s_also", "u_also", "/docs/quickstart", "", "referral", day0 + 8_000, 2, 30_000);
    non_search_also.referrer = "https://also.com/article".into();
    store
        .upsert_sessions(&[
            make_session("s_ai_1", "u_ai_1", "/docs/quickstart", "chatgpt", "ai_search", day0 + 5_000, 3, 120_000),
            make_session("s_ai_2", "u_ai_2", "/docs/quickstart", "perplexity", "ai_search", day1 + 5_000, 1, 20_000),
            make_session("s_ai_3", "u_ai_3", "/guide/rust", "chatgpt", "ai_search", day1 + 6_000, 2, 80_000),
            make_session("s_org_1", "u_org_1", "/docs/quickstart", "", "organic_search", day0 + 6_000, 2, 60_000),
            utm_bing,
            non_search_also,
        ])
        .await
        .expect("upsert geo sessions");

    // Downstream events in AI session `s_ai_1` (landing on /docs/quickstart): signup + $revenue.
    let mut ev_view = synthetic_event(project_id, "screen_view", "u_ai_1", "s_ai_1", day0 + 5_000, None);
    ev_view.path = "/docs/quickstart".into();
    let mut ev_signup = synthetic_event(project_id, "signup", "u_ai_1", "s_ai_1", day0 + 10_000, None);
    ev_signup.path = "/signup".into();
    let mut ev_rev = synthetic_event(project_id, "$revenue", "u_ai_1", "s_ai_1", day0 + 20_000, Some(79.0));
    ev_rev.path = "/checkout".into();
    // Revenue in non-AI session must not be credited to AI revenue.
    let mut ev_org_rev = synthetic_event(project_id, "$revenue", "u_org_1", "s_org_1", day0 + 25_000, Some(199.0));
    ev_org_rev.ai_engine = String::new();
    ev_org_rev.channel = "organic_search".into();
    store
        .insert_events(&[ev_view, ev_signup, ev_rev, ev_org_rev], true)
        .await
        .expect("insert geo events");

    // 1. Page Matrix
    let matrix = store
        .query_geo_pages(&GeoPagesQuery {
            project_id,
            range: range.clone(),
            limit: 50,
        })
        .await
        .expect("query_geo_pages");

    assert_eq!(matrix.pages.len(), 4);
    let docs = matrix.pages.iter().find(|r| r.path == "/docs/quickstart").expect("docs row");
    assert_eq!(docs.crawler_hits, 3);
    assert_eq!(docs.search_index_hits, 2);
    assert_eq!(docs.live_fetch_hits, 1);
    assert_eq!(docs.training_hits, 0);
    assert_eq!(docs.crawler_error_hits, 0);
    assert!((docs.avg_crawler_latency_ms - 50.0).abs() < 1e-6);
    assert_eq!(docs.ai_sessions, 2);
    assert_eq!(docs.ai_visitors, 2);
    assert!((docs.ai_bounce_rate - 50.0).abs() < 1e-6);
    assert!((docs.ai_avg_duration_ms - 70_000.0).abs() < 1e-6);
    assert_eq!(docs.ai_revenue_events, 1);
    assert!((docs.ai_revenue - 79.0).abs() < 1e-6);
    assert_eq!(docs.ai_revenue_by_currency.get("USD"), Some(&79.0));
    assert_eq!(docs.top_bot, "OAI-SearchBot");
    assert_eq!(docs.status, GeoPageStatus::Performing);

    let blog = matrix.pages.iter().find(|r| r.path == "/blog/vs").expect("blog row");
    assert_eq!(blog.crawler_hits, 3);
    assert_eq!(blog.ai_sessions, 0);
    assert_eq!(blog.status, GeoPageStatus::CrawledNoReferrals);

    let pricing = matrix.pages.iter().find(|r| r.path == "/pricing").expect("pricing row");
    assert_eq!(pricing.crawler_hits, 2);
    assert_eq!(pricing.crawler_error_hits, 1);
    assert_eq!(pricing.status, GeoPageStatus::Blocked);

    let guide = matrix.pages.iter().find(|r| r.path == "/guide/rust").expect("guide row");
    assert_eq!(guide.crawler_hits, 0);
    assert_eq!(guide.ai_sessions, 1);
    assert_eq!(guide.top_ai_engine, "chatgpt");
    assert_eq!(guide.status, GeoPageStatus::UnderCrawled);

    // 2. GEO Trends (2 UTC days)
    let trends = store
        .query_geo_trends(&GeoTrendsQuery {
            project_id,
            range: range.clone(),
            bucket: TimeBucket::Day,
        })
        .await
        .expect("query_geo_trends");

    assert_eq!(
        trends.search_index_hits.iter().map(|p| (p.bucket_ms, p.value)).collect::<Vec<_>>(),
        vec![(day0, 2.0), (day1, 2.0)]
    );
    assert_eq!(
        trends.live_fetch_hits.iter().map(|p| (p.bucket_ms, p.value)).collect::<Vec<_>>(),
        vec![(day0, 0.0), (day1, 1.0)]
    );
    assert_eq!(
        trends.training_hits.iter().map(|p| (p.bucket_ms, p.value)).collect::<Vec<_>>(),
        vec![(day0, 2.0), (day1, 1.0)]
    );
    assert_eq!(
        trends.crawler_error_hits.iter().map(|p| (p.bucket_ms, p.value)).collect::<Vec<_>>(),
        vec![(day0, 0.0), (day1, 1.0)]
    );
    assert_eq!(
        trends.ai_sessions.iter().map(|p| (p.bucket_ms, p.value)).collect::<Vec<_>>(),
        vec![(day0, 1.0), (day1, 2.0)]
    );

    // 3. Single-path Drill-Down
    let detail = store
        .query_geo_path_detail(&GeoPathDetailQuery {
            project_id,
            range: range.clone(),
            path: "/docs/quickstart".into(),
        })
        .await
        .expect("query_geo_path_detail");

    assert_eq!(detail.path, "/docs/quickstart");
    assert_eq!(detail.bots.len(), 2);
    assert_eq!(detail.bots[0].bot_name, "OAI-SearchBot");
    assert_eq!(detail.bots[0].hits, 2);
    assert_eq!(detail.status_codes.len(), 1);
    assert_eq!(detail.status_codes[0].status_code, 200);
    assert_eq!(detail.status_codes[0].hits, 3);
    assert_eq!(detail.engines.len(), 2);
    assert!(detail.events.iter().any(|e| e.event_name == "signup" && e.count == 1));
    assert!(detail.events.iter().any(|e| e.event_name == "$revenue" && e.count == 1));
    assert!(!detail.events.iter().any(|e| e.event_name == "screen_view"));

    // 4. Search Engine Breakdown (Organic Search + AI Search)
    let search_engines = store
        .query_search_engines(&SearchEnginesQuery {
            project_id,
            range,
            limit: 20,
        })
        .await
        .expect("query_search_engines");

    assert_eq!(search_engines.total_organic_sessions, 2);
    assert_eq!(search_engines.total_ai_sessions, 3);
    assert!(
        !search_engines.engines.iter().any(|e| e.engine == "360"),
        "also.com must never misclassify as 360 search"
    );
    let bing = search_engines
        .engines
        .iter()
        .find(|e| e.category == "organic_search" && e.engine == "bing")
        .expect("utm_source=bing organic engine");
    assert_eq!(bing.sessions, 1);
    let google = search_engines
        .engines
        .iter()
        .find(|e| e.category == "organic_search" && e.engine == "google")
        .expect("google organic engine");
    assert_eq!(google.sessions, 1);
    assert_eq!(google.revenue_events, 1);
    assert!((google.revenue - 199.0).abs() < 1e-6);

    let chatgpt = search_engines
        .engines
        .iter()
        .find(|e| e.category == "ai_search" && e.engine == "chatgpt")
        .expect("chatgpt ai engine");
    assert_eq!(chatgpt.sessions, 2);
    assert_eq!(chatgpt.revenue_events, 1);
    assert!((chatgpt.revenue - 79.0).abs() < 1e-6);
}

async fn test_session_attribution<S: EventStore>(
    store: &S,
    template: &SessionDelta,
    session_range: DateRange,
) {
    // Two entry URLs and a campaign-only visit share a brand. Later views have no referrer.
    let pid = Uuid::now_v7();
    let mut visits = Vec::new();
    let mut views = Vec::new();
    for (n, count) in [2, 1, 1, 3, 0].into_iter().enumerate() {
        let mut visit = template.clone();
        visit.project_id = pid;
        visit.session_id = format!("visit_{n}");
        visit.profile_id = format!("synth_{n}");
        visit.pageview_count = count;
        visit.referrer = format!("https://chatgpt.com/path/{n}");
        if n == 2 {
            visit.ai_engine.clear();
            visit.channel = "direct".into();
            visit.referrer.clear();
            visit.utm_source = "ChatGPT".into();
        }
        if n >= 3 {
            visit.referrer = "https://other.example.test/".into();
            visit.ai_engine.clear();
            visit.channel = "referral".into();
        }
        if count == 0 {
            visit.duration_ms = 100_000;
        }
        for j in 0..count.max(1) {
            let name = if count == 0 {
                "impression"
            } else {
                "screen_view"
            };
            let mut ev = synthetic_event(
                pid,
                name,
                &visit.profile_id,
                &visit.session_id,
                visit.started_at_ms + i64::from(j),
                None,
            );
            ev.referrer = if j == 0 {
                visit.referrer.clone()
            } else {
                String::new()
            };
            ev.utm_source = visit.utm_source.clone();
            views.push(ev);
        }
        visits.push(visit);
    }
    store.insert_events(&views, true).await.unwrap();
    store.upsert_sessions(&visits).await.unwrap();
    let mut unrelated = visits[0].clone();
    unrelated.project_id = Uuid::now_v7();
    unrelated.referrer = "https://unrelated.example.test/".into();
    unrelated.ai_engine.clear();
    store.upsert_sessions(&[unrelated]).await.unwrap();
    let source: FieldRef =
        serde_json::from_value(json!({"kind":"session","name":"source"})).unwrap();
    let mut query = BreakdownQuery {
        project_id: pid,
        range: session_range.clone(),
        event_name: Some("screen_view".into()),
        dimension: source.clone(),
        agg: MetricAgg::Count,
        agg_field: None,
        filters: vec![],
        limit: 1,
    };
    let top = store.query_breakdown(&query).await.unwrap();
    assert_eq!(top.rows.len(), 1);
    assert_eq!(top.rows[0].key, "chatgpt.com");
    assert_eq!(top.rows[0].value, 4.0);
    assert_eq!(top.rows[0].sessions, Some(3));
    query.filters.push(FilterRule {
        field: source,
        op: FilterOp::Eq,
        value: Some(json!("chatgpt.com")),
    });
    let clicked = store.query_breakdown(&query).await.unwrap();
    assert_eq!(clicked.rows[0].value, 4.0);
    query.filters[0].value = Some(json!("unrelated.example.test"));
    assert!(store.query_breakdown(&query).await.unwrap().rows.is_empty());
    let engine = FieldRef::Session(trackdock_core::SessionField::AiEngine);
    query.dimension = engine.clone();
    query.filters = vec![FilterRule {
        field: engine,
        op: FilterOp::IsSet,
        value: None,
    }];
    let engines = store.query_breakdown(&query).await.unwrap();
    assert_eq!(engines.rows[0].key, "chatgpt");
    assert_eq!(engines.rows[0].value, 4.0);
    let traffic = FilterRule {
        field: FieldRef::Column(StandardColumn::Name),
        op: FilterOp::Eq,
        value: Some(json!("screen_view")),
    };
    let mut metrics = MetricsQuery {
        project_id: pid,
        range: session_range.clone(),
        filters: vec![traffic],
        compare_previous: true,
    };
    let visits_only = store.query_metrics(&metrics).await.unwrap();
    assert_eq!(
        (
            visits_only.total_sessions,
            visits_only.unique_visitors,
            visits_only.pageviews
        ),
        (4, 4, 7)
    );
    assert_eq!(visits_only.avg_session_duration_ms, 25_000.0);
    metrics.filters.append(&mut query.filters);
    let ai = store.query_metrics(&metrics).await.unwrap();
    assert_eq!((ai.total_sessions, ai.pageviews), (3, 4));
    let trend = store
        .query_trends(&TrendQuery {
            project_id: pid,
            range: session_range.clone(),
            bucket: TimeBucket::Hour,
            series: vec![SeriesSpec {
                id: "ai".into(),
                event_name: None,
                agg: MetricAgg::Count,
                agg_field: None,
                filters: metrics.filters,
            }],
            breakdown: None,
            breakdown_limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(
        trend.series[0].points.iter().map(|p| p.value).sum::<f64>(),
        4.0
    );
    let mut corrected = visits[3].clone();
    corrected.started_at_ms -= 10;
    corrected.updated_at_ms += 1;
    corrected.utm_source = "ChatGPT".into();
    store.upsert_sessions(&[corrected]).await.unwrap();
    assert!(store
        .session_page(pid, &session_range, "")
        .await
        .unwrap()
        .iter()
        .any(|s| s.session_id == "visit_3" && s.utm_source == "ChatGPT"));
    query.dimension = FieldRef::Session(trackdock_core::SessionField::Channel);
    let channels = store.query_breakdown(&query).await.unwrap();
    assert_eq!(channels.rows[0].key, "ai_search");
    assert_eq!(channels.rows[0].value, 7.0);
}
