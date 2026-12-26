mod crawler;
mod importers;
mod migrate;
mod seed;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Result};
use clap::{Parser, Subcommand};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;
use trackdock_api::cache::build_cache;
use trackdock_api::mcp::handle_mcp_jsonrpc;
use trackdock_api::realtime::build_realtime_broker;
use trackdock_api::{build_router, resolve_or_create_auth_secret, AppState};
use trackdock_core::{
    EventBackend, EventStore, MetaBackend, MetadataStore, RunMode, StorageBackend, TrackdockConfig,
};
use trackdock_ingest::GeoIpResolver;
use trackdock_store_ch::ClickHouseStore;
use trackdock_store_pg::PgStore;
use trackdock_store_sqlite::SqliteStore;
use trackdock_worker::{
    build_safe_webhook_client, evaluate_scheduled_alerts, ShardedIngestDispatcher,
};

use crate::importers::openpanel::{import_openpanel, OpenPanelImportOptions};
use crate::importers::plausible::{import_plausible, PlausibleImportOptions};
use crate::importers::umami::{import_umami, UmamiImportOptions};
use crate::migrate::{backfill_event_store, migrate_metadata_store, DualEventStore};

#[derive(Parser)]
#[command(
    name = "trackdock",
    version,
    about = "Trackdock — Progressive Rust Product Analytics & GEO Platform"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Start the Trackdock server (supports L0 SQLite, L1 PostgreSQL, L2 ClickHouse, L3 NATS, L4 Redis)
    Serve {
        /// Seed synthetic analytics & GEO data into the default project on startup if empty
        #[arg(long, default_value_t = false)]
        seed: bool,
    },
    /// Seed synthetic analytics & GEO data into the default project
    Seed {
        /// Number of synthetic events to generate across the last 24h
        #[arg(long, default_value_t = 240)]
        count: usize,
    },
    /// Create a consistent online SQLite backup via VACUUM INTO
    Backup {
        /// Output snapshot file path
        output: PathBuf,
    },
    /// Migrate metadata across engines (e.g. sqlite://./data/trackdock.db -> postgres://...)
    MigrateMeta {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
    },
    /// Stream-backfill historical events, sessions, profiles, and replays across engines (SQLite / PG / ClickHouse)
    MigrateStore {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        /// Optional metadata store URL used to enumerate projects (defaults to `--from` when SQLite/PG, else `DATABASE_URL`)
        #[arg(long)]
        meta: Option<String>,
        /// Number of historical days to backfill
        #[arg(long, default_value_t = 3650)]
        days: i64,
    },
    /// Import historical metadata, events, and sessions from OpenPanel, Plausible CE, or Umami
    Import {
        #[command(subcommand)]
        source: ImportSource,
    },
    /// Run built-in MCP server over stdio (JSON-RPC 2.0)
    Mcp,
}

