//! Synthetic `--release` storage benchmark for Trackdock (L0 SQLite & L1 PostgreSQL).
//!
//! Run SQLite benchmark:
//!   cargo run --release -p trackdock-server --example bench
//!
//! Run SQLite + PostgreSQL benchmark:
//!   BENCH_PG_URL=postgres://user@127.0.0.1:5432/trackdock_bench_tmp \
//!     cargo run --release -p trackdock-server --example bench

use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::json;
use trackdock_core::{
    BreakdownQuery, DateRange, EnrichedEvent, EventSource, EventStore, FieldRef, FilterOp,
    FilterRule, FunnelOrder, FunnelQuery, FunnelStep, MetricAgg, MetricsQuery, RetentionQuery,
    SeriesSpec, SessionDelta, StandardColumn, TimeBucket, TrendQuery,
};
use trackdock_store_ch::ClickHouseStore;
use trackdock_store_pg::PgStore;
use trackdock_store_sqlite::SqliteStore;
use uuid::Uuid;

const DAY_MS: i64 = 86_400_000;
const BASE_TS: i64 = 1_735_689_600_000; // 2025-01-01T00:00:00Z
const TOTAL_DAYS: i64 = 365;
const TOTAL_EVENTS: usize = 100_000;
const TOTAL_SESSIONS: usize = 20_000;
const TOTAL_USERS: usize = 5_000;

struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 16
    }
    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[(self.next() as usize) % items.len()]
    }
}

fn generate_synthetic_dataset(project_id: Uuid) -> (Vec<EnrichedEvent>, Vec<SessionDelta>) {
    let mut rng = Lcg(0x5EED_CAFE_BABE_1337);
    let paths = [
        "/", "/pricing", "/docs", "/docs/quickstart", "/blog/geo", "/features", "/signup",
        "/dashboard", "/settings", "/changelog",
    ];
    let countries = ["US", "CN", "DE", "GB", "JP", "FR", "CA", "SG", "AU", "NL"];
    let browsers = ["Chrome", "Safari", "Firefox", "Edge", "Arc"];
    let os_list = ["macOS", "Windows", "iOS", "Android", "Linux"];
    let devices = ["desktop", "mobile", "tablet"];
    let channels = ["organic", "direct", "ai_search", "referral", "social", "paid"];
    let ai_engines = ["", "", "", "", "chatgpt", "perplexity", "claude", "gemini"];
    let plans = ["free", "free", "pro", "team", "enterprise"];

    let mut events = Vec::with_capacity(TOTAL_EVENTS);
    for i in 0..TOTAL_EVENTS {
        let user_idx = (rng.next() as usize) % TOTAL_USERS;
        let sess_idx = (rng.next() as usize) % TOTAL_SESSIONS;
        let day_offset = (i as i64 * TOTAL_DAYS) / TOTAL_EVENTS as i64;
        let intra_day_ms = (rng.next() as i64) % DAY_MS;
        let ts = BASE_TS + day_offset * DAY_MS + intra_day_ms;

        // Realistic event mix: 65% screen_view, 18% button_click, 8% pricing_viewed,
        // 5% signup_completed, 4% purchase
        let r = rng.next() % 100;
        let (name, revenue) = if r < 65 {
            ("screen_view", None)
        } else if r < 83 {
            ("button_click", None)
        } else if r < 91 {
            ("pricing_viewed", None)
        } else if r < 96 {
            ("signup_completed", None)
        } else {
            ("purchase", Some(((rng.next() % 190) + 10) as f64))
        };

        let plan = *rng.pick(&plans);
        let country = *rng.pick(&countries);
        let channel = *rng.pick(&channels);
        let ai_engine = if channel == "ai_search" {
            *rng.pick(&ai_engines[4..])
        } else {
            ""
        };

        events.push(EnrichedEvent {
            event_id: Uuid::now_v7(),
            project_id,
            name: name.to_string(),
            source: EventSource::Web,
            profile_id: format!("synth_u_{user_idx:05}"),
            device_id: format!("synth_d_{user_idx:05}"),
            session_id: format!("synth_s_{sess_idx:05}"),
            created_at_ms: ts,
            path: (*rng.pick(&paths)).to_string(),
            origin: "https://example.test".to_string(),
            referrer: if channel == "direct" {
                String::new()
            } else {
                "https://search.example.test".to_string()
            },
            channel: channel.to_string(),
            ai_engine: ai_engine.to_string(),
            utm_source: String::new(),
            utm_medium: String::new(),
            utm_campaign: String::new(),
            country: country.to_string(),
            region: String::new(),
            city: String::new(),
            asn: String::new(),
            network_provider: String::new(),
            device: (*rng.pick(&devices)).to_string(),
            browser: (*rng.pick(&browsers)).to_string(),
            os: (*rng.pick(&os_list)).to_string(),
            revenue,
            currency: revenue.map(|_| "USD".to_string()),
            properties: json!({
                "plan": plan,
                "latency_ms": (rng.next() % 450) + 20,
            }),
        });
    }

    let mut sessions = Vec::with_capacity(TOTAL_SESSIONS);
    for s in 0..TOTAL_SESSIONS {
        let user_idx = s % TOTAL_USERS;
        let day_offset = (s as i64 * TOTAL_DAYS) / TOTAL_SESSIONS as i64;
        let start = BASE_TS + day_offset * DAY_MS + ((rng.next() as i64) % (DAY_MS - 600_000));
        let dur = ((rng.next() % 300) + 5) * 1000;
        let ev_cnt = ((rng.next() % 8) + 1) as u32;
        sessions.push(SessionDelta {
            project_id,
            session_id: format!("synth_s_{s:05}"),
            profile_id: format!("synth_u_{user_idx:05}"),
            device_id: format!("synth_d_{user_idx:05}"),
            started_at_ms: start,
            ended_at_ms: start + dur as i64,
            duration_ms: dur,
            event_count: ev_cnt,
            pageview_count: ev_cnt.min(4),
            entry_path: (*rng.pick(&paths)).to_string(),
            exit_path: (*rng.pick(&paths)).to_string(),
            referrer: String::new(),
            channel: (*rng.pick(&channels)).to_string(),
            ai_engine: String::new(),
            utm_source: String::new(),
            utm_medium: String::new(),
            utm_campaign: String::new(),
            country: (*rng.pick(&countries)).to_string(),
            device: (*rng.pick(&devices)).to_string(),
            browser: (*rng.pick(&browsers)).to_string(),
            os: (*rng.pick(&os_list)).to_string(),
            updated_at_ms: start + dur as i64,
        });
    }

    (events, sessions)
}

