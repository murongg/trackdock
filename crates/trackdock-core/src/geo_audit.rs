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
    /// True when the root sitemap is a `<sitemapindex>` or multiple sitemaps were routed via `robots.txt`.
    #[serde(default)]
    pub is_index: bool,
    /// Total distinct same-origin sitemap files discovered (root + nested child sitemaps).
    #[serde(default)]
    pub sitemaps_discovered: u64,
    /// Number of sitemap files successfully fetched and parsed.
    #[serde(default)]
    pub sitemaps_fetched: u64,
    /// Sample (up to 50) of child / routed sitemap URLs discovered during traversal.
    #[serde(default)]
    pub child_sitemaps: Vec<String>,
    /// True when sitemap traversal hit a safety bound (max files, depth, URLs, or time budget).
    #[serde(default)]
    pub truncated: bool,
}

/// Optional metadata collected while recursively traversing routed/index sitemaps.
#[derive(Debug, Clone, Default)]
pub struct SitemapCrawlMeta {
    pub is_index: bool,
    pub sitemaps_discovered: u64,
    pub sitemaps_fetched: u64,
    pub child_sitemaps: Vec<String>,
    pub truncated: bool,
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

const MAX_PARSED_SITEMAP_URLS: usize = 50_000;

fn strip_xml_comments(input: &str) -> std::borrow::Cow<'_, str> {
    if !input.contains("<!--") {
        return std::borrow::Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    std::borrow::Cow::Owned(out)
}

fn unescape_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn is_tag_boundary(b: u8) -> bool {
    b.is_ascii_whitespace() || b == b'>' || b == b'/'
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SitemapDocKind {
    SitemapIndex(Option<String>),
    UrlSet(Option<String>),
    Rss,
    Atom,
}

/// Inspects the XML document for `<urlset>`, `<sitemapindex>` (with optional XML namespace
/// prefix such as `<sm:sitemapindex>`), RSS (`<rss>`/`<rdf:RDF>`), or Atom (`<feed>`).
fn detect_sitemap_root(xml: &str) -> Option<SitemapDocKind> {
    let bytes = xml.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel) = xml[i..].find('<') else {
            break;
        };
        let lt = i + rel;
        let next = lt + 1;
        if next >= bytes.len() {
            break;
        }
        let first = bytes[next];
        if first == b'?' || first == b'!' || first == b'/' {
            i = next;
            continue;
        }
        let mut end = next;
        while end < bytes.len() && !is_tag_boundary(bytes[end]) {
            end += 1;
        }
        let tag_name = &xml[next..end];
        let (prefix, local) = match tag_name.split_once(':') {
            Some((p, l)) if !p.is_empty() => (Some(p), l),
            _ => (None, tag_name),
        };
        if local.eq_ignore_ascii_case("sitemapindex") {
            return Some(SitemapDocKind::SitemapIndex(prefix.map(str::to_string)));
        }
        if local.eq_ignore_ascii_case("urlset") {
            return Some(SitemapDocKind::UrlSet(prefix.map(str::to_string)));
        }
        if local.eq_ignore_ascii_case("rss") || local.eq_ignore_ascii_case("rdf") {
            return Some(SitemapDocKind::Rss);
        }
        if local.eq_ignore_ascii_case("feed") {
            return Some(SitemapDocKind::Atom);
        }
        i = end;
    }
    None
}

fn push_unique_url(url: String, seen: &mut BTreeSet<String>, urls: &mut Vec<String>) -> bool {
    if !url.is_empty() && seen.insert(url.clone()) {
        urls.push(url);
        return urls.len() >= MAX_PARSED_SITEMAP_URLS;
    }
    false
}