#[derive(Subcommand)]
enum ImportSource {
    /// Migrate organizations, projects, clients (preserving client_id & scrypt secrets), dashboards, events, sessions & profiles from OpenPanel v2.x
    Openpanel {
        /// OpenPanel PostgreSQL connection URL (e.g. postgres://user:pass@host:5432/openpanel)
        #[arg(long)]
        pg: String,
        /// OpenPanel ClickHouse HTTP/clickhouse URL (e.g. http://default:@host:8123/openpanel)
        #[arg(long)]
        ch: String,
        /// Number of historical days to import (default: 365)
        #[arg(long, default_value_t = 365)]
        days: i64,
        /// Optional OpenPanel project ID to import only one project
        #[arg(long)]
        project: Option<String>,
        /// Preview what will be imported without writing any data
        #[arg(long, default_value_t = false)]
        dry_run: bool,
    },
    /// Migrate sites, events_v2, and sessions_v2 from Plausible CE
    Plausible {
        /// Plausible PostgreSQL connection URL
        #[arg(long)]
        pg: String,
        /// Plausible ClickHouse HTTP/clickhouse URL (e.g. http://default:@host:8123/plausible_events_db)
        #[arg(long)]
        ch: String,
        /// Number of historical days to import (default: 365)
        #[arg(long, default_value_t = 365)]
        days: i64,
        /// Optional site domain filter (e.g. example.test)
        #[arg(long)]
        domain: Option<String>,
        /// Preview what will be imported without writing any data
        #[arg(long, default_value_t = false)]
        dry_run: bool,
    },
    /// Migrate websites, sessions, website_event, and event_data from Umami v2/v3 (PostgreSQL)
    Umami {
        /// Umami PostgreSQL connection URL
        #[arg(long)]
        pg: String,
        /// Number of historical days to import (default: 365)
        #[arg(long, default_value_t = 365)]
        days: i64,
        /// Optional website domain or name filter
        #[arg(long)]
        domain: Option<String>,
        /// Preview what will be imported without writing any data
        #[arg(long, default_value_t = false)]
        dry_run: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    // Write logs to stderr so `trackdock mcp` keeps stdout strictly reserved for JSON-RPC frames.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("info,trackdock=debug")),
        )
        .init();

    let cli = Cli::parse();
    let config = Arc::new(TrackdockConfig::from_env()?);

    match cli.command.unwrap_or(Command::Serve { seed: false }) {
        Command::Serve { seed } => run_serve(config, seed).await,
        Command::Seed { count } => run_seed(&config, count).await,
        Command::Backup { output } => run_backup(&config, output).await,
        Command::MigrateMeta { from, to } => run_migrate_meta(&from, &to).await,
        Command::MigrateStore {
            from,
            to,
            meta,
            days,
        } => run_migrate_store(&config, &from, &to, meta.as_deref(), days).await,
        Command::Import { source } => run_import(&config, source).await,
        Command::Mcp => run_mcp_stdio(&config).await,
    }
}

async fn open_meta_by_url(url: &str) -> Result<Arc<dyn MetadataStore>> {
    if let Some(path) = url.strip_prefix("sqlite://") {
        let store = SqliteStore::open_file(&PathBuf::from(path)).await?;
        Ok(Arc::new(store))
    } else if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        let store = PgStore::connect(url).await?;
        Ok(Arc::new(store))
    } else {
        bail!("unsupported metadata store URL scheme")
    }
}

async fn open_event_by_url(url: &str) -> Result<Arc<dyn EventStore>> {
    if let Some(path) = url.strip_prefix("sqlite://") {
        let store = SqliteStore::open_file(&PathBuf::from(path)).await?;
        Ok(Arc::new(store))
    } else if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        let store = PgStore::connect(url).await?;
        Ok(Arc::new(store))
    } else if url.starts_with("clickhouse://")
        || url.starts_with("http://")
        || url.starts_with("https://")
    {
        let store = ClickHouseStore::connect(url).await?;
        Ok(Arc::new(store))
    } else {
        bail!("unsupported event store URL scheme")
    }
}

