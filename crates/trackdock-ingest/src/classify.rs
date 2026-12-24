use uuid::Uuid;

/// Extracts a lowercased, port-free, `www.`-normalized host from a URL or bare domain.
fn canonical_host(input: &str) -> Option<String> {
    let mut s = input.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(idx) = s.find("://") {
        s = &s[idx + 3..];
    } else if let Some(rest) = s.strip_prefix("//") {
        s = rest;
    }
    let authority = s.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = if let Some(bracketed) = host_port.strip_prefix('[') {
        let end = bracketed.find(']')?;
        &host_port[..=end + 1]
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let lower = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    let stripped = lower
        .strip_prefix("www.")
        .filter(|rest| !rest.is_empty())
        .unwrap_or(&lower);
    Some(stripped.to_owned())
}

/// Strips synthetic desktop/hybrid WebView referrers and same-host self-referrals
/// (ignoring case and `www.` prefix) so internal navigation is not counted as an
/// external referral source.
pub fn normalize_referrer(
    raw_referrer: &str,
    event_origin: Option<&str>,
    header_origin: Option<&str>,
    project_domain: Option<&str>,
) -> String {
    let trimmed = raw_referrer.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let ref_lower = trimmed.to_ascii_lowercase();
    if ref_lower.starts_with("tauri://")
        || ref_lower.starts_with("file://")
        || ref_lower.starts_with("app://")
        || ref_lower.starts_with("capacitor://")
        || ref_lower.starts_with("ionic://")
        || ref_lower.starts_with("chrome-extension://")
        || ref_lower.starts_with("moz-extension://")
    {
        return String::new();
    }
    if let Some(ref_host) = canonical_host(trimmed) {
        let is_self = [event_origin, header_origin, project_domain]
            .into_iter()
            .flatten()
            .filter_map(canonical_host)
            .any(|candidate| candidate == ref_host);
        if is_self {
            return String::new();
        }
    }
    trimmed.to_owned()
}

/// Classifies incoming traffic into `(channel, ai_engine)` using referrer and `utm_source`.
/// Captures both global and Chinese generative AI search engines for GEO attribution.
pub fn classify_traffic(referrer: &str, utm_source: &str) -> (&'static str, &'static str) {
    let campaign = utm_source.trim();
    let source = if campaign.is_empty() { referrer } else { campaign };
    let host = canonical_host(source).unwrap_or_default();
    let matches_host = |domain: &str| {
        host == domain || host.strip_suffix(domain).is_some_and(|prefix| prefix.ends_with('.'))
    };

    if !campaign.is_empty() && matches!(host.as_str(), "openai" | "gpt") {
        return ("ai_search", "chatgpt");
    }

    let ai_rules: &[(&str, &[&str])] = &[
        ("chatgpt", &["chatgpt.com", "chat.openai.com", "openai.com"]),
        ("perplexity", &["perplexity.ai"]),
        ("claude", &["claude.ai"]),
        ("gemini", &["gemini.google.com", "bard.google.com"]),
        ("notebooklm", &["notebooklm.google.com"]),
        ("copilot", &["copilot.microsoft.com", "edgeservices.bing.com"]),
        ("grok", &["grok.com", "x.ai"]),
        ("deepseek", &["deepseek.com"]),
        ("kimi", &["kimi.moonshot.cn", "kimi.ai"]),
        ("qwen", &["chat.qwen.ai", "qwen.ai"]),
        ("zhipu", &["chatglm.cn", "chat.z.ai"]),
        ("doubao", &["doubao.com"]),
        ("yuanbao", &["yuanbao.tencent.com"]),
        ("poe", &["poe.com"]),
        ("phind", &["phind.com"]),
        ("meta_ai", &["meta.ai"]),
    ];

    for (engine, needles) in ai_rules {
        if (!campaign.is_empty() && host == *engine)
            || needles.iter().any(|domain| matches_host(domain))
        {
            return ("ai_search", engine);
        }
    }

    if trackdock_core::classify_search_engine(&host).is_some()
        || (!campaign.is_empty() && matches!(host.as_str(), "google" | "bing" | "duckduckgo" | "yandex" | "baidu"))
    {
        return ("organic_search", "");
    }

    if ["twitter.com", "x.com", "reddit.com", "linkedin.com", "news.ycombinator.com", "zhihu.com"]
        .iter()
        .any(|domain| matches_host(domain))
    {
        return ("social", "");
    }

    if !source.trim().is_empty() {
        return ("referral", "");
    }

    ("direct", "")
}

/// Computes a privacy-preserving cookieless `device_id` using BLAKE3 with a UTC daily salt.
/// The raw IP address must never be persisted after this hash and optional GeoIP lookup.
pub fn compute_device_id(ip: &str, user_agent: &str, project_id: Uuid, daily_salt: &str) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(ip.as_bytes());
    hasher.update(b"|");
    hasher.update(user_agent.as_bytes());
    hasher.update(b"|");
    hasher.update(project_id.as_bytes());
    hasher.update(b"|");
    hasher.update(daily_salt.as_bytes());
    let hash = hasher.finalize();
    format!("dev_{}", &hash.to_hex()[..24])
}

