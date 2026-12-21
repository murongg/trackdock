use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use ipnet::IpNet;
use serde::Deserialize;
use trackdock_core::CrawlerVerification;

const MAX_RANGE_AGE: Duration = Duration::from_secs(48 * 3600);

#[derive(Clone, Default)]
pub struct CrawlerRanges(Arc<RwLock<HashMap<&'static str, Snapshot>>>);

struct Snapshot {
    updated: Instant,
    networks: Arc<[IpNet]>,
}

#[derive(Deserialize)]
struct Feed {
    prefixes: Vec<Prefix>,
}

// Struct (not externally-tagged enum) so future extra metadata keys on official
// bot feed entries (e.g. `service` or `region`) never break range refreshes.
#[derive(Deserialize)]
struct Prefix {
    #[serde(rename = "ipv4Prefix")]
    ipv4: Option<String>,
    #[serde(rename = "ipv6Prefix")]
    ipv6: Option<String>,
}

impl CrawlerRanges {
    pub fn update(&self, bots: &[&'static str], json: &[u8]) -> Result<(), &'static str> {
        let feed: Feed = serde_json::from_slice(json).map_err(|_| "invalid crawler feed")?;
        if feed.prefixes.is_empty() {
            return Err("empty crawler feed");
        }
        let mut networks = Vec::with_capacity(feed.prefixes.len());
        for prefix in feed.prefixes {
            let net = match (prefix.ipv4, prefix.ipv6) {
                (Some(s), None) => IpNet::V4(s.parse().map_err(|_| "invalid IPv4 range")?),
                (None, Some(s)) => IpNet::V6(s.parse().map_err(|_| "invalid IPv6 range")?),
                _ => return Err("invalid crawler network"),
            };
            if net.prefix_len() == 0 || net.addr() != net.network() {
                return Err("invalid crawler network");
            }
            networks.push(net);
        }
        // Publish only complete feeds so a broken refresh cannot turn legitimate hits into mismatches.
        let networks: Arc<[IpNet]> = networks.into();
        let mut ranges = self.0.write().unwrap();
        for &bot in bots {
            ranges.insert(
                bot,
                Snapshot {
                    updated: Instant::now(),
                    networks: networks.clone(),
                },
            );
        }
        Ok(())
    }

    pub fn verify(&self, bot: &str, user_agent: &str, ip: IpAddr) -> CrawlerVerification {
        // Classification uses substring matches. Verification requires a complete product token.
        if !user_agent.split([' ', '\t', '(', ')', ';']).any(|token| {
            token
                .split('/')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case(bot))
        }) {
            return CrawlerVerification::Unverified;
        }
        let ranges = self.0.read().unwrap();
        let Some(snapshot) = ranges
            .get(bot)
            .filter(|r| r.updated.elapsed() < MAX_RANGE_AGE)
        else {
            return CrawlerVerification::Unverified;
        };
        let ip = ip.to_canonical();
        if snapshot.networks.iter().any(|net| net.contains(&ip)) {
            CrawlerVerification::Verified
        } else {
            CrawlerVerification::Suspected
        }
    }
}

#[cfg(test)]
mod verification_tests {
    use super::*;
    use trackdock_core::CrawlerVerification::*;

    #[test]
    fn invalid_refresh_does_not_replace_ranges_and_expired_ranges_cannot_verify() {
        let ranges = CrawlerRanges::default();
        let bot = "GPTBot";
        let ip = "::ffff:192.0.2.8".parse().unwrap();
        ranges
            .update(
                &[bot],
                br#"{"prefixes":[{"ipv4Prefix":"192.0.2.0/24","service":"openai"}]}"#,
            )
            .unwrap();
        for bad in [
            r#"{"prefixes":[]}"#,
            r#"{"prefixes":[{}]}"#,
            r#"{"prefixes":[{"ipv4Prefix":"192.0.2.0/24","ipv6Prefix":"2001:db8::/32"}]}"#,
            r#"{"prefixes":[{"ipv4Prefix":"0.0.0.0/0"}]}"#,
            r#"{"prefixes":[{"ipv6Prefix":"invalid"}]}"#,
        ] {
            assert!(ranges.update(&[bot], bad.as_bytes()).is_err());
        }
        assert_eq!(ranges.verify(bot, "GPTBot/1.0", ip), Verified);
        assert_eq!(
            ranges.verify("ChatGPT-User", "ChatGPT-User/1.0", ip),
            Unverified
        );
        ranges.0.write().unwrap().get_mut(bot).unwrap().updated -= MAX_RANGE_AGE;
        assert_eq!(ranges.verify(bot, "GPTBot/1.0", ip), Unverified);
    }
}
