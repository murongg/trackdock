use uuid::Uuid;

/// Classifies incoming traffic into `(channel, ai_engine)` using referrer and `utm_source`.
/// Captures both global and Chinese generative AI search engines for GEO attribution.
pub fn classify_traffic(referrer: &str, utm_source: &str) -> (&'static str, &'static str) {
    let ref_lc = referrer.to_ascii_lowercase();
    let utm_lc = utm_source.to_ascii_lowercase();

    let ai_rules: &[(&str, &[&str])] = &[
        ("chatgpt", &["chatgpt.com", "chat.openai.com", "openai.com"]),
        ("perplexity", &["perplexity.ai"]),
        ("claude", &["claude.ai"]),
        ("gemini", &["gemini.google.com", "bard.google.com"]),
        ("copilot", &["copilot.microsoft.com", "edgeservices.bing.com"]),
        ("grok", &["grok.com", "x.ai"]),
        ("deepseek", &["deepseek.com"]),
        ("kimi", &["kimi.moonshot.cn", "kimi.ai"]),
        ("doubao", &["doubao.com"]),
        ("yuanbao", &["yuanbao.tencent.com"]),
        ("meta_ai", &["meta.ai"]),
    ];

    for (engine, needles) in ai_rules {
        if needles
            .iter()
            .any(|n| ref_lc.contains(n) || utm_lc.contains(n))
        {
            return ("ai_search", engine);
        }
    }

    if ["google.", "bing.", "duckduckgo.", "baidu.", "yahoo.", "yandex."]
        .iter()
        .any(|s| ref_lc.contains(s))
    {
        return ("organic_search", "");
    }

    if ["twitter.com", "x.com", "reddit.com", "linkedin.com", "news.ycombinator.com", "zhihu.com"]
        .iter()
        .any(|s| ref_lc.contains(s))
    {
        return ("social", "");
    }

    if !ref_lc.trim().is_empty() {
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
    fn daily_salt_rotates_cookieless_device_id() {
        let project = Uuid::nil();
        let d1 = compute_device_id("203.0.113.10", "SyntheticUA/1.0", project, "2026-12-19");
        let d2 = compute_device_id("203.0.113.10", "SyntheticUA/1.0", project, "2026-12-20");
        assert!(d1.starts_with("dev_"));
        assert_ne!(d1, d2);
    }
}
