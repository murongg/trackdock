/// Detailed User-Agent + optional Client Hints parse result.
/// Standard high-level dimensions (`browser`, `os`, `device`) populate top-level columns,
/// while granular dimensions (`browser_version`, `os_version`, `brand`, `model`) enrich
/// event `properties` without requiring database schema migrations.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedUserAgent {
    pub browser: &'static str,
    pub browser_version: String,
    pub os: &'static str,
    pub os_version: String,
    pub device: &'static str,
    pub brand: String,
    pub model: String,
}

/// Lightweight, zero-allocation-heavy User-Agent parser returning `(browser, os, device)`.
/// Preserved for backwards compatibility across callers and tests.
pub fn parse_user_agent(user_agent: &str) -> (&'static str, &'static str, &'static str) {
    let parsed = parse_user_agent_detailed(user_agent);
    (parsed.browser, parsed.os, parsed.device)
}

/// Parses full browser, OS, version, brand, and model details from a User-Agent string,
/// optionally refined by Client Hints headers (`Sec-CH-UA-Model`, `Sec-CH-UA-Platform-Version`).
pub fn parse_user_agent_with_hints(
    user_agent: &str,
    ch_model: Option<&str>,
    ch_platform_version: Option<&str>,
) -> ParsedUserAgent {
    let mut parsed = parse_user_agent_detailed(user_agent);

    if let Some(raw_model) = ch_model.and_then(clean_client_hint) {
        if parsed.model.is_empty() || parsed.model == "K" {
            parsed.model = raw_model.clone();
        }
        if parsed.brand.is_empty() {
            if let Some(inferred) = infer_brand_from_model(&raw_model) {
                parsed.brand = inferred.to_string();
            }
        }
    }

    if let Some(raw_plat_ver) = ch_platform_version.and_then(clean_client_hint) {
        if parsed.os == "Windows" {
            // Chromium reports Windows 11 as platformVersion major >= 13.
            if let Some(major) = raw_plat_ver.split('.').next().and_then(|s| s.parse::<u32>().ok()) {
                if major >= 13 {
                    parsed.os_version = "11".to_string();
                } else if major >= 1 {
                    parsed.os_version = "10".to_string();
                }
            }
        } else if parsed.os_version.is_empty() {
            let normalized = normalize_version(&raw_plat_ver, 2);
            if !normalized.is_empty() {
                parsed.os_version = normalized;
            }
        }
    }

    parsed
}

pub fn parse_user_agent_detailed(user_agent: &str) -> ParsedUserAgent {
    if user_agent.trim().is_empty() {
        return ParsedUserAgent::default();
    }
    let ua = user_agent.to_ascii_lowercase();

    let is_bot = ua.contains("bot")
        || ua.contains("spider")
        || ua.contains("crawler")
        || ua.contains("headless")
        || ua.contains("lighthouse")
        || ua.contains("bingpreview")
        || ua.contains("facebookexternalhit")
        || ua.contains("phantomjs")
        || ua.contains("slurp")
        || ua.contains("scrapy")
        || ua.contains("chatgpt-user")
        || ua.contains("claude-user")
        || ua.contains("perplexity-user");

    let device = if is_bot {
        "bot"
    } else if ua.contains("ipad")
        || ua.contains("tablet")
        || (ua.contains("android") && !ua.contains("mobile"))
    {
        "tablet"
    } else if ua.contains("iphone") || ua.contains("mobile") || ua.contains("android") {
        "mobile"
    } else {
        "desktop"
    };

    let os = if ua.contains("iphone")
        || ua.contains("ipad")
        || ua.contains("cpu os")
        || ua.contains("ios")
    {
        "iOS"
    } else if ua.contains("android") {
        "Android"
    } else if ua.contains("windows") {
        "Windows"
    } else if ua.contains("mac os x") || ua.contains("macintosh") {
        "macOS"
    } else if ua.contains("cros") {
        "ChromeOS"
    } else if ua.contains("linux") {
        "Linux"
    } else {
        "Other"
    };

    // Order matters: Electron/Tauri/Edge/Opera/Brave/Arc all include "Chrome" or "Safari" tokens in their UA.
    let browser = if is_bot {
        "Bot"
    } else if ua.contains("electron/") {
        "Electron"
    } else if ua.contains("tauri") {
        "Tauri"
    } else if ua.contains("edg/") || ua.contains("edga/") || ua.contains("edgios/") || ua.contains("edge/") {
        "Edge"
    } else if ua.contains("opr/") || ua.contains("opera") {
        "Opera"
    } else if ua.contains("brave") {
        "Brave"
    } else if ua.contains("arc/") {
        "Arc"
    } else if ua.contains("firefox/") || ua.contains("fxios") {
        "Firefox"
    } else if ua.contains("chrome/") || ua.contains("crios") {
        "Chrome"
    } else if ua.contains("safari/") {
        "Safari"
    } else {
        "Other"
    };

    let browser_version = extract_browser_version(&ua, browser);
    let os_version = extract_os_version(&ua, os);
    let (brand, model) = if is_bot {
        (String::new(), String::new())
    } else {
        extract_brand_and_model(user_agent, &ua, os)
    };

    ParsedUserAgent {
        browser,
        browser_version,
        os,
        os_version,
        device,
        brand,
        model,
    }
}