/// Classifies known AI crawler User-Agents into `(bot_name, bot_category)` aligned with
/// Cloudflare AI Crawl Control (`search_index` | `live_fetch` | `training`).
pub fn classify_ai_crawler(user_agent: &str) -> Option<(&'static str, &'static str)> {
    let ua = user_agent.to_ascii_lowercase();
    let rules: &[(&str, &str, &str)] = &[
        ("oai-searchbot", "OAI-SearchBot", "search_index"),
        ("chatgpt-user", "ChatGPT-User", "live_fetch"),
        ("gptbot", "GPTBot", "training"),
        ("perplexitybot", "PerplexityBot", "search_index"),
        ("perplexity-user", "Perplexity-User", "live_fetch"),
        ("claude-searchbot", "Claude-SearchBot", "search_index"),
        ("claude-user", "Claude-User", "live_fetch"),
        ("claudebot", "ClaudeBot", "training"),
        ("claude-web", "Claude-Web", "search_index"),
        ("google-extended", "Google-Extended", "training"),
        ("applebot-extended", "Applebot-Extended", "search_index"),
        ("bytespider", "Bytespider", "training"),
        ("ccbot", "CCBot", "training"),
        ("meta-externalagent", "Meta-ExternalAgent", "training"),
        ("mistralai-user", "MistralAI-User", "live_fetch"),
        ("youbot", "YouBot", "search_index"),
    ];

    for (needle, name, category) in rules {
        if ua.contains(needle) {
            return Some((name, category));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_ai_crawlers_by_intent() {
        assert_eq!(
            classify_ai_crawler("Mozilla/5.0 AppleWebKit/537.36 (compatible; OAI-SearchBot/1.0)"),
            Some(("OAI-SearchBot", "search_index"))
        );
        assert_eq!(
            classify_ai_crawler("ChatGPT-User/1.0"),
            Some(("ChatGPT-User", "live_fetch"))
        );
        assert_eq!(
            classify_ai_crawler("Claude-SearchBot/1.0"),
            Some(("Claude-SearchBot", "search_index"))
        );
        assert_eq!(
            classify_ai_crawler("ClaudeBot/1.0"),
            Some(("ClaudeBot", "training"))
        );
        assert_eq!(classify_ai_crawler("Mozilla/5.0 Chrome/131.0"), None);
    }

    #[test]
    fn detects_ai_search_engines_from_referrer_and_utm() {
        assert_eq!(
            classify_traffic("https://chatgpt.com/", ""),
            ("ai_search", "chatgpt")
        );
        assert_eq!(
            classify_traffic("", "chatgpt.com"),
            ("ai_search", "chatgpt")
        );
        assert_eq!(
            classify_traffic("https://www.perplexity.ai/search/abc", ""),
            ("ai_search", "perplexity")
        );
        assert_eq!(
            classify_traffic("https://chat.deepseek.com/", ""),
            ("ai_search", "deepseek")
        );
        assert_eq!(
            classify_traffic("https://www.google.com/", ""),
            ("organic_search", "")
        );
        assert_eq!(classify_traffic("", ""), ("direct", ""));
    }

    #[test]
    fn campaign_aliases_override_referrers_and_require_real_host_matches() {
        assert_eq!(classify_traffic("", "openai"), ("ai_search", "chatgpt"));
        assert_eq!(classify_traffic("https://www.google.com/", "ChatGPT"), ("ai_search", "chatgpt"));
        assert_eq!(classify_traffic("https://chatgpt.com/", "google"), ("organic_search", ""));
        assert_eq!(classify_traffic("https://example.test/?q=chatgpt.com", ""), ("referral", ""));
        assert_eq!(classify_traffic("https://notchatgpt.com.example.test", ""), ("referral", ""));
    }

    #[test]
    fn daily_salt_rotates_cookieless_device_id() {
        let project = Uuid::nil();
        let d1 = compute_device_id("203.0.113.10", "SyntheticUA/1.0", project, "2026-12-19");
        let d2 = compute_device_id("203.0.113.10", "SyntheticUA/1.0", project, "2026-12-20");
        assert!(d1.starts_with("dev_"));
        assert_ne!(d1, d2);
    }

    #[test]
    fn normalizes_and_strips_self_and_webview_referrers() {
        // Same-host and www-variant self-referrals against event origin or project domain
        assert_eq!(
            normalize_referrer(
                "https://synth.example.test/docs/getting-started",
                Some("https://synth.example.test"),
                None,
                None,
            ),
            ""
        );
        assert_eq!(
            normalize_referrer(
                "https://www.synth.example.test/pricing?ref=nav",
                Some("https://synth.example.test"),
                None,
                None,
            ),
            ""
        );
        assert_eq!(
            normalize_referrer(
                "https://SYNTH.EXAMPLE.TEST:443/home",
                None,
                Some("https://www.synth.example.test"),
                None,
            ),
            ""
        );
        assert_eq!(
            normalize_referrer(
                "https://synth.example.test/a",
                None,
                None,
                Some("www.synth.example.test"),
            ),
            ""
        );
        // Synthetic desktop/hybrid WebView schemes are stripped
        assert_eq!(
            normalize_referrer("tauri://localhost/dashboard", None, None, None),
            ""
        );
        assert_eq!(
            normalize_referrer("file:///Users/demo/index.html", None, None, None),
            ""
        );
        // External referrers and distinct subdomains are preserved
        assert_eq!(
            normalize_referrer(
                "https://chatgpt.com/",
                Some("https://synth.example.test"),
                None,
                Some("synth.example.test"),
            ),
            "https://chatgpt.com/"
        );
        assert_eq!(
            normalize_referrer(
                "https://blog.synth.example.test/post-1",
                Some("https://synth.example.test"),
                None,
                Some("synth.example.test"),
            ),
            "https://blog.synth.example.test/post-1"
        );
    }
}
