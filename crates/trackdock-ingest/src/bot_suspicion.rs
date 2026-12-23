use std::collections::HashSet;

use serde_json::Value;

/// Server-authoritative event property key marking suspected automated/datacenter bot traffic.
pub const BOT_PROP_KEY: &str = "__bot";
/// Server-authoritative event property key storing comma-joined suspicion signals.
pub const BOT_REASONS_PROP_KEY: &str = "__bot_reasons";
/// Require at least two distinct signal categories (`datacenter_ip` + `header`) before flagging
/// an event as a suspected bot so legitimate VPN users or older browsers are never mislabeled.
pub const BOT_CATEGORY_THRESHOLD: usize = 2;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotSuspicion {
    pub reasons: Vec<String>,
    pub is_suspected_bot: bool,
}

impl BotSuspicion {
    pub fn reasons_csv(&self) -> String {
        self.reasons.join(",")
    }
}

/// Removes client-supplied `__bot` / `__bot_reasons` keys so these verdicts remain strictly
/// server-authoritative.
pub fn strip_bot_properties(props: &mut Value) {
    if let Some(map) = props.as_object_mut() {
        map.remove(BOT_PROP_KEY);
        map.remove(BOT_REASONS_PROP_KEY);
    }
}

/// Applies authoritative bot suspicion properties onto an event's JSON property map.
pub fn apply_bot_suspicion(props: &mut Value, suspicion: &BotSuspicion) {
    strip_bot_properties(props);
    if suspicion.reasons.is_empty() {
        return;
    }
    if let Some(map) = props.as_object_mut() {
        map.insert(
            BOT_REASONS_PROP_KEY.to_string(),
            Value::String(suspicion.reasons_csv()),
        );
        if suspicion.is_suspected_bot {
            map.insert(BOT_PROP_KEY.to_string(), Value::String("1".to_string()));
        }
    }
}

const HOSTING_ASNS: &[&str] = &[
    // Alibaba Cloud
    "AS45102", "AS37963", "AS45103", "AS45104", "AS24429",
    // Tencent Cloud
    "AS45090", "AS132203", "AS132591", "AS133478",
    // Huawei Cloud
    "AS136907", "AS55990", "AS131444",
    // AWS
    "AS16509", "AS14618", "AS8987",
    // Google Cloud
    "AS15169", "AS396982",
    // Microsoft Azure
    "AS8075",
    // Major VPS / Hosting / Proxy datacenters
    "AS14061", // DigitalOcean
    "AS24940", // Hetzner
    "AS16276", // OVH
    "AS63949", // Linode / Akamai Connected Cloud
    "AS20473", // Vultr / Choopa
    "AS31898", // Oracle Cloud
    "AS13335", // Cloudflare
    "AS12876", // Scaleway
    "AS51167", // Contabo
    "AS212238", // Datacamp
    "AS9009",  // M247
    "AS199524", // G-Core
    "AS60781", // LeaseWeb
];

const HOSTING_ORG_KEYWORDS: &[&str] = &[
    "alibaba",
    "aliyun",
    "tencent",
    "huawei cloud",
    "huawei clouds",
    "amazon.com",
    "amazon data services",
    "amazon technologies",
    "google cloud",
    "google llc",
    "microsoft corporation",
    "digitalocean",
    "hetzner",
    "ovh",
    "linode",
    "vultr",
    "choopa",
    "constant company",
    "oracle corporation",
    "oracle cloud",
    "cloudflare",
    "datacamp",
    "packethub",
    "clouvider",
    "g-core",
    "leaseweb",
    "contabo",
    "scaleway",
    "upcloud",
    "kamatera",
    "kirino",
    "m247",
];

/// Returns true when the offline ASN/network organization belongs to a cloud/hosting datacenter.
pub fn is_hosting_network(asn: &str, provider: &str) -> bool {
    let asn_upper = asn.trim().to_ascii_uppercase();
    if !asn_upper.is_empty() && HOSTING_ASNS.contains(&asn_upper.as_str()) {
        return true;
    }
    let org = provider.trim().to_ascii_lowercase();
    if org.is_empty() {
        return false;
    }
    HOSTING_ORG_KEYWORDS.iter().any(|kw| org.contains(kw))
}

fn is_blink_chromium(ua: &str) -> bool {
    // Desktop/Android Blink Chromium always sends `sec-ch-ua` on fetch/XHR.
    // iOS browsers (CriOS, EdgiOS, etc.) run WebKit and omit `sec-ch-ua`, as do Firefox/Safari.
    let is_ios_webkit = ua.contains("crios")
        || ua.contains("edgios")
        || ua.contains("opios")
        || ua.contains("fxios")
        || ua.contains("iphone")
        || ua.contains("ipad")
        || ua.contains("ipod");
    if is_ios_webkit {
        return false;
    }
    ua.contains("chrome/")
        || ua.contains("chromium/")
        || ua.contains("edg/")
        || ua.contains("opr/")
}

