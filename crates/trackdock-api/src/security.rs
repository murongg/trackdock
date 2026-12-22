use crate::{resolve_admin_project, ApiError, AppState};
use axum::{
    extract::{ConnectInfo, State},
    http::{Extensions, HeaderMap},
    Json,
};
use ipnet::IpNet;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
};
use trackdock_core::{ClientRecord, ProjectRecord, TrackdockError};
use uuid::Uuid;

#[derive(Default, Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Limits {
    requests: u32,
    events: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    domains: Vec<String>,
    #[serde(deserialize_with = "networks")]
    excluded_ips: Vec<IpNet>,
    #[serde(skip)]
    sensitive_keys: std::collections::HashSet<String>,
    sensitive_fields: Vec<String>,
    project: Limits,
    ip: Limits,
    key: Limits,
}

impl Default for Policy {
    fn default() -> Self {
        let fields = "password passwd pwd secret client_secret api_key authorization cookie token \
                      access_token refresh_token id_token card_number credit_card credit_card_number cvv cvc";
        Self {
            domains: vec![],
            excluded_ips: vec![],
            sensitive_keys: Default::default(),
            sensitive_fields: fields.split_whitespace().map(str::to_owned).collect(),
            project: Limits::default(),
            ip: Limits::default(),
            key: Limits::default(),
        }
    }
}

fn invalid(message: &str) -> ApiError {
    TrackdockError::InvalidInput(message.into()).into()
}

pub fn validate_origins(origins: &[String]) -> Result<(), ApiError> {
    if origins.len() > 128 {
        return Err(invalid("too many origins"));
    }
    for origin in origins {
        if origin == "*" && origins.len() == 1 {
            continue;
        }
        let url = Url::parse(origin).map_err(|_| invalid("invalid origin"))?;
        if !matches!(url.scheme(), "http" | "https")
            || origin.contains('*')
            || origin.trim_end_matches('/') != url.origin().ascii_serialization()
        {
            return Err(invalid("expected HTTP(S) origin without path"));
        }
    }
    Ok(())
}

pub async fn get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Policy>, ApiError> {
    let project = resolve_admin_project(&state, &headers).await?;
    Ok(Json(Policy::load(&state, project).await?.0))
}

fn networks<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<IpNet>, D::Error> {
    Vec::<String>::deserialize(d)?
        .iter()
        .map(|s| {
            s.parse::<IpNet>()
                .or_else(|_| s.parse::<IpAddr>().map(IpNet::from))
                .map_err(serde::de::Error::custom)
        })
        .collect()
}

pub async fn save(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Policy>, ApiError> {
    let project = resolve_admin_project(&state, &headers).await?;
    let mut p: Policy = serde_json::from_value(body).map_err(|e| invalid(&e.to_string()))?;
    if p.domains.len() > 128 || p.excluded_ips.len() > 128 || p.sensitive_fields.len() > 128 {
        return Err(invalid("maximum 128 values per list"));
    }
    for host in &mut p.domains {
        host.make_ascii_lowercase();
        if host.len() > 253
            || host.split('.').any(|s| {
                s.is_empty()
                    || s.len() > 63
                    || s.starts_with('-')
                    || s.ends_with('-')
                    || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err(invalid(
                "expected exact host names without scheme, path or port",
            ));
        }
    }
    if p.sensitive_fields
        .iter()
        .any(|s| s.len() > 64 || normalized(s).is_empty())
    {
        return Err(invalid("invalid sensitive field"));
    }
    state
        .meta
        .set_security(project, serde_json::json!(p))
        .await?;
    Ok(Json(p))
}

fn normalized(s: &str) -> String {
    s.replace(['_', '-', ' '], "").to_ascii_lowercase()
}

impl Policy {
    async fn load(state: &AppState, project: Uuid) -> Result<(Self, ProjectRecord), ApiError> {
        let mut row = state
            .meta
            .get_project(project)
            .await?
            .ok_or_else(|| TrackdockError::NotFound("project not found".into()))?;
        let mut policy = match row.security.take() {
            Some(value) => serde_json::from_value(value)
                .map_err(|_| TrackdockError::Storage("invalid project security settings".into()))?,
            None => Self::default(),
        };
        policy.compile();
        Ok((policy, row))
    }

    pub fn page(
        &self,
        path: Option<&str>,
        origin: Option<&str>,
        headers: &HeaderMap,
    ) -> Result<(), ApiError> {
        if self.domains.is_empty() {
            return Ok(());
        }
        let absolute = path.map(str::trim).filter(|s| {
            s.starts_with("//")
                || s.split_once(":").is_some_and(|(scheme, _)| {
                    scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
                })
        });
        let Some(value) = absolute
            .or_else(|| origin.filter(|s| !s.is_empty()))
            .or_else(|| headers.get("origin")?.to_str().ok())
        else {
            return Ok(());
        };
        let url = if value.starts_with("//") {
            Url::parse(&format!("https:{value}"))
        } else {
            Url::parse(value)
        };
        if url.is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.host_str()
                    .is_some_and(|h| self.domains.iter().any(|d| d == h))
        }) {
            return Ok(());
        }
        Err(TrackdockError::Unauthorized("page domain is not allowed".into()).into())
    }

    fn compile(&mut self) {
        self.sensitive_keys = self
            .sensitive_fields
            .iter()
            .map(|s| normalized(s))
            .collect();
    }

    pub fn sensitive(&self, key: &str) -> bool {
        self.sensitive_keys.contains(&normalized(key))
    }

    pub fn scrub(&self, value: &mut Value) {
        match value {
            Value::Object(map) => map.retain(|key, v| {
                if self.sensitive(key) {
                    return false;
                }
                self.scrub(v);
                true
            }),
            Value::Array(items) => items.iter_mut().for_each(|v| self.scrub(v)),
            _ => {}
        }
    }
}