async fn bench_case<F, Fut>(label: &str, runs: usize, mut f: F) -> Result<()>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    // 1 warm-up run
    let summary = f().await?;
    let mut times = Vec::with_capacity(runs);
    for _ in 0..runs {
        let t0 = Instant::now();
        let _ = f().await?;
        times.push(t0.elapsed());
    }
    times.sort();
    let median = times[times.len() / 2];
    let p95 = times[(times.len() * 95 / 100).min(times.len() - 1)];
    println!(
        "  {label:<52} median={:>7.2} ms  p95={:>7.2} ms  ({summary})",
        median.as_secs_f64() * 1000.0,
        p95.as_secs_f64() * 1000.0
    );
    Ok(())
}

async fn run_suite(
    engine_label: &str,
    store: &dyn EventStore,
    project_id: Uuid,
    events: &[EnrichedEvent],
    sessions: &[SessionDelta],
) -> Result<()> {
    println!("\n================================================================================");
    println!("Engine: {engine_label}  ({} events, {} sessions, 365 days)", events.len(), sessions.len());
    println!("================================================================================");

    // 1. Batch Write Benchmark
    let t_write = Instant::now();
    for chunk in events.chunks(1_000) {
        store.insert_events(chunk, true).await?;
    }
    let write_dur = t_write.elapsed();
    let eps = events.len() as f64 / write_dur.as_secs_f64();
    println!(
        "  [WRITE] insert_events (100k rows, 1k/batch + rollups): {:.2} s  ({:.0} events/sec)",
        write_dur.as_secs_f64(),
        eps
    );

    let t_sess = Instant::now();
    for chunk in sessions.chunks(1_000) {
        store.upsert_sessions(chunk).await?;
    }
    let sess_dur = t_sess.elapsed();
    println!(
        "  [WRITE] upsert_sessions (20k rows, 1k/batch):          {:.2} s  ({:.0} sessions/sec)",
        sess_dur.as_secs_f64(),
        sessions.len() as f64 / sess_dur.as_secs_f64()
    );

    let range_365d = DateRange {
        start_ms: BASE_TS,
        end_ms: BASE_TS + TOTAL_DAYS * DAY_MS,
        timezone: "UTC".into(),
    };
    let range_90d = DateRange {
        start_ms: BASE_TS + (TOTAL_DAYS - 90) * DAY_MS,
        end_ms: BASE_TS + TOTAL_DAYS * DAY_MS,
        timezone: "UTC".into(),
    };

    println!("\n  [READ QUERIES - 5 measured runs after 1 warmup]");

    // A. 365d Trend (Count, Rollup fast-path, Hour requested -> auto-coarsens to Day)
    bench_case("365d Trend Count (hourly_rollup fast-path)", 5, || async {
        let res = store
            .query_trends(&TrendQuery {
                project_id,
                range: range_365d.clone(),
                bucket: TimeBucket::Hour,
                series: vec![SeriesSpec {
                    id: "all".into(),
                    event_name: None,
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![],
                }],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await?;
        let sum: f64 = res.series[0].points.iter().map(|p| p.value).sum();
        Ok(format!("buckets={}, sum={sum:.0}", res.series[0].points.len()))
    })
    .await?;

    // B. 365d Trend (Filtered Count -> raw events scan baseline comparison)
    bench_case("365d Trend Count (country=US, raw scan baseline)", 5, || async {
        let res = store
            .query_trends(&TrendQuery {
                project_id,
                range: range_365d.clone(),
                bucket: TimeBucket::Day,
                series: vec![SeriesSpec {
                    id: "us".into(),
                    event_name: None,
                    agg: MetricAgg::Count,
                    agg_field: None,
                    filters: vec![FilterRule {
                        field: FieldRef::Column(StandardColumn::Country),
                        op: FilterOp::Eq,
                        value: Some(json!("US")),
                    }],
                }],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await?;
        let sum: f64 = res.series[0].points.iter().map(|p| p.value).sum();
        Ok(format!("buckets={}, sum={sum:.0}", res.series[0].points.len()))
    })
    .await?;

    // C. 365d Multi-series (3 parallel curves via JoinSet + rollup)
    bench_case("365d Trend 3-series parallel (Chart Studio)", 5, || async {
        let res = store
            .query_trends(&TrendQuery {
                project_id,
                range: range_365d.clone(),
                bucket: TimeBucket::Day,
                series: vec![
                    SeriesSpec {
                        id: "views".into(),
                        event_name: Some("screen_view".into()),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                    },
                    SeriesSpec {
                        id: "signups".into(),
                        event_name: Some("signup_completed".into()),
                        agg: MetricAgg::Count,
                        agg_field: None,
                        filters: vec![],
                    },
                    SeriesSpec {
                        id: "revenue".into(),
                        event_name: Some("purchase".into()),
                        agg: MetricAgg::Sum,
                        agg_field: Some(FieldRef::Column(StandardColumn::Revenue)),
                        filters: vec![],
                    },
                ],
                breakdown: None,
                breakdown_limit: 10,
            })
            .await?;
        Ok(format!("series={}", res.series.len()))
    })
    .await?;

    // D. 365d Breakdown (Country, daily_dim_rollup fast-path)
    bench_case("365d Breakdown Country (daily_dim_rollup fast-path)", 5, || async {
        let res = store
            .query_breakdown(&BreakdownQuery {
                project_id,
                range: range_365d.clone(),
                event_name: None,
                dimension: FieldRef::Column(StandardColumn::Country),
                agg: MetricAgg::Count,
                agg_field: None,
                filters: vec![],
                limit: 10,
            })
            .await?;
        Ok(format!("rows={}, top={}({:.0})", res.rows.len(), res.rows[0].key, res.rows[0].value))
    })
    .await?;

    // E. 365d Breakdown (Country UniqueUsers, raw scan baseline)
    bench_case("365d Breakdown Country UV (raw scan baseline)", 5, || async {
        let res = store
            .query_breakdown(&BreakdownQuery {
                project_id,
                range: range_365d.clone(),
                event_name: None,
                dimension: FieldRef::Column(StandardColumn::Country),
                agg: MetricAgg::UniqueUsers,
                agg_field: None,
                filters: vec![],
                limit: 10,
            })
            .await?;
        Ok(format!("rows={}, top_uv={:.0}", res.rows.len(), res.rows[0].value))
    })
    .await?;

    // F. 365d Overview Metrics (parallel events + sessions)
    bench_case("365d Overview Metrics (parallel try_join!)", 5, || async {
        let res = store
            .query_metrics(&MetricsQuery {
                project_id,
                range: range_365d.clone(),
                filters: vec![],
                compare_previous: false,
            })
            .await?;
        Ok(format!("events={}, uv={}, pv={}", res.total_events, res.unique_visitors, res.pageviews))
    })
    .await?;

    // G. 90d Overview Metrics with compare_previous=true (4-way parallel)
    bench_case("90d Overview + compare_previous (4-way parallel)", 5, || async {
        let res = store
            .query_metrics(&MetricsQuery {
                project_id,
                range: range_90d.clone(),
                filters: vec![],
                compare_previous: true,
            })
            .await?;
        let prev_ev = res.previous.as_ref().map(|p| p.total_events).unwrap_or(0);
        Ok(format!("cur={}, prev={prev_ev}", res.total_events))
    })
    .await?;

    // H. 90d 3-step Loose Funnel (Step-1 CTE pre-filter)
    bench_case("90d 3-step Loose Funnel (Step-1 CTE pre-filter)", 5, || async {
        let res = store
            .query_funnel(&FunnelQuery {
                project_id,
                range: range_90d.clone(),
                steps: vec![
                    FunnelStep {
                        label: "Pricing".into(),
                        event_name: "pricing_viewed".into(),
                        filters: vec![],
                    },
                    FunnelStep {
                        label: "Signup".into(),
                        event_name: "signup_completed".into(),
                        filters: vec![],
                    },
                    FunnelStep {
                        label: "Purchase".into(),
                        event_name: "purchase".into(),
                        filters: vec![],
                    },
                ],
                window_seconds: 7 * 86_400,
                order: FunnelOrder::Loose,
                breakdown: None,
            })
            .await?;
        Ok(format!(
            "steps={}/{}/{}",
            res.steps[0].users, res.steps[1].users, res.steps[2].users
        ))
    })
    .await?;

    // I. 90d Weekly Retention (8 periods)
    bench_case("90d Weekly Retention (8 periods)", 5, || async {
        let res = store
            .query_retention(&RetentionQuery {
                project_id,
                range: range_90d.clone(),
                start_event: FunnelStep {
                    label: "Signup".into(),
                    event_name: "signup_completed".into(),
                    filters: vec![],
                },
                return_event: None,
                period: TimeBucket::Week,
                periods: 8,
            })
            .await?;
        Ok(format!("cohorts={}", res.cohorts.len()))
    })
    .await?;

    // J. 365d Custom JSON property filter (props.plan = 'pro')
    bench_case("365d Breakdown Path WHERE props.plan='pro'", 5, || async {
        let res = store
            .query_breakdown(&BreakdownQuery {
                project_id,
                range: range_365d.clone(),
                event_name: None,
                dimension: FieldRef::Column(StandardColumn::Path),
                agg: MetricAgg::Count,
                agg_field: None,
                filters: vec![FilterRule {
                    field: FieldRef::Prop("plan".into()),
                    op: FilterOp::Eq,
                    value: Some(json!("pro")),
                }],
                limit: 10,
            })
            .await?;
        Ok(format!("rows={}, top={:.0}", res.rows.len(), res.rows[0].value))
    })
    .await?;

    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let project_id = Uuid::now_v7();
    let t_gen = Instant::now();
    let (events, sessions) = generate_synthetic_dataset(project_id);
    println!(
        "Generated {TOTAL_EVENTS} synthetic events + {TOTAL_SESSIONS} sessions across {TOTAL_DAYS} days in {:.2} ms",
        t_gen.elapsed().as_secs_f64() * 1000.0
    );

    // 1. L0 SQLite (file-backed WAL + separated read/write pools)
    let tmp_dir = PathBuf::from(format!("/tmp/trackdock_bench_{}", Uuid::now_v7()));
    let db_path = tmp_dir.join("bench.db");
    let sqlite = SqliteStore::open_file(&db_path).await?;
    run_suite("L0 SQLite (WAL, file-backed)", &sqlite, project_id, &events, &sessions).await?;
    let _ = std::fs::remove_dir_all(&tmp_dir);

    // 2. L1 PostgreSQL (optional via BENCH_PG_URL)
    if let Ok(pg_url) = std::env::var("BENCH_PG_URL") {
        if !pg_url.trim().is_empty() {
            let pg = PgStore::connect(&pg_url).await?;
            run_suite("L1 PostgreSQL 15", &pg, project_id, &events, &sessions).await?;
        }
    }

    // 3. L2 ClickHouse (optional via BENCH_CH_URL)
    if let Ok(ch_url) = std::env::var("BENCH_CH_URL") {
        if !ch_url.trim().is_empty() {
            let ch = ClickHouseStore::connect(&ch_url).await?;
            run_suite("L2 ClickHouse 25.3 (MV + parallel FINAL + HLL)", &ch, project_id, &events, &sessions).await?;
        }
    }

    // Keep unused Duration import clean if needed
    let _ = Duration::from_secs(0);
    Ok(())
}