/// Detects browser request-header consistency anomalies (all belong to the `header` category).
pub fn detect_header_anomalies<'a, F>(get_header: F) -> Vec<&'static str>
where
    F: Fn(&str) -> Option<&'a str>,
{
    let ua_raw = get_header("user-agent").unwrap_or("").trim();
    if !ua_raw.contains("Mozilla/") {
        return Vec::new();
    }
    let ua = ua_raw.to_ascii_lowercase();
    let has = |key: &str| get_header(key).is_some_and(|v| !v.trim().is_empty());

    let mut reasons = Vec::new();

    if is_blink_chromium(&ua) && !has("sec-ch-ua") {
        reasons.push("header:missing_sec_ch_ua");
    }
    if !(has("sec-fetch-mode") || has("sec-fetch-site")) {
        reasons.push("header:missing_sec_fetch");
    }
    if !has("accept-language") {
        reasons.push("header:missing_accept_language");
    }

    reasons
}

/// Evaluates multi-category bot suspicion for a browser/mobile event without client signals.
///
/// Multiple anomalies within the same category (`header`) count only once, so an event is flagged
/// (`is_suspected_bot = true`) only when at least two distinct signal categories fire.
pub fn evaluate_bot_suspicion<'a, F>(asn: &str, provider: &str, get_header: F) -> BotSuspicion
where
    F: Fn(&str) -> Option<&'a str>,
{
    evaluate_bot_suspicion_with_signals(asn, provider, get_header, &[])
}