fn clean_client_hint(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    Some(trimmed.to_string())
}

/// Extracts `major.minor` (up to `max_parts`) from the version token immediately following `prefix`.
fn extract_token_version(ua_lower: &str, prefixes: &[&str], max_parts: usize) -> String {
    for prefix in prefixes {
        if let Some(pos) = ua_lower.find(prefix) {
            let rest = &ua_lower[pos + prefix.len()..];
            let raw: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.' || *c == '_')
                .collect();
            let normalized = normalize_version(&raw, max_parts);
            if !normalized.is_empty() {
                return normalized;
            }
        }
    }
    String::new()
}

fn normalize_version(raw: &str, max_parts: usize) -> String {
    let parts: Vec<&str> = raw
        .split(['.', '_'])
        .filter(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        .take(max_parts)
        .collect();
    parts.join(".")
}

fn extract_browser_version(ua_lower: &str, browser: &str) -> String {
    match browser {
        "Electron" => extract_token_version(ua_lower, &["electron/"], 2),
        "Tauri" => extract_token_version(ua_lower, &["tauri/"], 2),
        "Edge" => extract_token_version(ua_lower, &["edg/", "edga/", "edgios/", "edge/"], 2),
        "Opera" => extract_token_version(ua_lower, &["opr/", "opera/"], 2),
        "Arc" => extract_token_version(ua_lower, &["arc/"], 2),
        "Firefox" => extract_token_version(ua_lower, &["firefox/", "fxios/"], 2),
        "Chrome" | "Brave" => extract_token_version(ua_lower, &["chrome/", "crios/"], 2),
        "Safari" => extract_token_version(ua_lower, &["version/"], 2),
        _ => String::new(),
    }
}

fn extract_os_version(ua_lower: &str, os: &str) -> String {
    match os {
        "iOS" => extract_token_version(ua_lower, &["iphone os ", "cpu os ", "ios "], 2),
        "macOS" => extract_token_version(ua_lower, &["mac os x "], 3),
        "Android" => extract_token_version(ua_lower, &["android "], 2),
        "Windows" => {
            let nt = extract_token_version(ua_lower, &["windows nt "], 2);
            match nt.as_str() {
                "10.0" => "10".to_string(),
                "6.3" => "8.1".to_string(),
                "6.2" => "8".to_string(),
                "6.1" => "7".to_string(),
                other => other.to_string(),
            }
        }
        "ChromeOS" => extract_token_version(ua_lower, &["cros x86_64 ", "cros aarch64 ", "cros armv7l "], 2),
        _ => String::new(),
    }
}

fn extract_brand_and_model(ua_orig: &str, ua_lower: &str, os: &str) -> (String, String) {
    if ua_lower.contains("iphone") {
        return ("Apple".to_string(), "iPhone".to_string());
    }
    if ua_lower.contains("ipad") {
        return ("Apple".to_string(), "iPad".to_string());
    }
    if os == "macOS" || ua_lower.contains("macintosh") {
        return ("Apple".to_string(), "Macintosh".to_string());
    }

    if os == "Android" {
        if let Some(model) = extract_android_model(ua_orig) {
            let brand = infer_brand_from_model(&model)
                .map(ToOwned::to_owned)
                .unwrap_or_default();
            return (brand, model);
        }
    }

    if ua_lower.contains("surface") {
        return ("Microsoft".to_string(), "Surface".to_string());
    }

    (String::new(), String::new())
}

/// Parses the hardware model token from standard Android UA parentheticals, e.g.:
/// `(Linux; Android 14; Pixel 9 Pro Build/AD1A.240530)` -> `Pixel 9 Pro`
/// `(Linux; Android 14; SM-S918B Build/UP1A.231005)` -> `SM-S918B`
fn extract_android_model(ua_orig: &str) -> Option<String> {
    let open = ua_orig.find('(')?;
    let close = ua_orig[open..].find(')')? + open;
    let inner = &ua_orig[open + 1..close];
    let mut after_android = false;
    for raw_part in inner.split(';') {
        let part = raw_part.trim();
        let lower = part.to_ascii_lowercase();
        if lower.starts_with("android") {
            after_android = true;
            continue;
        }
        if !after_android || part.is_empty() {
            continue;
        }
        // Skip Chromium reduced-UA placeholder "K", locale tokens ("en-US", "zh-cn"), and flags ("wv", "U").
        if part == "K" || lower == "wv" || lower == "u" || is_locale_token(&lower) {
            continue;
        }
        let cleaned = part
            .split(" Build/")
            .next()
            .unwrap_or(part)
            .split(" MIUI/")
            .next()
            .unwrap_or(part)
            .trim();
        if !cleaned.is_empty() && cleaned.len() <= 48 {
            return Some(cleaned.to_string());
        }
    }
    None
}

fn is_locale_token(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 5
        && bytes[2] == b'-'
        && bytes[0].is_ascii_alphabetic()
        && bytes[1].is_ascii_alphabetic()
        && bytes[3].is_ascii_alphabetic()
        && bytes[4].is_ascii_alphabetic()
}

pub fn infer_brand_from_model(model: &str) -> Option<&'static str> {
    let m = model.trim().to_ascii_lowercase();
    if m.is_empty() {
        return None;
    }
    if m.contains("iphone") || m.contains("ipad") || m.contains("macintosh") || m.contains("macbook") {
        return Some("Apple");
    }
    if m.contains("pixel") || m.contains("nexus") {
        return Some("Google");
    }
    if m.starts_with("sm-")
        || m.starts_with("gt-")
        || m.starts_with("sch-")
        || m.starts_with("sc-")
        || m.contains("samsung")
        || m.contains("galaxy")
    {
        return Some("Samsung");
    }
    if m.contains("honor") {
        return Some("Honor");
    }
    if m.contains("huawei")
        || m.starts_with("vog-")
        || m.starts_with("els-")
        || m.starts_with("noh-")
        || m.starts_with("hma-")
        || m.starts_with("aln-")
        || m.starts_with("lya-")
    {
        return Some("Huawei");
    }
    if m.contains("xiaomi")
        || m.contains("redmi")
        || m.contains("poco")
        || m.starts_with("mi ")
        || m.starts_with("m20")
        || m.starts_with("m21")
        || is_xiaomi_numeric_model(&m)
    {
        return Some("Xiaomi");
    }
    if m.contains("oneplus") || m.starts_with("le21") || m.starts_with("ne22") || m.starts_with("kb20") {
        return Some("OnePlus");
    }
    if m.contains("oppo") || m.starts_with("cph") || m.starts_with("pek") || m.starts_with("pgt") {
        return Some("OPPO");
    }
    if m.contains("vivo") || m.starts_with("v20") || m.starts_with("v21") || m.starts_with("v22") || m.starts_with("v23") {
        return Some("vivo");
    }
    if m.contains("realme") || m.starts_with("rmx") {
        return Some("realme");
    }
    if m.contains("moto") || m.contains("motorola") {
        return Some("Motorola");
    }
    if m.contains("sony") || m.starts_with("xq-") || m.starts_with("so-") {
        return Some("Sony");
    }
    if m.contains("lenovo") || m.starts_with("tb-") {
        return Some("Lenovo");
    }
    if m.contains("asus") || m.contains("rog ") {
        return Some("ASUS");
    }
    if m.contains("nokia") {
        return Some("Nokia");
    }
    if m.contains("surface") {
        return Some("Microsoft");
    }
    if m.contains("nothing") || m == "a063" || m == "a065" {
        return Some("Nothing");
    }
    None
}