/// Extracts inner text from `<{target_tag}>...</{target_tag}>` elements using strict
/// tag-name boundaries (so `<loc>` never matches `<location>` or `<image:loc>`).
fn extract_tag_inner_texts(
    xml: &str,
    target_tag: &str,
    seen: &mut BTreeSet<String>,
    urls: &mut Vec<String>,
) {
    let bytes = xml.as_bytes();
    let target_len = target_tag.len();
    let mut pos = 0;

    while pos < bytes.len() && urls.len() < MAX_PARSED_SITEMAP_URLS {
        let Some(rel_lt) = xml[pos..].find('<') else {
            break;
        };
        let lt = pos + rel_lt;
        let name_start = lt + 1;
        let name_end = name_start + target_len;
        if name_end > bytes.len() {
            break;
        }
        if !xml[name_start..name_end].eq_ignore_ascii_case(target_tag)
            || (name_end < bytes.len() && !is_tag_boundary(bytes[name_end]))
        {
            pos = name_start;
            continue;
        }

        let Some(gt_rel) = xml[name_end..].find('>') else {
            break;
        };
        let open_gt = name_end + gt_rel;
        if xml[name_end..open_gt].trim_end().ends_with('/') {
            pos = open_gt + 1;
            continue;
        }
        let value_start = open_gt + 1;

        let mut scan = value_start;
        let mut close_match: Option<(usize, usize)> = None;
        while scan < bytes.len() {
            let Some(rel_close) = xml[scan..].find("</") else {
                break;
            };
            let close_lt = scan + rel_close;
            let cname_start = close_lt + 2;
            let cname_end = cname_start + target_len;
            if cname_end > bytes.len() {
                break;
            }
            if xml[cname_start..cname_end].eq_ignore_ascii_case(target_tag) {
                let mut after = cname_end;
                while after < bytes.len() && bytes[after].is_ascii_whitespace() {
                    after += 1;
                }
                if after < bytes.len() && bytes[after] == b'>' {
                    close_match = Some((close_lt, after + 1));
                    break;
                }
            }
            scan = cname_start;
        }

        let Some((close_lt, next_pos)) = close_match else {
            break;
        };
        let raw = xml[value_start..close_lt].trim();
        let unwrapped = raw
            .strip_prefix("<![CDATA[")
            .and_then(|s| s.strip_suffix("]]>"))
            .unwrap_or(raw)
            .trim();
        let cleaned = unescape_xml_entities(unwrapped);
        if push_unique_url(cleaned, seen, urls) {
            break;
        }
        pos = next_pos;
    }
}

/// Extracts an XML attribute value (single- or double-quoted) by ASCII case-insensitive name.
fn extract_xml_attr(attrs: &str, attr_name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let name_len = attr_name.len();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let key_start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' && bytes[i] != b'/' {
            i += 1;
        }
        let key = &attrs[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote != b'"' && quote != b'\'' {
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            continue;
        }
        i += 1; // skip opening quote
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = &attrs[val_start..i];
        if i < bytes.len() {
            i += 1; // skip closing quote
        }
        if key.len() == name_len && key.eq_ignore_ascii_case(attr_name) {
            return Some(unescape_xml_entities(val.trim()));
        }
    }
    None
}

/// Iterates over inner bodies of `<{container}>...</{container}>` blocks (e.g. RSS `<item>`
/// or Atom `<entry>`).
fn for_each_xml_block<'a>(xml: &'a str, container: &str, mut f: impl FnMut(&'a str)) {
    let bytes = xml.as_bytes();
    let tag_len = container.len();
    let mut pos = 0;

    while pos < bytes.len() {
        let Some(rel_lt) = xml[pos..].find('<') else {
            break;
        };
        let lt = pos + rel_lt;
        let name_start = lt + 1;
        let name_end = name_start + tag_len;
        if name_end > bytes.len() {
            break;
        }
        if !xml[name_start..name_end].eq_ignore_ascii_case(container)
            || (name_end < bytes.len() && !is_tag_boundary(bytes[name_end]))
        {
            pos = name_start;
            continue;
        }
        let Some(gt_rel) = xml[name_end..].find('>') else {
            break;
        };
        let open_gt = name_end + gt_rel;
        if xml[name_end..open_gt].trim_end().ends_with('/') {
            pos = open_gt + 1;
            continue;
        }
        let body_start = open_gt + 1;

        let mut scan = body_start;
        let mut close_match: Option<(usize, usize)> = None;
        while scan < bytes.len() {
            let Some(rel_close) = xml[scan..].find("</") else {
                break;
            };
            let close_lt = scan + rel_close;
            let cname_start = close_lt + 2;
            let cname_end = cname_start + tag_len;
            if cname_end > bytes.len() {
                break;
            }
            if xml[cname_start..cname_end].eq_ignore_ascii_case(container) {
                let mut after = cname_end;
                while after < bytes.len() && bytes[after].is_ascii_whitespace() {
                    after += 1;
                }
                if after < bytes.len() && bytes[after] == b'>' {
                    close_match = Some((close_lt, after + 1));
                    break;
                }
            }
            scan = cname_start;
        }

        let Some((close_lt, next_pos)) = close_match else {
            break;
        };
        f(&xml[body_start..close_lt]);
        pos = next_pos;
    }
}