/// Evaluates server-side (datacenter ASN + header anomalies) and allowlisted client-side
/// automation/headless signals (`webdriver`, `headless_ua`, `automation_global`, `zero_outer_window`).
///
/// Deterministic WebDriver/headless runtime signals (`webdriver`, `headless_ua`, `automation_global`)
/// are high-confidence automation indicators that flag `is_suspected_bot = true` even behind
/// residential proxies; `zero_outer_window` acts as a supporting `client` category signal that must
/// combine with another category (`datacenter_ip` or `header`) to reach `BOT_CATEGORY_THRESHOLD`.
pub fn evaluate_bot_suspicion_with_signals<'a, F>(
    asn: &str,
    provider: &str,
    get_header: F,
    client_signals: &[String],
) -> BotSuspicion
where
    F: Fn(&str) -> Option<&'a str>,
{
    let mut reasons = Vec::new();
    let mut high_confidence_client_bot = false;

    if is_hosting_network(asn, provider) {
        let label = if asn.trim().is_empty() {
            "hosting".to_string()
        } else {
            asn.trim().to_ascii_uppercase()
        };
        reasons.push(format!("datacenter_ip:{label}"));
    }

    for reason in detect_header_anomalies(get_header) {
        reasons.push(reason.to_string());
    }

    let mut seen_client = HashSet::new();
    for raw in client_signals {
        let token = raw.trim().to_ascii_lowercase();
        if !seen_client.insert(token.clone()) {
            continue;
        }
        match token.as_str() {
            "webdriver" => {
                high_confidence_client_bot = true;
                reasons.push("client:webdriver".to_string());
            }
            "headless_ua" => {
                high_confidence_client_bot = true;
                reasons.push("client:headless_ua".to_string());
            }
            "automation_global" => {
                high_confidence_client_bot = true;
                reasons.push("client:automation_global".to_string());
            }
            "zero_outer_window" => {
                reasons.push("client:zero_outer_window".to_string());
            }
            _ => {}
        }
    }

    let categories: HashSet<&str> = reasons
        .iter()
        .filter_map(|r| r.split(':').next())
        .collect();

    BotSuspicion {
        is_suspected_bot: high_confidence_client_bot || categories.len() >= BOT_CATEGORY_THRESHOLD,
        reasons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn flags_cloud_scraper_missing_sec_fetch_headers() {
        let headers = HashMap::from([
            (
                "user-agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            ),
            (
                "sec-ch-ua",
                "\"Google Chrome\";v=\"131\", \"Chromium\";v=\"131\"",
            ),
            ("accept-language", "en-US,en;q=0.9"),
        ]);
        let res = evaluate_bot_suspicion(
            "AS45102",
            "Alibaba (US) Technology Co., Ltd.",
            |k| headers.get(k).copied(),
        );
        assert!(res.is_suspected_bot);
        assert_eq!(
            res.reasons,
            vec!["datacenter_ip:AS45102", "header:missing_sec_fetch"]
        );
    }

    #[test]
    fn does_not_flag_legitimate_vpn_user_with_complete_chrome_headers() {
        let headers = HashMap::from([
            (
                "user-agent",
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            ),
            ("sec-ch-ua", "\"Chromium\";v=\"131\", \"Google Chrome\";v=\"131\""),
            ("sec-fetch-mode", "cors"),
            ("sec-fetch-site", "same-origin"),
            ("accept-language", "zh-CN,zh;q=0.9"),
        ]);
        let res = evaluate_bot_suspicion("AS45102", "Alibaba (US) Technology Co., Ltd.", |k| {
            headers.get(k).copied()
        });
        assert!(!res.is_suspected_bot);
        assert_eq!(res.reasons, vec!["datacenter_ip:AS45102"]);
    }

    #[test]
    fn does_not_flag_residential_browser_with_multiple_header_anomalies() {
        let headers = HashMap::from([(
            "user-agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        )]);
        let res = evaluate_bot_suspicion("AS7922", "Comcast Cable Communications, LLC", |k| {
            headers.get(k).copied()
        });
        assert!(!res.is_suspected_bot);
        assert_eq!(res.reasons.len(), 3);
    }

    #[test]
    fn does_not_require_sec_ch_ua_for_safari_firefox_or_ios_chrome() {
        for ua in [
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1",
        ] {
            let headers = HashMap::from([
                ("user-agent", ua),
                ("sec-fetch-mode", "cors"),
                ("sec-fetch-site", "same-origin"),
                ("accept-language", "en-US,en;q=0.9"),
            ]);
            let res = evaluate_bot_suspicion("AS14061", "DigitalOcean, LLC", |k| {
                headers.get(k).copied()
            });
            assert!(!res.is_suspected_bot, "unexpected flag for {ua}: {:?}", res.reasons);
        }
    }

    #[test]
    fn strips_client_spoofed_bot_properties_before_applying_verdict() {
        let mut props = json!({ "__bot": "1", "__bot_reasons": "spoofed", "plan": "pro" });
        apply_bot_suspicion(&mut props, &BotSuspicion::default());
        assert_eq!(props, json!({ "plan": "pro" }));

        let flagged = BotSuspicion {
            reasons: vec![
                "datacenter_ip:AS45090".into(),
                "header:missing_sec_fetch".into(),
            ],
            is_suspected_bot: true,
        };
        apply_bot_suspicion(&mut props, &flagged);
        assert_eq!(props["__bot"], "1");
        assert_eq!(
            props["__bot_reasons"],
            "datacenter_ip:AS45090,header:missing_sec_fetch"
        );
    }

    #[test]
    fn flags_high_confidence_client_webdriver_even_on_residential_ip() {
        let headers = HashMap::from([
            (
                "user-agent",
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            ),
            ("sec-ch-ua", "\"Chromium\";v=\"131\", \"Google Chrome\";v=\"131\""),
            ("sec-fetch-mode", "cors"),
            ("sec-fetch-site", "same-origin"),
            ("accept-language", "en-US,en;q=0.9"),
        ]);
        let res = evaluate_bot_suspicion_with_signals(
            "AS7922",
            "Comcast Cable Communications, LLC",
            |k| headers.get(k).copied(),
            &["webdriver".to_string(), "unknown_noise".to_string()],
        );
        assert!(res.is_suspected_bot);
        assert_eq!(res.reasons, vec!["client:webdriver"]);
    }

    #[test]
    fn zero_outer_window_alone_does_not_flag_residential_user_but_combines_with_datacenter() {
        let headers = HashMap::from([
            (
                "user-agent",
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            ),
            ("sec-ch-ua", "\"Chromium\";v=\"131\", \"Google Chrome\";v=\"131\""),
            ("sec-fetch-mode", "cors"),
            ("sec-fetch-site", "same-origin"),
            ("accept-language", "en-US,en;q=0.9"),
        ]);
        let residential = evaluate_bot_suspicion_with_signals(
            "AS7922",
            "Comcast Cable Communications, LLC",
            |k| headers.get(k).copied(),
            &["zero_outer_window".to_string()],
        );
        assert!(!residential.is_suspected_bot);
        assert_eq!(residential.reasons, vec!["client:zero_outer_window"]);

        let datacenter = evaluate_bot_suspicion_with_signals(
            "AS45102",
            "Alibaba (US) Technology Co., Ltd.",
            |k| headers.get(k).copied(),
            &["zero_outer_window".to_string()],
        );
        assert!(datacenter.is_suspected_bot);
        assert_eq!(
            datacenter.reasons,
            vec!["datacenter_ip:AS45102", "client:zero_outer_window"]
        );
    }
}
