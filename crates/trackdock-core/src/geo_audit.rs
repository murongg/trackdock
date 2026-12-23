use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::{Deserialize, Serialize};

use crate::{normalize_geo_path, CrawlerSummaryResult, GeoPageRow};

/// Target bots evaluated during a `/robots.txt` GEO & SEO readiness audit.
pub const AUDIT_BOTS: &[(&str, &str)] = &[
    ("OAI-SearchBot", "search_index"),
    ("ChatGPT-User", "live_fetch"),
    ("GPTBot", "training"),
    ("PerplexityBot", "search_index"),
    ("Perplexity-User", "live_fetch"),
    ("Claude-SearchBot", "search_index"),
    ("Claude-User", "live_fetch"),
    ("ClaudeBot", "training"),
    ("Google-Extended", "training"),
    ("Googlebot", "seo_search"),
    ("Bingbot", "seo_search"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RobotsVerdict {
    Allowed,
    Disallowed,
    Unspecified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RobotsBotPolicy {
    pub bot_name: String,
    pub bot_category: String,
    pub verdict: RobotsVerdict,
    pub matched_agent: Option<String>,
    pub observed_hits: u64,
    pub observed_error_hits: u64,
    /// True when `robots.txt` does not block this bot, yet live crawler telemetry recorded
    /// HTTP 4xx/5xx responses (e.g. WAF / CDN challenge blocking verified AI crawlers).
    pub waf_conflict: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RobotsAuditResult {
    pub url: String,
    pub found: bool,
    pub status_code: Option<u16>,
    pub sitemaps: Vec<String>,
    pub bot_policies: Vec<RobotsBotPolicy>,
    pub waf_conflict_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LlmsTxtAuditResult {
    pub url: String,
    pub found: bool,
    pub status_code: Option<u16>,
    pub bytes: u64,
    pub has_h1: bool,
    pub link_count: u64,
    pub full_found: bool,
    pub full_status_code: Option<u16>,
    pub observed_crawler_hits: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SitemapAuditResult {
    pub url: String,
    pub found: bool,
    pub status_code: Option<u16>,
    pub total_urls: u64,
    pub crawled_urls: u64,
    pub search_indexed_urls: u64,
    pub coverage_pct: f64,
    pub uncrawled_sample: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditSeverity {
    Pass,
    Warn,
    Fail,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoAuditFinding {
    pub code: String,
    pub severity: AuditSeverity,
    pub detail: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeoAuditResult {
    pub origin: String,
    pub checked_at_ms: i64,
    pub score: u8,
    pub robots: RobotsAuditResult,
    pub llms: LlmsTxtAuditResult,
    pub sitemap: SitemapAuditResult,
    pub findings: Vec<GeoAuditFinding>,
}

#[derive(Debug, Default)]
struct RobotsGroup {
    agents: Vec<String>,
    rules: Vec<(bool, String)>, // (is_allow, path_prefix)
}

/// Parses `robots.txt` directives into per-agent allow/disallow rule groups and `Sitemap:` URLs.
pub fn parse_robots_txt(body: &str) -> (Vec<String>, BTreeMap<String, Vec<(bool, String)>>) {
    let mut sitemaps = Vec::new();
    let mut seen_sitemaps = BTreeSet::new();
    let mut groups: Vec<RobotsGroup> = Vec::new();
    let mut current: Option<RobotsGroup> = None;
    let mut saw_rule_in_current = false;

    for raw_line in body.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let Some((raw_key, raw_val)) = line.split_once(':') else {
            continue;
        };
        let key = raw_key.trim().to_ascii_lowercase();
        let val = raw_val.trim();

        match key.as_str() {
            "user-agent" => {
                if val.is_empty() {
                    continue;
                }
                if saw_rule_in_current {
                    if let Some(g) = current.take() {
                        groups.push(g);
                    }
                    saw_rule_in_current = false;
                }
                let g = current.get_or_insert_with(RobotsGroup::default);
                g.agents.push(val.to_ascii_lowercase());
            }
            "allow" | "disallow" => {
                if let Some(g) = current.as_mut() {
                    saw_rule_in_current = true;
                    g.rules.push((key == "allow", val.to_string()));
                }
            }
            "sitemap" => {
                if !val.is_empty() && seen_sitemaps.insert(val.to_string()) {
                    sitemaps.push(val.to_string());
                }
            }
            _ => {}
        }
    }
    if let Some(g) = current {
        groups.push(g);
    }

    let mut by_agent: BTreeMap<String, Vec<(bool, String)>> = BTreeMap::new();
    for group in groups {
        for agent in group.agents {
            by_agent.entry(agent).or_default().extend(group.rules.clone());
        }
    }
    (sitemaps, by_agent)
}

/// Evaluates whether a given bot is allowed to crawl `/` under RFC 9309 specificity rules
/// (exact user-agent group takes precedence over `*`; within a group, longest matching rule
/// wins, with `Allow` breaking ties over `Disallow`).
pub fn evaluate_robots_for_root(
    by_agent: &BTreeMap<String, Vec<(bool, String)>>,
    bot_name: &str,
) -> (RobotsVerdict, Option<String>) {
    let lower = bot_name.to_ascii_lowercase();
    let (matched_agent, rules) = if let Some(r) = by_agent.get(&lower) {
        (Some(bot_name.to_string()), r)
    } else if let Some(r) = by_agent.get("*") {
        (Some("*".to_string()), r)
    } else {
        return (RobotsVerdict::Unspecified, None);
    };

    let mut best: Option<(usize, bool)> = None;
    for (is_allow, pattern) in rules {
        let p = pattern.trim();
        if p.is_empty() {
            // RFC 9309: `Disallow:` with an empty value explicitly allows everything.
            if !is_allow {
                let candidate = (0usize, true);
                if best.is_none() {
                    best = Some(candidate);
                }
            }
            continue;
        }
        // Only rules matching `/` affect root access.
        let matches_root = p == "/" || p == "/*" || p == "*";
        if !matches_root {
            continue;
        }
        let len = p.len();
        best = match best {
            None => Some((len, *is_allow)),
            Some((prev_len, prev_allow)) => {
                if len > prev_len || (len == prev_len && *is_allow && !prev_allow) {
                    Some((len, *is_allow))
                } else {
                    Some((prev_len, prev_allow))
                }
            }
        };
    }

    let verdict = match best {
        Some((_, true)) => RobotsVerdict::Allowed,
        Some((_, false)) => RobotsVerdict::Disallowed,
        None => RobotsVerdict::Allowed,
    };
    (verdict, matched_agent)
}

/// Extracts basic structural signals from a `/llms.txt` markdown document.
pub fn analyze_llms_txt(body: &str) -> (bool, u64) {
    let has_h1 = body
        .lines()
        .map(str::trim_start)
        .find(|l| !l.is_empty())
        .is_some_and(|l| l.starts_with("# "));
    let mut links = 0u64;
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b']' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            if let Some(end) = body[i + 2..].find(')') {
                let target = body[i + 2..i + 2 + end].trim();
                if target.starts_with("http://")
                    || target.starts_with("https://")
                    || target.starts_with('/')
                {
                    links += 1;
                }
                i += 2 + end + 1;
                continue;
            }
        }
        i += 1;
    }
    (has_h1, links)
}

/// Parses XML `<loc>...</loc>` URLs from either a `<urlset>` or `<sitemapindex>` document.
/// Returns `(is_sitemap_index, urls)`.
pub fn parse_sitemap_xml(body: &str) -> (bool, Vec<String>) {
    let lower = body.to_ascii_lowercase();
    let is_index = lower.contains("<sitemapindex");
    let mut urls = Vec::new();
    let mut seen = BTreeSet::new();
    let mut rest = body;
    let mut rest_lower = lower.as_str();

    while let Some(open_idx) = rest_lower.find("<loc") {
        let after_tag = &rest[open_idx..];
        let Some(gt_offset) = after_tag.find('>') else {
            break;
        };
        let value_start = open_idx + gt_offset + 1;
        let tail_lower = &rest_lower[value_start..];
        let Some(close_offset) = tail_lower.find("</loc>") else {
            break;
        };
        let raw = rest[value_start..value_start + close_offset].trim();
        let cleaned = raw
            .strip_prefix("<![CDATA[")
            .and_then(|s| s.strip_suffix("]]>"))
            .unwrap_or(raw)
            .trim()
            .replace("&amp;", "&");
        if !cleaned.is_empty() && seen.insert(cleaned.clone()) {
            urls.push(cleaned);
            if urls.len() >= 5_000 {
                break;
            }
        }
        let advance = value_start + close_offset + "</loc>".len();
        rest = &rest[advance..];
        rest_lower = &rest_lower[advance..];
    }

    (is_index, urls)
}

/// Extracts the normalized path component from a full URL when its host matches `origin_host`
/// (ignoring case and `www.` prefix).
pub fn same_origin_sitemap_path(raw_url: &str, origin_host: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))?;
    let (authority, path_rest) = match without_scheme.find('/') {
        Some(idx) => (&without_scheme[..idx], &without_scheme[idx..]),
        None => (without_scheme, "/"),
    };
    let host = authority
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    fn norm(h: &str) -> &str {
        h.strip_prefix("www.").filter(|r| !r.is_empty()).unwrap_or(h)
    }
    if norm(&host) != norm(&origin_host.to_ascii_lowercase()) {
        return None;
    }
    let clean_path = path_rest
        .split(['?', '#'])
        .next()
        .unwrap_or("/");
    // Strip trailing slash except on root `/` so `/docs/` and `/docs` align cleanly.
    let trimmed_slash = if clean_path.len() > 1 {
        clean_path.trim_end_matches('/')
    } else {
        clean_path
    };
    Some(normalize_geo_path(trimmed_slash))
}

/// Pure, network-free builder that combines fetched `robots.txt`, `llms.txt`, and `sitemap.xml`
/// responses with live Trackdock crawler telemetry into a scored [`GeoAuditResult`].
#[allow(clippy::too_many_arguments)]
pub fn build_geo_audit_result(
    origin: &str,
    origin_host: &str,
    checked_at_ms: i64,
    robots_url: String,
    robots_status: Option<u16>,
    robots_body: Option<&str>,
    llms_url: String,
    llms_status: Option<u16>,
    llms_body: Option<&str>,
    llms_full_status: Option<u16>,
    sitemap_url: String,
    sitemap_status: Option<u16>,
    sitemap_urls: &[String],
    crawler_summary: &CrawlerSummaryResult,
    geo_pages: &[GeoPageRow],
) -> GeoAuditResult {
    // Index live crawler telemetry by bot name (lowercased) and by normalized path.
    let mut bot_stats: HashMap<String, (u64, u64)> = HashMap::new();
    for b in &crawler_summary.by_bot {
        let entry = bot_stats
            .entry(b.bot_name.to_ascii_lowercase())
            .or_insert((0, 0));
        entry.0 = entry.0.saturating_add(b.hits);
        entry.1 = entry.1.saturating_add(b.error_hits);
    }

    let mut page_by_path: HashMap<String, &GeoPageRow> = HashMap::new();
    for row in geo_pages {
        let norm = if row.path.len() > 1 {
            row.path.trim_end_matches('/').to_string()
        } else {
            row.path.clone()
        };
        page_by_path.insert(norm, row);
    }

    // 1. Robots.txt evaluation
    let robots_found = robots_status.is_some_and(|s| (200..300).contains(&s));
    let (sitemaps, by_agent) = if robots_found {
        parse_robots_txt(robots_body.unwrap_or_default())
    } else {
        (Vec::new(), BTreeMap::new())
    };

    let mut bot_policies = Vec::with_capacity(AUDIT_BOTS.len());
    let mut waf_conflict_count = 0u64;
    let mut blocked_search_bots = 0u64;
    for &(bot_name, bot_category) in AUDIT_BOTS {
        let (verdict, matched_agent) = if robots_found {
            evaluate_robots_for_root(&by_agent, bot_name)
        } else {
            (RobotsVerdict::Unspecified, None)
        };
        let (observed_hits, observed_error_hits) = bot_stats
            .get(&bot_name.to_ascii_lowercase())
            .copied()
            .unwrap_or((0, 0));
        // If robots.txt does not block this bot, yet live crawler hits returned errors,
        // flag a WAF/CDN conflict.
        let waf_conflict =
            verdict != RobotsVerdict::Disallowed && observed_error_hits > 0;
        if waf_conflict {
            waf_conflict_count += 1;
        }
        if verdict == RobotsVerdict::Disallowed
            && matches!(bot_category, "search_index" | "live_fetch" | "seo_search")
        {
            blocked_search_bots += 1;
        }
        bot_policies.push(RobotsBotPolicy {
            bot_name: bot_name.to_string(),
            bot_category: bot_category.to_string(),
            verdict,
            matched_agent,
            observed_hits,
            observed_error_hits,
            waf_conflict,
        });
    }

    let robots = RobotsAuditResult {
        url: robots_url,
        found: robots_found,
        status_code: robots_status,
        sitemaps,
        bot_policies,
        waf_conflict_count,
    };

    // 2. llms.txt & llms-full.txt evaluation
    let llms_found = llms_status.is_some_and(|s| (200..300).contains(&s));
    let llms_full_found = llms_full_status.is_some_and(|s| (200..300).contains(&s));
    let (has_h1, link_count) = if llms_found {
        analyze_llms_txt(llms_body.unwrap_or_default())
    } else {
        (false, 0)
    };
    let llms_hits = page_by_path
        .get("/llms.txt")
        .map(|r| r.crawler_hits)
        .unwrap_or(0)
        + page_by_path
            .get("/llms-full.txt")
            .map(|r| r.crawler_hits)
            .unwrap_or(0);

    let llms = LlmsTxtAuditResult {
        url: llms_url,
        found: llms_found,
        status_code: llms_status,
        bytes: if llms_found {
            llms_body.map(|b| b.len() as u64).unwrap_or(0)
        } else {
            0
        },
        has_h1,
        link_count,
        full_found: llms_full_found,
        full_status_code: llms_full_status,
        observed_crawler_hits: llms_hits,
    };

    // 3. Sitemap AI index coverage evaluation
    let sitemap_found = sitemap_status.is_some_and(|s| (200..300).contains(&s));
    let mut unique_paths = BTreeSet::new();
    for raw in sitemap_urls {
        if let Some(p) = same_origin_sitemap_path(raw, origin_host) {
            unique_paths.insert(p);
        }
    }
    let mut crawled_urls = 0u64;
    let mut search_indexed_urls = 0u64;
    let mut uncrawled_sample = Vec::new();
    for path in &unique_paths {
        if let Some(row) = page_by_path.get(path) {
            if row.crawler_hits > 0 {
                crawled_urls += 1;
            } else if uncrawled_sample.len() < 25 {
                uncrawled_sample.push(path.clone());
            }
            if row.search_index_hits > 0 || row.live_fetch_hits > 0 {
                search_indexed_urls += 1;
            }
        } else if uncrawled_sample.len() < 25 {
            uncrawled_sample.push(path.clone());
        }
    }
    let total_urls = unique_paths.len() as u64;
    let coverage_pct = if total_urls > 0 {
        ((crawled_urls as f64 / total_urls as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let sitemap = SitemapAuditResult {
        url: sitemap_url,
        found: sitemap_found,
        status_code: sitemap_status,
        total_urls,
        crawled_urls,
        search_indexed_urls,
        coverage_pct,
        uncrawled_sample,
    };

    // 4. Score (0..=100) + Actionable findings
    let mut score: i32 = 0;
    let mut findings = Vec::new();

    if robots.found {
        score += 20;
        if blocked_search_bots == 0 {
            score += 15;
            findings.push(GeoAuditFinding {
                code: "robots_allows_search_bots".into(),
                severity: AuditSeverity::Pass,
                detail: "robots.txt allows major SEO and AI search crawlers".into(),
            });
        } else {
            findings.push(GeoAuditFinding {
                code: "robots_blocks_search_bots".into(),
                severity: AuditSeverity::Warn,
                detail: format!("{blocked_search_bots} search/live-fetch crawler(s) disallowed in robots.txt"),
            });
        }
    } else {
        findings.push(GeoAuditFinding {
            code: "robots_missing".into(),
            severity: AuditSeverity::Warn,
            detail: "robots.txt was not reachable".into(),
        });
    }

    if waf_conflict_count > 0 {
        score -= 10;
        findings.push(GeoAuditFinding {
            code: "robots_waf_conflict".into(),
            severity: AuditSeverity::Fail,
            detail: format!("{waf_conflict_count} allowed crawler(s) encountered 4xx/5xx errors in live telemetry"),
        });
    }

    if llms.found {
        score += 20;
        if llms.has_h1 && llms.link_count > 0 {
            score += 10;
            findings.push(GeoAuditFinding {
                code: "llms_txt_valid".into(),
                severity: AuditSeverity::Pass,
                detail: format!("llms.txt found ({} links, {} bytes)", llms.link_count, llms.bytes),
            });
        } else {
            findings.push(GeoAuditFinding {
                code: "llms_txt_incomplete".into(),
                severity: AuditSeverity::Warn,
                detail: "llms.txt exists but is missing an H1 title or markdown links".into(),
            });
        }
    } else {
        findings.push(GeoAuditFinding {
            code: "llms_txt_missing".into(),
            severity: AuditSeverity::Warn,
            detail: "No /llms.txt file detected at site root".into(),
        });
    }

    if sitemap.found && sitemap.total_urls > 0 {
        score += 15;
        let cov_bonus = ((sitemap.coverage_pct / 100.0) * 20.0).round() as i32;
        score += cov_bonus;
        if sitemap.coverage_pct >= 50.0 {
            findings.push(GeoAuditFinding {
                code: "sitemap_good_coverage".into(),
                severity: AuditSeverity::Pass,
                detail: format!(
                    "{}/{} sitemap URLs ({:.1}%) crawled by AI bots",
                    sitemap.crawled_urls, sitemap.total_urls, sitemap.coverage_pct
                ),
            });
        } else {
            findings.push(GeoAuditFinding {
                code: "sitemap_low_coverage".into(),
                severity: AuditSeverity::Warn,
                detail: format!(
                    "Only {}/{} sitemap URLs ({:.1}%) have been crawled by AI bots",
                    sitemap.crawled_urls, sitemap.total_urls, sitemap.coverage_pct
                ),
            });
        }
    } else {
        findings.push(GeoAuditFinding {
            code: "sitemap_missing".into(),
            severity: AuditSeverity::Fail,
            detail: "No valid /sitemap.xml URLs discovered".into(),
        });
    }

    GeoAuditResult {
        origin: origin.to_string(),
        checked_at_ms,
        score: score.clamp(0, 100) as u8,
        robots,
        llms,
        sitemap,
        findings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CrawlerBotStat, CrawlerSourceStat, CrawlerVerification, GeoPageStatus};

    #[test]
    fn parses_robots_txt_and_respects_agent_precedence() {
        let txt = "\
# Synthetic robots.txt
User-agent: *
Allow: /
Disallow: /admin

User-agent: GPTBot
Disallow: /

User-agent: OAI-SearchBot
Allow: /

Sitemap: https://example.test/sitemap.xml
";
        let (sitemaps, map) = parse_robots_txt(txt);
        assert_eq!(sitemaps, vec!["https://example.test/sitemap.xml"]);
        assert_eq!(
            evaluate_robots_for_root(&map, "GPTBot"),
            (RobotsVerdict::Disallowed, Some("GPTBot".into()))
        );
        assert_eq!(
            evaluate_robots_for_root(&map, "OAI-SearchBot"),
            (RobotsVerdict::Allowed, Some("OAI-SearchBot".into()))
        );
        assert_eq!(
            evaluate_robots_for_root(&map, "PerplexityBot"),
            (RobotsVerdict::Allowed, Some("*".into()))
        );
    }

    #[test]
    fn parses_llms_txt_and_sitemap_xml_and_computes_ai_coverage_and_waf_conflict() {
        let llms = "# Example Docs\n\n- [Quickstart](https://example.test/docs)\n- [Pricing](/pricing)\n";
        let (has_h1, links) = analyze_llms_txt(llms);
        assert!(has_h1);
        assert_eq!(links, 2);

        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.test/</loc></url>
  <url><loc>https://example.test/docs/</loc></url>
  <url><loc>https://example.test/pricing</loc></url>
  <url><loc>https://other.test/ignored</loc></url>
</urlset>"#;
        let (is_index, urls) = parse_sitemap_xml(xml);
        assert!(!is_index);
        assert_eq!(urls.len(), 4);

        let summary = CrawlerSummaryResult {
            total_hits: 10,
            error_hits: 3,
            by_bot: vec![CrawlerBotStat {
                bot_name: "OAI-SearchBot".into(),
                bot_category: "search_index".into(),
                hits: 10,
                error_hits: 3,
            }],
            by_source: vec![CrawlerSourceStat {
                bot_name: "OAI-SearchBot".into(),
                bot_category: "search_index".into(),
                verification: CrawlerVerification::Verified,
                network: "AS64500".into(),
                hits: 10,
                error_hits: 3,
            }],
            top_paths: vec![],
        };
        let pages = vec![GeoPageRow {
            path: "/docs".into(),
            crawler_hits: 6,
            search_index_hits: 6,
            status: GeoPageStatus::Performing,
            ..Default::default()
        }];

        let report = build_geo_audit_result(
            "https://example.test",
            "example.test",
            1_766_000_000_000,
            "https://example.test/robots.txt".into(),
            Some(200),
            Some("User-agent: *\nAllow: /\n"),
            "https://example.test/llms.txt".into(),
            Some(200),
            Some(llms),
            Some(404),
            "https://example.test/sitemap.xml".into(),
            Some(200),
            &urls,
            &summary,
            &pages,
        );

        assert!(report.robots.found);
        assert_eq!(report.robots.waf_conflict_count, 1);
        assert!(report.llms.found);
        assert!(report.llms.has_h1);
        assert_eq!(report.llms.link_count, 2);
        assert_eq!(report.sitemap.total_urls, 3);
        assert_eq!(report.sitemap.crawled_urls, 1);
        assert_eq!(report.sitemap.search_indexed_urls, 1);
        assert!((report.sitemap.coverage_pct - 33.3).abs() < 0.2);
        assert_eq!(report.sitemap.uncrawled_sample, vec!["/", "/pricing"]);
        assert!(report.findings.iter().any(|f| f.code == "robots_waf_conflict"));
    }
}
