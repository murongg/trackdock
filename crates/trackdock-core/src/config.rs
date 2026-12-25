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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthProviderConfig {
    pub client_id: String,
    pub client_secret: String,
    pub redirect_uri: Option<String>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub userinfo_url: Option<String>,
    pub emails_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OidcProviderConfig {
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
    pub display_name: String,
    pub scopes: String,
    pub redirect_uri: Option<String>,
    pub trust_unverified_email: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OAuthConfig {
    pub public_url: Option<String>,
    pub google: Option<OAuthProviderConfig>,
    pub github: Option<OAuthProviderConfig>,
    pub oidc: Option<OidcProviderConfig>,
    /// Optional dedicated Google OAuth credentials for Search Console (falls back to `google`).
    pub gsc: Option<OAuthProviderConfig>,
    /// Optional Google Search Console API base URL override (defaults to `https://www.googleapis.com`).
    pub gsc_api_base_url: Option<String>,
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
    pub asn_db_path: Option<PathBuf>,
    pub verify_crawlers: bool,
    /// When true, trust reverse-proxy headers (`cf-connecting-ip`, `x-forwarded-for`, `cf-ipcountry`).
    /// Leave false for direct internet exposure so clients cannot spoof IP/country headers.
    pub trust_proxy: bool,
    /// When true (default), drop known bot/crawler User-Agents on Web/App event ingest to align
    /// visitor/pageview counts with OpenPanel. Dedicated `/v1/ingest/crawlers` GEO tracking is unaffected.
    pub ignore_bots: bool,
    /// Optional OAuth2 / OIDC social & SSO login providers (Google, GitHub, generic OIDC).
    pub oauth: OAuthConfig,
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
        let ignore_bots = parse_bool("TRACKDOCK_IGNORE_BOTS", None, true);

        let get_alias = |primary: &str, alias: Option<&str>| -> Option<String> {
            lookup(primary)
                .or_else(|| alias.and_then(&lookup))
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };

        let public_url = get_alias("TRACKDOCK_PUBLIC_URL", Some("DASHBOARD_URL"))
            .map(|u| u.trim_end_matches('/').to_string());
        if let Some(ref url) = public_url {
            if !url.starts_with("http://") && !url.starts_with("https://") {
                return Err(TrackdockError::InvalidInput(
                    "TRACKDOCK_PUBLIC_URL must start with http:// or https://".into(),
                ));
            }
        }

        let parse_oauth_provider = |name: &str,
                                    id_key: &str,
                                    id_alias: &str,
                                    sec_key: &str,
                                    sec_alias: &str,
                                    redir_key: &str,
                                    redir_alias: &str,
                                    auth_key: &str,
                                    token_key: &str,
                                    userinfo_key: &str,
                                    emails_key: Option<&str>|
         -> TrackdockResult<Option<OAuthProviderConfig>> {
            let client_id = get_alias(id_key, Some(id_alias));
            let client_secret = get_alias(sec_key, Some(sec_alias));
            match (client_id, client_secret) {
                (None, None) => Ok(None),
                (Some(client_id), Some(client_secret)) => Ok(Some(OAuthProviderConfig {
                    client_id,
                    client_secret,
                    redirect_uri: get_alias(redir_key, Some(redir_alias)),
                    auth_url: lookup(auth_key),
                    token_url: lookup(token_key),
                    userinfo_url: lookup(userinfo_key),
                    emails_url: emails_key.and_then(&lookup),
                })),
                _ => Err(TrackdockError::InvalidInput(format!(
                    "{name} OAuth requires both {id_key} and {sec_key}"
                ))),
            }
        };

        let google = parse_oauth_provider(
            "Google",
            "TRACKDOCK_OAUTH_GOOGLE_CLIENT_ID",
            "GOOGLE_CLIENT_ID",
            "TRACKDOCK_OAUTH_GOOGLE_CLIENT_SECRET",
            "GOOGLE_CLIENT_SECRET",
            "TRACKDOCK_OAUTH_GOOGLE_REDIRECT_URI",
            "GOOGLE_REDIRECT_URI",
            "TRACKDOCK_OAUTH_GOOGLE_AUTH_URL",
            "TRACKDOCK_OAUTH_GOOGLE_TOKEN_URL",
            "TRACKDOCK_OAUTH_GOOGLE_USERINFO_URL",
            None,
        )?;
        let github = parse_oauth_provider(
            "GitHub",
            "TRACKDOCK_OAUTH_GITHUB_CLIENT_ID",
            "GITHUB_CLIENT_ID",
            "TRACKDOCK_OAUTH_GITHUB_CLIENT_SECRET",
            "GITHUB_CLIENT_SECRET",
            "TRACKDOCK_OAUTH_GITHUB_REDIRECT_URI",
            "GITHUB_REDIRECT_URI",
            "TRACKDOCK_OAUTH_GITHUB_AUTH_URL",
            "TRACKDOCK_OAUTH_GITHUB_TOKEN_URL",
            "TRACKDOCK_OAUTH_GITHUB_USERINFO_URL",
            Some("TRACKDOCK_OAUTH_GITHUB_EMAILS_URL"),
        )?;

        let gsc = parse_oauth_provider(
            "Google Search Console",
            "TRACKDOCK_GSC_CLIENT_ID",
            "GSC_CLIENT_ID",
            "TRACKDOCK_GSC_CLIENT_SECRET",
            "GSC_CLIENT_SECRET",
            "TRACKDOCK_GSC_REDIRECT_URI",
            "GSC_REDIRECT_URI",
            "TRACKDOCK_GSC_AUTH_URL",
            "TRACKDOCK_GSC_TOKEN_URL",
            "TRACKDOCK_GSC_USERINFO_URL",
            None,
        )?;
        let gsc_api_base_url = lookup("TRACKDOCK_GSC_API_BASE_URL")
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty());

        let oidc_issuer = lookup("TRACKDOCK_OIDC_ISSUER").map(|u| u.trim_end_matches('/').to_string());
        let oidc_id = lookup("TRACKDOCK_OIDC_CLIENT_ID");
        let oidc_secret = lookup("TRACKDOCK_OIDC_CLIENT_SECRET");
        let oidc = match (oidc_issuer, oidc_id, oidc_secret) {
            (None, None, None) => None,
            (Some(issuer), Some(client_id), Some(client_secret)) => {
                if !issuer.starts_with("http://") && !issuer.starts_with("https://") {
                    return Err(TrackdockError::InvalidInput(
                        "TRACKDOCK_OIDC_ISSUER must start with http:// or https://".into(),
                    ));
                }
                Some(OidcProviderConfig {
                    issuer,
                    client_id,
                    client_secret,
                    display_name: lookup("TRACKDOCK_OIDC_DISPLAY_NAME")
                        .unwrap_or_else(|| "SSO".to_string()),
                    scopes: lookup("TRACKDOCK_OIDC_SCOPES")
                        .unwrap_or_else(|| "openid email profile".to_string()),
                    redirect_uri: lookup("TRACKDOCK_OIDC_REDIRECT_URI"),
                    trust_unverified_email: parse_bool("TRACKDOCK_OIDC_TRUST_EMAIL", None, false),
                })
            }
            _ => {
                return Err(TrackdockError::InvalidInput(
                    "Generic OIDC requires TRACKDOCK_OIDC_ISSUER, TRACKDOCK_OIDC_CLIENT_ID, and TRACKDOCK_OIDC_CLIENT_SECRET".into(),
                ));
            }
        };

        let oauth = OAuthConfig {
            public_url,
            google,
            github,
            oidc,
            gsc,
            gsc_api_base_url,
        };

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
            asn_db_path: lookup("TRACKDOCK_ASN_DB").map(PathBuf::from),
            verify_crawlers: parse_bool("TRACKDOCK_VERIFY_CRAWLERS", None, false),
            trust_proxy,
            ignore_bots,
            oauth,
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
        assert!(cfg.ignore_bots, "bot traffic must be filtered by default");
    }

    #[test]
    fn allows_explicit_opt_out_of_require_auth() {
        let map = HashMap::from([
            ("TRACKDOCK_REQUIRE_AUTH", "false".to_string()),
            ("TRACKDOCK_IGNORE_BOTS", "false".to_string()),
        ]);
        let cfg = TrackdockConfig::from_lookup(|k| map.get(k).cloned()).unwrap();
        assert!(!cfg.require_auth);
        assert!(!cfg.ignore_bots);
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

    #[test]
    fn parses_oauth_providers_with_openpanel_aliases_and_oidc() {
        let map = HashMap::from([
            ("DASHBOARD_URL", "https://analytics.example.test/".to_string()),
            ("GOOGLE_CLIENT_ID", "g_cid".to_string()),
            ("GOOGLE_CLIENT_SECRET", "g_sec".to_string()),
            ("TRACKDOCK_OAUTH_GITHUB_CLIENT_ID", "gh_cid".to_string()),
            ("TRACKDOCK_OAUTH_GITHUB_CLIENT_SECRET", "gh_sec".to_string()),
            ("TRACKDOCK_OIDC_ISSUER", "https://sso.example.test/realms/main/".to_string()),
            ("TRACKDOCK_OIDC_CLIENT_ID", "oidc_cid".to_string()),
            ("TRACKDOCK_OIDC_CLIENT_SECRET", "oidc_sec".to_string()),
            ("TRACKDOCK_OIDC_DISPLAY_NAME", "Authentik".to_string()),
        ]);
        let cfg = TrackdockConfig::from_lookup(|k| map.get(k).cloned()).unwrap();
        assert_eq!(cfg.oauth.public_url.as_deref(), Some("https://analytics.example.test"));
        assert_eq!(cfg.oauth.google.as_ref().unwrap().client_id, "g_cid");
        assert_eq!(cfg.oauth.github.as_ref().unwrap().client_id, "gh_cid");
        let oidc = cfg.oauth.oidc.as_ref().unwrap();
        assert_eq!(oidc.issuer, "https://sso.example.test/realms/main");
        assert_eq!(oidc.display_name, "Authentik");
        assert!(!oidc.trust_unverified_email);
    }

    #[test]
    fn rejects_partial_oauth_or_invalid_oidc_issuer() {
        let partial = HashMap::from([("GOOGLE_CLIENT_ID", "only_id".to_string())]);
        assert!(TrackdockConfig::from_lookup(|k| partial.get(k).cloned()).is_err());

        let bad_oidc = HashMap::from([
            ("TRACKDOCK_OIDC_ISSUER", "ftp://invalid.example.test".to_string()),
            ("TRACKDOCK_OIDC_CLIENT_ID", "cid".to_string()),
            ("TRACKDOCK_OIDC_CLIENT_SECRET", "sec".to_string()),
        ]);
        assert!(TrackdockConfig::from_lookup(|k| bad_oidc.get(k).cloned()).is_err());
    }
}