#[derive(Clone, Copy, Hash, Eq, PartialEq)]
enum Scope {
    Project,
    Ip(IpAddr),
    Key(Uuid),
}
type Bucket = (Uuid, Scope);
const MAX_BUCKETS_PER_PROJECT: usize = 10_000;
const MAX_TOTAL_BUCKETS: usize = 250_000;

#[derive(Default)]
struct Window {
    minute: i64,
    counts: HashMap<Bucket, Limits>,
    per_project: HashMap<Uuid, usize>,
}

impl Window {
    fn charge(
        &mut self,
        minute: i64,
        buckets: &[(Bucket, u32)],
        n: u32,
        events: bool,
    ) -> Result<(), ApiError> {
        self.charge_with_caps(minute, buckets, n, events, MAX_BUCKETS_PER_PROJECT, MAX_TOTAL_BUCKETS)
    }

    fn charge_with_caps(
        &mut self,
        minute: i64,
        buckets: &[(Bucket, u32)],
        n: u32,
        events: bool,
        max_per_project: usize,
        max_total: usize,
    ) -> Result<(), ApiError> {
        if self.minute != minute {
            self.counts.clear();
            self.per_project.clear();
            self.minute = minute;
        }
        // Check all scopes before charging any. Bound per-project memory so IP churn on one
        // tenant cannot exhaust the rate-limiter table and starve unrelated projects.
        for (bucket, max) in buckets {
            if *max == 0 {
                continue;
            }
            let current = self.counts.get(bucket);
            if current.is_none() {
                let project_used = self.per_project.get(&bucket.0).copied().unwrap_or(0);
                if project_used >= max_per_project || self.counts.len() >= max_total {
                    return Err(TrackdockError::RateLimited.into());
                }
            }
            let used = current.map_or(0, |c| if events { c.events } else { c.requests });
            if n > max.saturating_sub(used) {
                return Err(TrackdockError::RateLimited.into());
            }
        }
        for (bucket, max) in buckets {
            if *max == 0 {
                continue;
            }
            let is_new = !self.counts.contains_key(bucket);
            let counter = self.counts.entry(*bucket).or_default();
            if is_new {
                *self.per_project.entry(bucket.0).or_default() += 1;
            }
            if events {
                counter.events += n;
            } else {
                counter.requests += n;
            }
        }
        Ok(())
    }
}

#[derive(Clone, Default)]
pub struct Limiter(Arc<Mutex<Window>>);

pub struct Admission {
    pub policy: Policy,
    /// Attribution IP used for cookieless `device_id`, GeoIP, ASN, and `excluded_ips`.
    pub ip: IpAddr,
    /// Edge IP trusted for rate limiting so forwarded client headers cannot bypass `ip` limits.
    pub rate_limit_ip: IpAddr,
    /// True only when edge country headers (`cf-ipcountry`, `x-vercel-ip-country`) belong to the
    /// attributed visitor rather than an upstream customer proxy server.
    pub trust_cf_country: bool,
    pub project_type: trackdock_core::ProjectType,
    pub project_domain: String,
    limiter: Limiter,
    project: Uuid,
    key: Uuid,
}