/// Xiaomi/Redmi/POCO 2022–2026 global/CN hardware model codes follow `YYMM...` (e.g. `23116PN5BC`).
fn is_xiaomi_numeric_model(m: &str) -> bool {
    m.len() >= 8
        && m.len() <= 12
        && (m.starts_with("22") || m.starts_with("23") || m.starts_with("24") || m.starts_with("25"))
        && m.bytes().take(4).all(|b| b.is_ascii_digit())
        && m.bytes().any(|b| b.is_ascii_alphabetic())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_desktop_mobile_tablet_and_bot_user_agents() {
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
            ("Chrome", "macOS", "desktop")
        );
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"),
            ("Edge", "Windows", "desktop")
        );
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1"),
            ("Safari", "iOS", "mobile")
        );
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"),
            ("Safari", "iOS", "tablet")
        );
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (compatible; OAI-SearchBot/1.0)"),
            ("Bot", "Other", "bot")
        );
        for bot_ua in [
            "Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 Chrome-Lighthouse",
            "Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/534+ BingPreview/1.0b",
            "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
            "Mozilla/5.0 (Unknown; Linux x86_64) AppleWebKit/538.1 PhantomJS/2.1.1 Safari/538.1",
            "Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)",
            "Scrapy/2.11.0 (+https://scrapy.org)",
        ] {
            let (browser, _, device) = parse_user_agent(bot_ua);
            assert_eq!((browser, device), ("Bot", "bot"), "expected bot for {bot_ua}");
        }
    }

    #[test]
    fn parses_electron_and_tauri_desktop_user_agents() {
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) MyDesktopApp/1.4.0 Chrome/130.0.0.0 Electron/33.2.0 Safari/537.36"),
            ("Electron", "macOS", "desktop")
        );
        assert_eq!(
            parse_user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Tauri/2.2.0 Chrome/130.0.0.0 Safari/537.36"),
            ("Tauri", "Windows", "desktop")
        );
    }

    #[test]
    fn parses_browser_os_versions_brands_and_models() {
        let mac = parse_user_agent_detailed(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36",
        );
        assert_eq!(mac.browser, "Chrome");
        assert_eq!(mac.browser_version, "131.0");
        assert_eq!(mac.os, "macOS");
        assert_eq!(mac.os_version, "10.15.7");
        assert_eq!(mac.brand, "Apple");
        assert_eq!(mac.model, "Macintosh");

        let iphone = parse_user_agent_detailed(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1",
        );
        assert_eq!(iphone.browser, "Safari");
        assert_eq!(iphone.browser_version, "18.1");
        assert_eq!(iphone.os, "iOS");
        assert_eq!(iphone.os_version, "18.1");
        assert_eq!(iphone.brand, "Apple");
        assert_eq!(iphone.model, "iPhone");

        let samsung = parse_user_agent_detailed(
            "Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.102 Mobile Safari/537.36",
        );
        assert_eq!(samsung.browser_version, "130.0");
        assert_eq!(samsung.os_version, "14");
        assert_eq!(samsung.brand, "Samsung");
        assert_eq!(samsung.model, "SM-S918B");

        let pixel = parse_user_agent_with_hints(
            "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36",
            Some("\"Pixel 9 Pro\""),
            Some("\"15.0.0\""),
        );
        assert_eq!(pixel.brand, "Google");
        assert_eq!(pixel.model, "Pixel 9 Pro");

        let win11 = parse_user_agent_with_hints(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
            None,
            Some("\"15.0.0\""),
        );
        assert_eq!(win11.browser, "Edge");
        assert_eq!(win11.browser_version, "131.0");
        assert_eq!(win11.os, "Windows");
        assert_eq!(win11.os_version, "11");

        let xiaomi = parse_user_agent_detailed(
            "Mozilla/5.0 (Linux; Android 14; 23116PN5BC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36",
        );
        assert_eq!(xiaomi.brand, "Xiaomi");
        assert_eq!(xiaomi.model, "23116PN5BC");
    }
}