/// Assembles orthogonal MetadataStore + EventStore backends according to `TrackdockConfig`.
/// Shares a single connection pool when both metadata and events point to the same SQLite or PG URL.
async fn open_stores(
    config: &TrackdockConfig,
) -> Result<(Arc<dyn MetadataStore>, Arc<dyn EventStore>)> {
    let (meta, mut events): (Arc<dyn MetadataStore>, Arc<dyn EventStore>) =
        match (&config.meta, &config.events) {
            (MetaBackend::Sqlite(m_url), EventBackend::Sqlite(e_url)) if m_url == e_url => {
                let path = PathBuf::from(m_url.trim_start_matches("sqlite://"));
                let store = Arc::new(
                    SqliteStore::open_file(&path)
                        .await?
                        .with_anonymous_dashboard(!config.require_auth),
                );
                (store.clone(), store)
            }
            (MetaBackend::Postgres(m_url), EventBackend::Postgres(e_url)) if m_url == e_url => {
                let store = Arc::new(
                    PgStore::connect(m_url)
                        .await?
                        .with_anonymous_dashboard(!config.require_auth),
                );
                (store.clone(), store)
            }
            (meta_cfg, event_cfg) => {
                let meta: Arc<dyn MetadataStore> = match meta_cfg {
                    MetaBackend::Sqlite(u) => Arc::new(
                        SqliteStore::open_file(&PathBuf::from(u.trim_start_matches("sqlite://")))
                            .await?
                            .with_anonymous_dashboard(!config.require_auth),
                    ),
                    MetaBackend::Postgres(u) => Arc::new(
                        PgStore::connect(u)
                            .await?
                            .with_anonymous_dashboard(!config.require_auth),
                    ),
                };
                let events: Arc<dyn EventStore> = match event_cfg {
                    EventBackend::Sqlite(u) => {
                        Arc::new(SqliteStore::open_file(&PathBuf::from(u.trim_start_matches("sqlite://"))).await?)
                    }
                    EventBackend::Postgres(u) => Arc::new(PgStore::connect(u).await?),
                    EventBackend::ClickHouse(u) => Arc::new(ClickHouseStore::connect(u).await?),
                };
                (meta, events)
            }
        };

    // Optional live dual-write mirror for zero-downtime L0 -> L1 -> L2 cutovers.
    if let Ok(secondary_url) = std::env::var("TRACKDOCK_DUAL_WRITE_EVENT_STORE_URL") {
        let trimmed = secondary_url.trim();
        if !trimmed.is_empty() {
            let secondary = open_event_by_url(trimmed).await?;
            let read_secondary = matches!(
                std::env::var("TRACKDOCK_DUAL_READ_SECONDARY")
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase()
                    .as_str(),
                "1" | "true" | "yes"
            );
            info!(
                primary = events.engine_name(),
                secondary = secondary.engine_name(),
                read_secondary,
                "enabled DualEventStore live cutover mirror"
            );
            events = Arc::new(DualEventStore::new(events, secondary, read_secondary));
        }
    }

    Ok((meta, events))
}

