use serde::Serialize;
use std::path::PathBuf;

use crate::{TrackdockError, TrackdockResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunMode {
    All,
    Ingest,
    Worker,
    Api,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "engine", content = "target", rename_all = "snake_case")]
pub enum MetaBackend {
    Sqlite(String),
    Postgres(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "engine", content = "target", rename_all = "snake_case")]
pub enum EventBackend {
    Sqlite(String),
    Postgres(String),
    ClickHouse(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
pub enum QueueBackend {
    InProcessWal,
    Nats { url: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
pub enum CacheBackend {
    InProcessMoka,
    Redis { url: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
pub enum StorageBackend {
    LocalFs { root: PathBuf },
    S3 { url: String },
}

#[derive(Debug, Clone)]
pub struct TrackdockConfig {
    pub bind_addr: String,
    pub data_dir: PathBuf,
    pub mode: RunMode,
    pub ingest_paths: Vec<String>,
    pub meta: MetaBackend,
    pub events: EventBackend,
    pub queue: QueueBackend,
    pub cache: CacheBackend,
    pub storage: StorageBackend,
    /// Mirrors OpenPanel `ALLOW_REGISTRATION`: when false, only the first owner or invited users can register.
    pub allow_registration: bool,
    /// Mirrors OpenPanel `ALLOW_INVITATION`: when false, org admins cannot issue new invite links.
    pub allow_invitation: bool,
    /// When true, management & read endpoints always require auth even before the first user registers.
    pub require_auth: bool,
    /// Optional path to a MaxMind GeoLite2-City / GeoLite2-Country `.mmdb` file for offline GeoIP.
    pub geoip_db_path: Option<PathBuf>,
    /// When true, trust reverse-proxy headers (`cf-connecting-ip`, `x-forwarded-for`, `cf-ipcountry`).
    /// Leave false for direct internet exposure so clients cannot spoof IP/country headers.
    pub trust_proxy: bool,
}

impl TrackdockConfig {
    pub fn from_env() -> TrackdockResult<Self> {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        Self::from_lookup(get)
    }

    pub fn from_lookup<F>(lookup: F) -> TrackdockResult<Self>
    where
        F: Fn(&str) -> Option<String>,
    {
        let bind_addr = lookup("TRACKDOCK_BIND").unwrap_or_else(|| "0.0.0.0:3000".to_string());
        let data_dir = PathBuf::from(lookup("TRACKDOCK_DATA_DIR").unwrap_or_else(|| "./data".to_string()));
        let mode = match lookup("TRACKDOCK_MODE").as_deref().unwrap_or("all") {
            "all" => RunMode::All,
            "ingest" => RunMode::Ingest,
            "worker" => RunMode::Worker,
            "api" => RunMode::Api,
            other => {
                return Err(TrackdockError::InvalidInput(format!(
                    "unsupported TRACKDOCK_MODE: {other}"
                )))
            }
        };

        let ingest_paths = lookup("TRACKDOCK_INGEST_PATHS")
            .unwrap_or_else(|| "/track,/e,/ingest".to_string())
            .split(',')
            .map(str::trim)
            .filter(|s| s.starts_with('/') && s.len() > 1)
            .map(ToOwned::to_owned)
            .collect::<Vec<_>>();

        let default_sqlite = format!("sqlite://{}", data_dir.join("trackdock.db").display());

        let meta = match lookup("DATABASE_URL") {
            None => MetaBackend::Sqlite(default_sqlite.clone()),
            Some(url) if url.starts_with("sqlite://") => MetaBackend::Sqlite(url),
            Some(url) if url.starts_with("postgres://") || url.starts_with("postgresql://") => {
                MetaBackend::Postgres(url)
            }
            Some(other) => {
                return Err(TrackdockError::InvalidInput(format!(
                    "unsupported DATABASE_URL scheme: {other}"
                )))
            }
        };

        let events = match lookup("EVENT_STORE_URL") {
            None => match &meta {
                MetaBackend::Sqlite(u) => EventBackend::Sqlite(u.clone()),
                MetaBackend::Postgres(u) => EventBackend::Postgres(u.clone()),
            },
            Some(url) if url.starts_with("sqlite://") => EventBackend::Sqlite(url),
            Some(url) if url.starts_with("postgres://") || url.starts_with("postgresql://") => {
                EventBackend::Postgres(url)
            }
            Some(url) if url.starts_with("clickhouse://") || url.starts_with("http://") || url.starts_with("https://") => {
                EventBackend::ClickHouse(url)
            }
            Some(other) => {
                return Err(TrackdockError::InvalidInput(format!(
                    "unsupported EVENT_STORE_URL scheme: {other}"
                )))
            }
        };

        let queue = match lookup("QUEUE_URL") {
            None => QueueBackend::InProcessWal,
            Some(url) if url.starts_with("nats://") => QueueBackend::Nats { url },
            Some(other) => {
                return Err(TrackdockError::InvalidInput(format!(
                    "unsupported QUEUE_URL scheme: {other}"
                )))
            }
        };

        let cache = match lookup("CACHE_URL") {
            None => CacheBackend::InProcessMoka,
            Some(url) if url.starts_with("redis://") || url.starts_with("rediss://") => {
                CacheBackend::Redis { url }
            }
            Some(other) => {
                return Err(TrackdockError::InvalidInput(format!(
                    "unsupported CACHE_URL scheme: {other}"
                )))
            }
        };

        let storage = match lookup("STORAGE_URL") {
            None => StorageBackend::LocalFs {
                root: data_dir.join("objects"),
            },
            Some(url) if url.starts_with("s3://") => StorageBackend::S3 { url },
            Some(other) => {
                return Err(TrackdockError::InvalidInput(format!(
                    "unsupported STORAGE_URL scheme: {other}"
                )))
            }
        };

        let parse_bool = |primary: &str, alias: Option<&str>, default: bool| -> bool {
            lookup(primary)
                .or_else(|| alias.and_then(&lookup))
                .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
                .unwrap_or(default)
        };

        let allow_registration = parse_bool("TRACKDOCK_ALLOW_REGISTRATION", Some("ALLOW_REGISTRATION"), true);
        let allow_invitation = parse_bool("TRACKDOCK_ALLOW_INVITATION", Some("ALLOW_INVITATION"), true);
        // Secure-by-default: require Owner setup / login before exposing dashboards.
        // Local dev can explicitly opt out with TRACKDOCK_REQUIRE_AUTH=false when 0 users exist.
        let require_auth = parse_bool("TRACKDOCK_REQUIRE_AUTH", None, true);
        let geoip_db_path = lookup("TRACKDOCK_GEOIP_DB").map(PathBuf::from);
        let trust_proxy = parse_bool("TRACKDOCK_TRUST_PROXY", None, false);

        Ok(Self {
            bind_addr,
            data_dir,
            mode,
            ingest_paths,
            meta,
            events,
            queue,
            cache,
            storage,
            allow_registration,
            allow_invitation,
            require_auth,
            geoip_db_path,
            trust_proxy,
        })
    }

    pub fn topology_summary(&self) -> TopologySummary {
        TopologySummary {
            meta: match &self.meta {
                MetaBackend::Sqlite(_) => "sqlite",
                MetaBackend::Postgres(_) => "postgres",
            },
            events: match &self.events {
                EventBackend::Sqlite(_) => "sqlite",
                EventBackend::Postgres(_) => "postgres",
                EventBackend::ClickHouse(_) => "clickhouse",
            },
            queue: "in_process_wal",
            mode: "all",
            realtime: if matches!(self.queue, QueueBackend::Nats { .. }) {
                "nats"
            } else {
                "local"
            },
            cache: match &self.cache {
                CacheBackend::InProcessMoka => "moka",
                CacheBackend::Redis { .. } => "redis",
            },
            storage: "event_store",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TopologySummary {
    pub meta: &'static str,
    pub events: &'static str,
    pub queue: &'static str,
    pub mode: &'static str,
    pub realtime: &'static str,
    pub cache: &'static str,
    pub storage: &'static str,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn defaults_to_l0_sqlite_zero_config() {
        let cfg = TrackdockConfig::from_lookup(|_| None).unwrap();
        let topo = cfg.topology_summary();
        assert_eq!(topo.meta, "sqlite");
        assert_eq!(topo.events, "sqlite");
        assert_eq!(topo.queue, "in_process_wal");
        assert_eq!(topo.cache, "moka");
        assert_eq!(topo.storage, "event_store");
        assert_eq!(cfg.ingest_paths, vec!["/track", "/e", "/ingest"]);
        assert!(cfg.require_auth, "auth must be enforced by default");
    }

    #[test]
    fn allows_explicit_opt_out_of_require_auth() {
        let map = HashMap::from([("TRACKDOCK_REQUIRE_AUTH", "false".to_string())]);
        let cfg = TrackdockConfig::from_lookup(|k| map.get(k).cloned()).unwrap();
        assert!(!cfg.require_auth);
    }

    #[test]
    fn reports_ingestion_independently_of_broadcast() {
        let cfg = TrackdockConfig::from_lookup(|k| {
            (k == "QUEUE_URL").then(|| "nats://localhost:4222".into())
        })
        .unwrap();
        assert_eq!(cfg.topology_summary().queue, "in_process_wal");
    }

    #[test]
    fn supports_orthogonal_sqlite_meta_plus_clickhouse_events() {
        let map = HashMap::from([(
            "EVENT_STORE_URL",
            "clickhouse://localhost:8123/trackdock".to_string(),
        )]);
        let cfg = TrackdockConfig::from_lookup(|k| map.get(k).cloned()).unwrap();
        let topo = cfg.topology_summary();
        assert_eq!(topo.meta, "sqlite");
        assert_eq!(topo.events, "clickhouse");
    }

    #[test]
    fn follows_postgres_when_event_store_url_is_omitted() {
        let map = HashMap::from([(
            "DATABASE_URL",
            "postgres://u:p@localhost:5432/trackdock".to_string(),
        )]);
        let cfg = TrackdockConfig::from_lookup(|k| map.get(k).cloned()).unwrap();
        let topo = cfg.topology_summary();
        assert_eq!(topo.meta, "postgres");
        assert_eq!(topo.events, "postgres");
    }
}