impl Admission {
    pub async fn begin(
        state: &AppState,
        headers: &HeaderMap,
        extensions: &Extensions,
        client: &ClientRecord,
    ) -> Result<Option<Self>, ApiError> {
        let (policy, project) = Policy::load(state, client.project_id).await?;
        crate::enforce_cors_origin(headers, &client.cors_origins, &project.cors_origins)?;
        let peer = extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip());
        // Keep IP extraction aligned with Geo/country header trust policy: honor forwarded headers
        // when TRACKDOCK_TRUST_PROXY=true or in in-process test requests with no TCP socket peer.
        let trust_headers = state.config.trust_proxy || peer.is_none();
        let header_lookup = |k: &str| headers.get(k)?.to_str().ok();
        let attribution = if trust_headers {
            trackdock_ingest::extract_attribution_ip(header_lookup)
        } else {
            None
        };
        let edge_ip = if trust_headers {
            trackdock_ingest::extract_trusted_edge_ip(header_lookup)
        } else {
            None
        };
        let ip = attribution
            .map(|a| a.ip)
            .or(peer)
            .unwrap_or(IpAddr::from([0; 4]))
            .to_canonical();
        let rate_limit_ip = edge_ip
            .or(peer)
            .unwrap_or(IpAddr::from([0; 4]))
            .to_canonical();
        // When an upstream customer proxy forwards `trackdock-client-ip` / `openpanel-client-ip`
        // through Cloudflare orange cloud, `cf-ipcountry` reflects the proxy host, not the visitor.
        let trust_cf_country =
            trust_headers && !attribution.is_some_and(|a| a.from_forwarded_client_header);
        if policy.excluded_ips.iter().any(|net| net.contains(&ip)) {
            return Ok(None);
        }
        let admission = Self {
            policy,
            ip,
            rate_limit_ip,
            trust_cf_country,
            project_type: project.project_type,
            project_domain: project.domain,
            project: client.project_id,
            key: client.id,
            limiter: extensions
                .get::<Limiter>()
                .expect("router installs limiter")
                .clone(),
        };
        admission.charge(1, false)?;
        Ok(Some(admission))
    }

    pub fn events(&self, count: usize) -> Result<(), ApiError> {
        self.charge(count as u32, true)
    }

    fn charge(&self, n: u32, events: bool) -> Result<(), ApiError> {
        let p = &self.policy;
        let buckets = [
            (Scope::Project, p.project),
            (Scope::Ip(self.rate_limit_ip), p.ip),
            (Scope::Key(self.key), p.key),
        ]
        .map(|(scope, limits)| {
            (
                (self.project, scope),
                if events {
                    limits.events
                } else {
                    limits.requests
                },
            )
        });
        if buckets.iter().all(|(_, limit)| *limit == 0) {
            return Ok(());
        }
        let mut window = self
            .limiter
            .0
            .lock()
            .map_err(|_| TrackdockError::Internal("limit unavailable".into()))?;
        window.charge(chrono::Utc::now().timestamp() / 60, &buckets, n, events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn removes_nested_sensitive_properties() {
        let mut policy = Policy::default();
        policy.compile();
        let mut props =
            json!({"Password":"x","items":[{"accessToken":"x", "card_number":"x", "count":2}]});
        policy.scrub(&mut props);
        assert_eq!(props, json!({"items":[{"count":2}]}));
    }

    #[test]
    fn domains_use_exact_hosts_and_fallback_to_header() {
        let p = Policy {
            domains: vec!["app.example.test".into()],
            ..Policy::default()
        };
        let mut headers = HeaderMap::new();
        headers.insert("origin", "https://other.example.test".parse().unwrap());
        assert!(p.page(Some("/"), None, &headers).is_err());
        assert!(p
            .page(Some("https://APP.example.test:3000/x"), None, &headers)
            .is_ok());
        assert!(p
            .page(None, Some("https://app.example.test"), &headers)
            .is_ok());
        assert!(p
            .page(Some("//other.example.test"), None, &HeaderMap::new())
            .is_err());
    }

    #[test]
    fn limits_are_isolated_and_reset_each_minute() {
        let mut window = Window::default();
        let a = (Uuid::now_v7(), Scope::Ip("192.0.2.1".parse().unwrap()));
        let b = (Uuid::now_v7(), a.1);
        assert!(window.charge(10, &[(a, 1), (b, 2)], 1, false).is_ok());
        assert!(window.charge(10, &[(b, 2), (a, 1)], 1, false).is_err());
        assert!(window.charge(10, &[(b, 2)], 1, false).is_ok());
        assert!(window.charge(11, &[(a, 1)], 1, false).is_ok());
    }

    #[test]
    fn per_project_bucket_cap_isolates_noisy_tenants() {
        let mut window = Window::default();
        let noisy = Uuid::now_v7();
        let innocent = Uuid::now_v7();
        let ip1 = Scope::Ip("192.0.2.1".parse().unwrap());
        let ip2 = Scope::Ip("192.0.2.2".parse().unwrap());
        let ip3 = Scope::Ip("192.0.2.3".parse().unwrap());
        assert!(window.charge_with_caps(10, &[((noisy, ip1), 5)], 1, false, 2, 10).is_ok());
        assert!(window.charge_with_caps(10, &[((noisy, ip2), 5)], 1, false, 2, 10).is_ok());
        // Noisy tenant hits its own per-project cap on a 3rd distinct IP
        assert!(window.charge_with_caps(10, &[((noisy, ip3), 5)], 1, false, 2, 10).is_err());
        // Unrelated project remains unaffected
        assert!(window.charge_with_caps(10, &[((innocent, ip3), 5)], 1, false, 2, 10).is_ok());
    }
}