async fn run_serve(config: Arc<TrackdockConfig>, seed_if_empty: bool) -> Result<()> {
    if config.mode != RunMode::All {
        warn!(
            mode = ?config.mode,
            "single-binary runtime currently executes all subsystems together; split ingest/worker/api modes are not yet isolated"
        );
    }
    if matches!(config.storage, StorageBackend::S3 { .. }) {
        warn!("STORAGE_URL s3:// is not yet wired to external object storage; replays remain stored in EventStore");
    }

    let (meta, events) = open_stores(&config).await?;
    let default_client = meta.ensure_default_project().await?;
    let auth_secret = resolve_or_create_auth_secret(&meta).await?;

    if seed_if_empty && !events.has_events().await? {
        let report = seed::seed_synthetic_data(&events, default_client.project_id, 240).await?;
        seed::seed_default_metadata(&meta, default_client.project_id).await?;
        info!(
            events = report.events,
            sessions = report.sessions,
            profiles = report.profiles,
            "seeded synthetic demo data on startup"
        );
    }

    let wal_dir = config.data_dir.join("wal");
    let dispatcher = ShardedIngestDispatcher::spawn_with_wal(
        events.clone(),
        Some(meta.clone()),
        wal_dir,
        4,
        4096,
        500,
        Duration::from_secs(1),
    )
    .await?;
    if let Ok(rules) = meta.list_all_enabled_alerts().await {
        dispatcher.alert_engine().replace_rules(rules);
    }

    // Background scheduled alert evaluator (`metric_threshold`, `funnel_drop`, `digest`)
    // plus periodic alert-rule synchronization for multi-node deployments.
    {
        let meta_bg = meta.clone();
        let events_bg = events.clone();
        let alert_engine = dispatcher.alert_engine().clone();
        let http = build_safe_webhook_client();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                evaluate_scheduled_alerts(&meta_bg, &events_bg, &alert_engine, &http).await;
            }
        });
    }

    // Background data-retention maintenance loop enforcing project retention windows.
    {
        let meta_bg = meta.clone();
        let events_bg = events.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(6 * 3600));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut first_tick = true;
            loop {
                interval.tick().await;
                if let Err(err) = meta_bg
                    .prune_event_receipts(chrono::Utc::now().timestamp_millis())
                    .await
                {
                    warn!(%err, "scheduled event receipt maintenance failed");
                }
                // Clear expired receipts even on short-lived instances, but defer event-store maintenance.
                if std::mem::take(&mut first_tick) {
                    continue;
                }
                let projects = match meta_bg.list_projects().await {
                    Ok(projects) => projects,
                    Err(err) => {
                        warn!(%err, "skipping maintenance without retention policies");
                        continue;
                    }
                };
                for project in projects {
                    let retention_days = project.retention_days.clamp(7, 3650);
                    match events_bg
                        .run_project_maintenance(project.id, retention_days)
                        .await
                    {
                        Ok(stats) if stats.deleted_events > 0 || stats.dropped_partitions > 0 => {
                            info!(
                                retention_days,
                                deleted_events = stats.deleted_events,
                                dropped_partitions = stats.dropped_partitions,
                                "scheduled event store maintenance completed"
                            );
                        }
                        Err(err) => warn!(%err, "scheduled event store maintenance failed"),
                        _ => {}
                    }
                }
            }
        });
    }

    let crawler_ranges = trackdock_ingest::CrawlerRanges::default();
    if config.verify_crawlers {
        if let Err(err) = crawler::start_refresh(crawler_ranges.clone()) {
            warn!(%err, "crawler verification disabled");
        }
    }
    let asn = GeoIpResolver::from_optional_path(config.asn_db_path.as_deref());
    let geoip = GeoIpResolver::from_optional_path(config.geoip_db_path.as_deref());
    let cache = build_cache(&config.cache);
    let realtime = build_realtime_broker(&config.queue, &dispatcher).await;
    let shutdown_dispatcher = dispatcher.clone();

    let topology = trackdock_core::config::TopologySummary {
        cache: cache.backend(),
        realtime: realtime.backend(),
        ..config.topology_summary()
    };
    let state = AppState {
        config: Arc::clone(&config),
        meta,
        events,
        dispatcher,
        geoip,
        asn,
        crawler_ranges,
        cache,
        realtime,
        auth_secret,
    };

    let app = build_router(state);
    let listener = TcpListener::bind(&config.bind_addr).await?;

    info!(
        bind = %config.bind_addr,
        topology = ?topology,
        default_client_id = %default_client.client_id,
        "Trackdock server listening"
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    // Drain every buffered shard batch to EventStore and clean up committed WAL segments before exit.
    shutdown_dispatcher.shutdown_and_drain().await;
    Ok(())
}

async fn run_seed(config: &TrackdockConfig, count: usize) -> Result<()> {
    let (meta, events) = open_stores(config).await?;
    let client = meta.ensure_default_project().await?;
    let report = seed::seed_synthetic_data(&events, client.project_id, count).await?;
    seed::seed_default_metadata(&meta, client.project_id).await?;

    info!(
        client_id = %client.client_id,
        engine = events.engine_name(),
        events = report.events,
        sessions = report.sessions,
        profiles = report.profiles,
        crawler_hits = report.crawler_hits,
        "seeded synthetic analytics & GEO data"
    );
    Ok(())
}