/// Scans `<link ...>` or `<prefix:link ...>` tags and invokes `filter(rel, hreflang, href)`.
fn extract_xml_link_hrefs(
    xml: &str,
    require_hreflang: bool,
    seen: &mut BTreeSet<String>,
    urls: &mut Vec<String>,
) {
    let bytes = xml.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() && urls.len() < MAX_PARSED_SITEMAP_URLS {
        let Some(rel_lt) = xml[pos..].find('<') else {
            break;
        };
        let lt = pos + rel_lt;
        let next = lt + 1;
        if next >= bytes.len() {
            break;
        }
        if matches!(bytes[next], b'?' | b'!' | b'/') {
            pos = next;
            continue;
        }
        let mut end = next;
        while end < bytes.len() && !is_tag_boundary(bytes[end]) {
            end += 1;
        }
        let tag_name = &xml[next..end];
        let local = tag_name
            .rsplit_once(':')
            .map(|(_, l)| l)
            .unwrap_or(tag_name);
        if !local.eq_ignore_ascii_case("link") {
            pos = end;
            continue;
        }
        let Some(gt_rel) = xml[end..].find('>') else {
            break;
        };
        let open_gt = end + gt_rel;
        let attrs = xml[end..open_gt].trim_end_matches('/').trim();
        let rel = extract_xml_attr(attrs, "rel");
        let href = extract_xml_attr(attrs, "href");
        if let Some(href_val) = href {
            let keep = if require_hreflang {
                // Only extract `<xhtml:link rel="alternate" hreflang="..." href="..."/>`
                // so canonical/stylesheet links are never miscounted as localized pages.
                rel.as_deref().is_some_and(|r| r.eq_ignore_ascii_case("alternate"))
                    && extract_xml_attr(attrs, "hreflang")
                        .as_deref()
                        .is_some_and(|hl| !hl.is_empty())
            } else {
                // RFC 4287 (Atom 1.0): missing `rel` defaults to `"alternate"`.
                rel.as_deref()
                    .map(|r| r.eq_ignore_ascii_case("alternate"))
                    .unwrap_or(true)
            };
            if keep && push_unique_url(href_val, seen, urls) {
                break;
            }
        }
        pos = open_gt + 1;
    }
}

