use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;

use maxminddb::geoip2;
use tracing::{info, warn};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GeoLocation {
    pub country: String,
    pub region: String,
    pub city: String,
}

/// Offline MaxMind GeoIP2 (`.mmdb`) resolver.
/// Gracefully operates as a zero-overhead no-op when no `.mmdb` file is configured.
#[derive(Clone, Default)]
pub struct GeoIpResolver {
    reader: Option<Arc<maxminddb::Reader<Vec<u8>>>>,
}

impl GeoIpResolver {
    pub fn disabled() -> Self {
        Self { reader: None }
    }

    pub fn from_optional_path(path: Option<&Path>) -> Self {
        let Some(p) = path else {
            return Self::disabled();
        };
        match maxminddb::Reader::open_readfile(p) {
            Ok(reader) => {
                info!(path = %p.display(), "loaded offline MaxMind GeoIP database");
                Self {
                    reader: Some(Arc::new(reader)),
                }
            }
            Err(err) => {
                warn!(path = %p.display(), %err, "failed to load MaxMind GeoIP database; continuing without GeoIP enrichment");
                Self::disabled()
            }
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.reader.is_some()
    }

    pub fn lookup_asn(&self, ip: IpAddr) -> Option<String> {
        let (asn, provider) = self.lookup_network(ip)?;
        Some(format!("{asn} {provider}").trim_end().to_owned())
    }

    pub fn lookup_network(&self, ip: IpAddr) -> Option<(String, String)> {
        let record = self
            .reader
            .as_ref()?
            .lookup::<geoip2::Asn<'_>>(ip.to_canonical())
            .ok()?;
        let number = record.autonomous_system_number?;
        let organization = record.autonomous_system_organization.unwrap_or_default();
        Some((format!("AS{number}"), organization.trim().to_owned()))
    }

    pub fn lookup_str(&self, ip_raw: &str) -> GeoLocation {
        let Ok(ip) = ip_raw.trim().parse::<IpAddr>() else {
            return GeoLocation::default();
        };
        self.lookup_ip(ip)
    }

    pub fn lookup_ip(&self, ip: IpAddr) -> GeoLocation {
        let Some(ref reader) = self.reader else {
            return GeoLocation::default();
        };

        if let Ok(city_rec) = reader.lookup::<geoip2::City<'_>>(ip) {
            let country = city_rec
                .country
                .and_then(|c| c.iso_code)
                .unwrap_or_default()
                .to_string();
            let region = city_rec
                .subdivisions
                .and_then(|subs| subs.into_iter().next())
                .and_then(|s| s.names.and_then(|n| n.get("en").copied()))
                .unwrap_or_default()
                .to_string();
            let city = city_rec
                .city
                .and_then(|c| c.names.and_then(|n| n.get("en").copied()))
                .unwrap_or_default()
                .to_string();
            return GeoLocation {
                country,
                region,
                city,
            };
        }

        if let Ok(country_rec) = reader.lookup::<geoip2::Country<'_>>(ip) {
            let country = country_rec
                .country
                .and_then(|c| c.iso_code)
                .unwrap_or_default()
                .to_string();
            return GeoLocation {
                country,
                region: String::new(),
                city: String::new(),
            };
        }

        GeoLocation::default()
    }
}

/// Extracts the most trustworthy client IP from reverse-proxy headers:
/// `cf-connecting-ip` -> `x-real-ip` -> first entry of `x-forwarded-for`.
pub fn extract_client_ip<'a, F>(get_header: F) -> Option<String>
where
    F: Fn(&str) -> Option<&'a str>,
{
    for key in ["cf-connecting-ip", "x-real-ip"] {
        if let Some(val) = get_header(key).map(str::trim).filter(|s| !s.is_empty()) {
            if val.parse::<IpAddr>().is_ok() {
                return Some(val.to_string());
            }
        }
    }
    if let Some(xff) = get_header("x-forwarded-for") {
        for candidate in xff.split(',').map(str::trim) {
            if candidate.parse::<IpAddr>().is_ok() {
                return Some(candidate.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn extracts_client_ip_with_cloudflare_priority() {
        let headers = HashMap::from([
            ("cf-connecting-ip", "198.51.100.24"),
            ("x-forwarded-for", "203.0.113.9, 10.0.0.1"),
        ]);
        assert_eq!(
            extract_client_ip(|k| headers.get(k).copied()),
            Some("198.51.100.24".to_string())
        );
    }

    #[test]
    fn falls_back_to_first_valid_xff_ipv6() {
        let headers = HashMap::from([("x-forwarded-for", "invalid, 2001:db8::42, 10.0.0.2")]);
        assert_eq!(
            extract_client_ip(|k| headers.get(k).copied()),
            Some("2001:db8::42".to_string())
        );
    }

    #[test]
    fn disabled_geoip_resolver_returns_empty_location() {
        let resolver = GeoIpResolver::disabled();
        assert!(!resolver.is_enabled());
        assert_eq!(resolver.lookup_str("198.51.100.24"), GeoLocation::default());
    }
}