async fn run_backup(config: &TrackdockConfig, output: PathBuf) -> Result<()> {
    let sqlite_path = match &config.meta {
        MetaBackend::Sqlite(url) => PathBuf::from(url.trim_start_matches("sqlite://")),
        MetaBackend::Postgres(_) => {
            bail!("trackdock backup is for L0 SQLite; use pg_dump for PostgreSQL deployments")
        }
    };
    let store = SqliteStore::open_file(&sqlite_path).await?;
    store.backup_to(&output).await?;
    info!(dest = %output.display(), "SQLite online backup completed");
    Ok(())
}

async fn run_migrate_meta(from: &str, to: &str) -> Result<()> {
    let src = open_meta_by_url(from).await?;
    let dst = open_meta_by_url(to).await?;
    let migrated = migrate_metadata_store(&src, &dst).await?;
    info!(migrated_projects = migrated, "metadata migration succeeded");
    Ok(())
}

async fn run_migrate_store(
    config: &TrackdockConfig,
    from: &str,
    to: &str,
    meta_url: Option<&str>,
    days: i64,
) -> Result<()> {
    let meta = if let Some(u) = meta_url {
        open_meta_by_url(u).await?
    } else if from.starts_with("sqlite://")
        || from.starts_with("postgres://")
        || from.starts_with("postgresql://")
    {
        open_meta_by_url(from).await?
    } else {
        let (m, _) = open_stores(config).await?;
        m
    };
    let src = open_event_by_url(from).await?;
    let dst = open_event_by_url(to).await?;
    let report = backfill_event_store(&meta, &src, &dst, days).await?;
    info!(
        projects = report.projects,
        events = report.events_copied,
        sessions = report.sessions_copied,
        profiles = report.profiles_copied,
        replays = report.replay_segments_copied,
        crawler_hits = report.crawler_hits_copied,
        "event store migration succeeded"
    );
    Ok(())
}

async fn run_import(config: &TrackdockConfig, source: ImportSource) -> Result<()> {
    let (meta, events) = open_stores(config).await?;
    let report = match source {
        ImportSource::Openpanel {
            pg,
            ch,
            days,
            project,
            dry_run,
        } => {
            import_openpanel(
                &meta,
                &events,
                &OpenPanelImportOptions {
                    pg_url: pg,
                    ch_url: ch,
                    days,
                    project_filter: project,
                    dry_run,
                },
            )
            .await?
        }
        ImportSource::Plausible {
            pg,
            ch,
            days,
            domain,
            dry_run,
        } => {
            import_plausible(
                &meta,
                &events,
                &PlausibleImportOptions {
                    pg_url: pg,
                    ch_url: ch,
                    days,
                    domain_filter: domain,
                    dry_run,
                },
            )
            .await?
        }
        ImportSource::Umami {
            pg,
            days,
            domain,
            dry_run,
        } => {
            import_umami(
                &meta,
                &events,
                &UmamiImportOptions {
                    pg_url: pg,
                    days,
                    domain_filter: domain,
                    dry_run,
                },
            )
            .await?
        }
    };
    info!(
        source = report.source,
        organizations = report.organizations,
        projects = report.projects,
        clients = report.clients,
        dashboards = report.dashboards,
        events = report.events,
        sessions = report.sessions,
        profiles = report.profiles,
        "external migration finished"
    );
    Ok(())
}

async fn run_mcp_stdio(config: &TrackdockConfig) -> Result<()> {
    let (meta, events) = open_stores(config).await?;
    let client = meta.ensure_default_project().await?;

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: serde_json::Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let err_resp = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("parse error: {err}") }
                });
                let mut out = serde_json::to_string(&err_resp)?;
                out.push('\n');
                stdout.write_all(out.as_bytes()).await?;
                stdout.flush().await?;
                continue;
            }
        };
        let resp = handle_mcp_jsonrpc(&events, &meta, client.project_id, &req).await;
        if req.get("id").is_none() {
            continue;
        }
        let mut out = serde_json::to_string(&resp)?;
        out.push('\n');
        stdout.write_all(out.as_bytes()).await?;
        stdout.flush().await?;
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    info!("received shutdown signal, stopping Trackdock gracefully");
}