/// Parses URLs from `<urlset>` (including multilingual `<xhtml:link rel="alternate" hreflang>`),
/// `<sitemapindex>`, RSS 2.0 (`<rss>`), Atom 1.0 (`<feed>`), or plain-text sitemaps.
/// Returns `(is_sitemap_index, urls)`.
pub fn parse_sitemap_xml(body: &str) -> (bool, Vec<String>) {
    let trimmed = body.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return (false, Vec::new());
    }

    let cleaned_xml = strip_xml_comments(trimmed);
    let xml = cleaned_xml.as_ref();
    let root = detect_sitemap_root(xml);

    let mut urls = Vec::new();
    let mut seen = BTreeSet::new();
    let is_index = match root {
        Some(SitemapDocKind::SitemapIndex(prefix)) => {
            let tag = match prefix {
                Some(p) => format!("{p}:loc"),
                None => "loc".to_string(),
            };
            extract_tag_inner_texts(xml, &tag, &mut seen, &mut urls);
            true
        }
        Some(SitemapDocKind::UrlSet(prefix)) => {
            let tag = match prefix {
                Some(p) => format!("{p}:loc"),
                None => "loc".to_string(),
            };
            extract_tag_inner_texts(xml, &tag, &mut seen, &mut urls);
            extract_xml_link_hrefs(xml, true, &mut seen, &mut urls);
            false
        }
        Some(SitemapDocKind::Rss) => {
            for_each_xml_block(xml, "item", |item_xml| {
                extract_tag_inner_texts(item_xml, "link", &mut seen, &mut urls);
            });
            false
        }
        Some(SitemapDocKind::Atom) => {
            for_each_xml_block(xml, "entry", |entry_xml| {
                extract_xml_link_hrefs(entry_xml, false, &mut seen, &mut urls);
            });
            false
        }
        None => {
            extract_tag_inner_texts(xml, "loc", &mut seen, &mut urls);
            false
        }
    };

    // Fallback for plain-text sitemaps (one `http(s)://` URL per line, valid per sitemaps.org).
    if !is_index && urls.is_empty() && !trimmed.starts_with('<') {
        for line in trimmed.lines() {
            let candidate = line.trim();
            if (candidate.starts_with("https://") || candidate.starts_with("http://"))
                && !candidate.contains(char::is_whitespace)
                && push_unique_url(candidate.to_string(), &mut seen, &mut urls)
            {
                break;
            }
        }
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
    sitemap_meta: Option<&SitemapCrawlMeta>,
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
    let meta = sitemap_meta.cloned().unwrap_or_else(|| {
        let found = sitemap_status.is_some_and(|s| (200..300).contains(&s));
        SitemapCrawlMeta {
            is_index: false,
            sitemaps_discovered: u64::from(found),
            sitemaps_fetched: u64::from(found),
            child_sitemaps: Vec::new(),
            truncated: false,
        }
    });
    let sitemap_found =
        sitemap_status.is_some_and(|s| (200..300).contains(&s)) || meta.sitemaps_fetched > 0;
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
        is_index: meta.is_index,
        sitemaps_discovered: meta.sitemaps_discovered,
        sitemaps_fetched: meta.sitemaps_fetched,
        child_sitemaps: meta.child_sitemaps,
        truncated: meta.truncated,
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
        if sitemap.truncated {
            findings.push(GeoAuditFinding {
                code: "sitemap_truncated".into(),
                severity: AuditSeverity::Warn,
                detail: format!(
                    "Sitemap index reached audit limit ({}/{} sitemaps fetched, {} URLs collected)",
                    sitemap.sitemaps_fetched, sitemap.sitemaps_discovered, sitemap.total_urls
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
            None,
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

    #[test]
    fn parses_namespaced_sitemap_index_and_ignores_image_loc_and_location_tags() {
        let index_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!-- <urlset> commented out should not confuse parser -->
<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sm:sitemap>
    <sm:loc>https://example.test/sitemaps/pages.xml</sm:loc>
    <sm:lastmod>2026-01-01</sm:lastmod>
  </sm:sitemap>
  <sm:sitemap>
    <sm:loc><![CDATA[https://example.test/sitemaps/posts.xml?page=1&lang=en]]></sm:loc>
  </sm:sitemap>
</sm:sitemapindex>"#;

        let (is_index, child_sitemaps) = parse_sitemap_xml(index_xml);
        assert!(is_index, "namespaced <sm:sitemapindex> must be detected as index");
        assert_eq!(
            child_sitemaps,
            vec![
                "https://example.test/sitemaps/pages.xml",
                "https://example.test/sitemaps/posts.xml?page=1&lang=en",
            ]
        );

        let urlset_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <!-- <loc>https://example.test/commented-out</loc> -->
  <url>
    <location>ignored-non-loc-tag</location>
    <loc>https://example.test/guide?a=1&amp;b=2</loc>
    <image:image>
      <image:loc>https://example.test/assets/hero.png</image:loc>
    </image:image>
  </url>
  <url>
    <loc>https://example.test/pricing</loc>
  </url>
</urlset>"#;

        let (is_index2, page_urls) = parse_sitemap_xml(urlset_xml);
        assert!(!is_index2);
        assert_eq!(
            page_urls,
            vec![
                "https://example.test/guide?a=1&b=2",
                "https://example.test/pricing",
            ]
        );

        let plain_txt = "https://example.test/a\nhttps://example.test/b\n";
        let (is_index3, txt_urls) = parse_sitemap_xml(plain_txt);
        assert!(!is_index3);
        assert_eq!(
            txt_urls,
            vec!["https://example.test/a", "https://example.test/b"]
        );
    }

    #[test]
    fn parses_rss_atom_feeds_and_urlset_hreflang_alternates() {
        let rss_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Synthetic Blog</title>
    <link>https://example.test/</link>
    <item>
      <title>Post One</title>
      <link>https://example.test/blog/post-1</link>
    </item>
    <item>
      <title>Post Two</title>
      <link><![CDATA[https://example.test/blog/post-2?ref=rss&v=1]]></link>
    </item>
  </channel>
</rss>"#;
        let (rss_is_index, rss_urls) = parse_sitemap_xml(rss_xml);
        assert!(!rss_is_index);
        assert_eq!(
            rss_urls,
            vec![
                "https://example.test/blog/post-1",
                "https://example.test/blog/post-2?ref=rss&v=1",
            ]
        );

        let atom_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Synthetic Feed</title>
  <link href="https://example.test/atom.xml" rel="self"/>
  <entry>
    <title>Entry One</title>
    <link rel="alternate" type="text/html" href="https://example.test/docs/getting-started"/>
    <link rel="enclosure" href="https://example.test/media/audio.mp3"/>
  </entry>
  <entry>
    <title>Entry Two</title>
    <link href='https://example.test/docs/api?lang=en&amp;v=2'/>
  </entry>
</feed>"#;
        let (atom_is_index, atom_urls) = parse_sitemap_xml(atom_xml);
        assert!(!atom_is_index);
        assert_eq!(
            atom_urls,
            vec![
                "https://example.test/docs/getting-started",
                "https://example.test/docs/api?lang=en&v=2",
            ]
        );

        let hreflang_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>https://example.test/en/docs</loc>
    <xhtml:link rel="alternate" hreflang="en" href="https://example.test/en/docs"/>
    <xhtml:link rel="alternate" hreflang="zh-CN" href="https://example.test/zh/docs"/>
    <xhtml:link rel="alternate" hreflang="ja" href="https://example.test/ja/docs"/>
    <xhtml:link rel="canonical" href="https://example.test/ignored-canonical"/>
  </url>
</urlset>"#;
        let (hl_is_index, hl_urls) = parse_sitemap_xml(hreflang_xml);
        assert!(!hl_is_index);
        assert_eq!(
            hl_urls,
            vec![
                "https://example.test/en/docs",
                "https://example.test/zh/docs",
                "https://example.test/ja/docs",
            ]
        );
    }
}
