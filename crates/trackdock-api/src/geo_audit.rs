use std::collections::HashSet;
use std::future::Future;
use std::io::Read;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use flate2::read::GzDecoder;
use futures_util::stream::{self, StreamExt};
use trackdock_core::{
    build_geo_audit_result, parse_robots_txt, parse_sitemap_xml, same_origin_sitemap_path,
    DateRange, EventStore, GeoAuditResult, GeoPagesQuery, MetadataStore, SitemapCrawlMeta,
    TrackdockError, TrackdockResult,
};
use uuid::Uuid;

const MAX_ROBOTS_BYTES: usize = 256 * 1024;
const MAX_LLMS_BYTES: usize = 512 * 1024;
const MAX_SITEMAP_BYTES: usize = 5 * 1024 * 1024;
const MAX_SITEMAP_DECOMPRESSED_BYTES: usize = 15 * 1024 * 1024;
const MAX_REDIRECT_HOPS: usize = 3;
const MAX_SITEMAP_FILES: usize = 50;
const MAX_SITEMAP_DEPTH: usize = 4;
const MAX_SITEMAP_URLS: usize = 50_000;
const MAX_SITEMAP_CONCURRENCY: usize = 6;
const MAX_CHILD_SITEMAP_LIST: usize = 50;
const SITEMAP_CRAWL_BUDGET: Duration = Duration::from_secs(15);

/// Normalizes a user- or project-supplied domain/origin into `(origin_url, host)`.
pub fn normalize_audit_origin(raw: &str) -> TrackdockResult<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(TrackdockError::InvalidInput(
            "audit origin or project domain is required".into(),
        ));
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = reqwest::Url::parse(&with_scheme)
        .map_err(|e| TrackdockError::InvalidInput(format!("invalid audit origin: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(TrackdockError::InvalidInput(
            "audit origin must use http:// or https://".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(TrackdockError::InvalidInput(
            "audit origin must not contain credentials".into(),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| TrackdockError::InvalidInput("audit origin missing host".into()))?
        .to_ascii_lowercase();
    let origin = match parsed.port() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    };
    Ok((origin, host))
}

fn build_audit_http_client() -> reqwest::Client {
    // Keep automatic redirects disabled so every redirect hop can be manually
    // validated against same-origin + SSRF IP checks before opening a socket.
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .user_agent(concat!("Trackdock-GEO-Audit/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Checks whether `candidate_host` is either the audited site's host (ignoring `www.`)
/// or a strict descendant subdomain (e.g. `sitemaps.example.com` for `example.com` /
/// `www.example.com`). Sibling subdomains (e.g. `other.github.io` for `myorg.github.io`)
/// and unrelated hosts are rejected to prevent cross-tenant fetches.
fn is_allowed_sitemap_host(candidate_host: &str, origin_host: &str) -> bool {
    let cand = candidate_host.trim().trim_end_matches('.').to_ascii_lowercase();
    let orig = origin_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if cand.is_empty() || orig.is_empty() {
        return false;
    }
    fn norm(h: &str) -> &str {
        h.strip_prefix("www.").filter(|r| !r.is_empty()).unwrap_or(h)
    }
    let norm_cand = norm(&cand);
    let norm_orig = norm(&orig);
    if norm_cand == norm_orig {
        return true;
    }
    // Only allow strict descendant subdomains when `norm_orig` is a multi-label DNS name
    // (not a bare hostname or IP literal).
    if !norm_orig.contains('.') || norm_orig.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    cand.len() > norm_orig.len() + 1
        && cand.ends_with(norm_orig)
        && cand.as_bytes()[cand.len() - norm_orig.len() - 1] == b'.'
}

/// Resolves `candidate` (absolute or relative) against `base_url` and accepts it when it
/// uses `http(s)` without credentials and resides on `origin_host` (or, when
/// `allow_subdomains` is true, a strict descendant subdomain such as `sitemaps.<origin>`).
fn resolve_scoped_url(
    base_url: &str,
    candidate: &str,
    origin_host: &str,
    allow_subdomains: bool,
) -> Option<String> {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return None;
    }
    let base = reqwest::Url::parse(base_url).ok()?;
    let mut resolved = base.join(trimmed).ok()?;
    if !matches!(resolved.scheme(), "http" | "https") {
        return None;
    }
    if !resolved.username().is_empty() || resolved.password().is_some() {
        return None;
    }
    resolved.set_fragment(None);
    let as_str = resolved.as_str();
    if allow_subdomains {
        let host = resolved.host_str()?;
        if !is_allowed_sitemap_host(host, origin_host) {
            return None;
        }
    } else {
        same_origin_sitemap_path(as_str, origin_host)?;
    }
    Some(as_str.to_string())
}

/// Resolves a page URL against `base_url`, requiring exact same-origin (modulo `www.`).
fn resolve_same_origin_url(base_url: &str, candidate: &str, origin_host: &str) -> Option<String> {
    resolve_scoped_url(base_url, candidate, origin_host, false)
}

/// Resolves a sitemap file URL (or redirect target), permitting strict descendant
/// subdomains (e.g. `sitemaps.example.com` / `cdn.example.com`).
fn resolve_sitemap_fetch_url(base_url: &str, candidate: &str, origin_host: &str) -> Option<String> {
    resolve_scoped_url(base_url, candidate, origin_host, true)
}

/// Canonical deduplication key for a sitemap URL that preserves query parameters
/// (e.g. `/sitemap.xml?page=1` vs `/sitemap.xml?page=2`) while normalizing host casing.
fn canonical_sitemap_key(url: &str) -> String {
    if let Ok(mut parsed) = reqwest::Url::parse(url) {
        parsed.set_fragment(None);
        return parsed.into();
    }
    url.trim().to_string()
}

/// Decodes response bytes into UTF-8 text, transparently gunzipping `.xml.gz` or
/// `Content-Encoding: gzip` payloads with a strict decompressed size cap against gzip bombs.
fn decode_response_bytes(bytes: &[u8], allow_gzip: bool, max_decompressed: usize) -> Option<String> {
    if allow_gzip && bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let mut decoder = GzDecoder::new(bytes).take(max_decompressed as u64);
        let mut out = Vec::new();
        if decoder.read_to_end(&mut out).is_err() && out.is_empty() {
            return None;
        }
        return Some(String::from_utf8_lossy(&out).into_owned());
    }
    Some(String::from_utf8_lossy(bytes).into_owned())
}

/// Fetches a text (or optionally gzipped XML) resource with strict byte caps and
/// SSRF-safe manual same-origin redirect following (up to [`MAX_REDIRECT_HOPS`]).
async fn fetch_bounded_text(
    client: &reqwest::Client,
    url: &str,
    origin_host: &str,
    max_bytes: usize,
    allow_gzip: bool,
    allow_subdomain_redirects: bool,
) -> (String, Option<u16>, Option<String>) {
    let mut current_url = url.to_string();

    for hop in 0..=MAX_REDIRECT_HOPS {
        // Re-validate every outbound URL (including redirect targets) against SSRF rules.
        if trackdock_worker::validate_outbound_webhook_url(&current_url)
            .await
            .is_err()
        {
            return (current_url, None, None);
        }
        let Ok(mut resp) = client.get(&current_url).send().await else {
            return (current_url, None, None);
        };
        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) && hop < MAX_REDIRECT_HOPS {
            if let Some(loc) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            {
                if let Some(next_url) =
                    resolve_scoped_url(&current_url, loc, origin_host, allow_subdomain_redirects)
                {
                    if next_url != current_url {
                        current_url = next_url;
                        continue;
                    }
                }
            }
            return (current_url, Some(status), None);
        }
        if !(200..300).contains(&status) {
            return (current_url, Some(status), None);
        }
        let mut buf = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            let remaining = max_bytes.saturating_sub(buf.len());
            if remaining == 0 {
                break;
            }
            let take = chunk.len().min(remaining);
            buf.extend_from_slice(&chunk[..take]);
            if buf.len() >= max_bytes {
                break;
            }
        }
        let text = decode_response_bytes(&buf, allow_gzip, MAX_SITEMAP_DECOMPRESSED_BYTES);
        return (current_url, Some(status), text);
    }

    (current_url, None, None)
}

async fn check_status_only(
    client: &reqwest::Client,
    url: &str,
    origin_host: &str,
) -> Option<u16> {
    let mut current_url = url.to_string();
    for hop in 0..=MAX_REDIRECT_HOPS {
        if trackdock_worker::validate_outbound_webhook_url(&current_url)
            .await
            .is_err()
        {
            return None;
        }
        let resp = match client.head(&current_url).send().await {
            Ok(r) if !matches!(r.status().as_u16(), 405 | 501) => r,
            _ => match client.get(&current_url).send().await {
                Ok(r) => r,
                Err(_) => return None,
            },
        };
        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) && hop < MAX_REDIRECT_HOPS {
            if let Some(loc) = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            {
                if let Some(next_url) = resolve_same_origin_url(&current_url, loc, origin_host) {
                    if next_url != current_url {
                        current_url = next_url;
                        continue;
                    }
                }
            }
        }
        return Some(status);
    }
    None
}

#[derive(Debug, Clone, Copy)]
struct SitemapCrawlLimits {
    max_files: usize,
    max_depth: usize,
    max_urls: usize,
    concurrency: usize,
    budget: Duration,
}

impl Default for SitemapCrawlLimits {
    fn default() -> Self {
        Self {
            max_files: MAX_SITEMAP_FILES,
            max_depth: MAX_SITEMAP_DEPTH,
            max_urls: MAX_SITEMAP_URLS,
            concurrency: MAX_SITEMAP_CONCURRENCY,
            budget: SITEMAP_CRAWL_BUDGET,
        }
    }
}

struct SitemapCrawlOutcome {
    primary_url: String,
    primary_status: Option<u16>,
    urls: Vec<String>,
    meta: SitemapCrawlMeta,
}

/// Recursively discovers and traverses single-file, multi-root (`robots.txt`), and
/// routed/nested `<sitemapindex>` sitemaps via bounded breadth-first search.
async fn crawl_sitemaps_with_fetcher<F, Fut>(
    origin: &str,
    origin_host: &str,
    robots_sitemaps: &[String],
    limits: SitemapCrawlLimits,
    fetcher: F,
) -> SitemapCrawlOutcome
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = (String, Option<u16>, Option<String>)>,
{
    let deadline = Instant::now() + limits.budget;
    let mut visited: HashSet<String> = HashSet::new();
    let mut current_wave: Vec<(String, usize)> = Vec::new();
    let mut urls: Vec<String> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut child_sitemaps: Vec<String> = Vec::new();
    let mut is_index = false;
    let mut truncated = false;
    let mut discovered_count: u64 = 0;
    let mut fetched_count: u64 = 0;
    let mut fetch_attempts: usize = 0;

    // 1. Collect all same-origin or descendant-subdomain `Sitemap:` directives from robots.txt.
    let mut root_seeds: Vec<String> = Vec::new();
    for raw in robots_sitemaps {
        if let Some(resolved) = resolve_sitemap_fetch_url(origin, raw, origin_host) {
            let key = canonical_sitemap_key(&resolved);
            if visited.insert(key) {
                root_seeds.push(resolved);
            }
        }
    }

    let mut primary_url: String;
    let mut primary_status: Option<u16> = None;

    // Helper closure-style processing of a fetched sitemap document.
    // Note: child `<loc>` URLs inside a `<sitemapindex>` are NEVER added to `urls`
    // even when depth or file limits are exceeded, so `.xml` index entries never pollute
    // content page coverage counts.
    let process_doc = |final_url: &str,
                           depth: usize,
                           xml: &str,
                           next_wave: &mut Vec<(String, usize)>,
                           visited: &mut HashSet<String>,
                           discovered_count: &mut u64,
                           child_sitemaps: &mut Vec<String>,
                           is_index: &mut bool,
                           truncated: &mut bool,
                           urls: &mut Vec<String>,
                           seen_urls: &mut HashSet<String>| {
        let (doc_is_index, locs) = parse_sitemap_xml(xml);
        if doc_is_index {
            *is_index = true;
            for loc in locs {
                let Some(resolved) = resolve_sitemap_fetch_url(final_url, &loc, origin_host) else {
                    continue;
                };
                let key = canonical_sitemap_key(&resolved);
                if visited.insert(key) {
                    *discovered_count += 1;
                    if child_sitemaps.len() < MAX_CHILD_SITEMAP_LIST {
                        child_sitemaps.push(resolved.clone());
                    }
                    if depth + 1 > limits.max_depth {
                        *truncated = true;
                    } else {
                        next_wave.push((resolved, depth + 1));
                    }
                }
            }
        } else {
            for loc in locs {
                let Some(resolved) = resolve_same_origin_url(final_url, &loc, origin_host) else {
                    continue;
                };
                if seen_urls.insert(resolved.clone()) {
                    if urls.len() >= limits.max_urls {
                        *truncated = true;
                        break;
                    }
                    urls.push(resolved);
                }
            }
        }
    };

    if root_seeds.is_empty() {
        // Fallback discovery order when robots.txt declares no Sitemap:
        // try `/sitemap.xml`, common index routes, WordPress core index, and gzipped root.
        let fallbacks = [
            format!("{origin}/sitemap.xml"),
            format!("{origin}/sitemap-index.xml"),
            format!("{origin}/sitemap_index.xml"),
            format!("{origin}/wp-sitemap.xml"),
            format!("{origin}/sitemap.xml.gz"),
        ];
        primary_url = fallbacks[0].clone();

        for (idx, candidate) in fallbacks.into_iter().enumerate() {
            if Instant::now() >= deadline {
                truncated = true;
                break;
            }
            let (final_url, status, body) = fetcher(candidate.clone()).await;
            if idx == 0 {
                primary_url = final_url.clone();
                primary_status = status;
            }
            if let Some(xml) = body {
                primary_url = final_url.clone();
                primary_status = status;
                visited.insert(canonical_sitemap_key(&candidate));
                visited.insert(canonical_sitemap_key(&final_url));
                discovered_count = 1;
                fetched_count = 1;
                fetch_attempts = 1;
                let mut next_wave = Vec::new();
                process_doc(
                    &final_url,
                    0,
                    &xml,
                    &mut next_wave,
                    &mut visited,
                    &mut discovered_count,
                    &mut child_sitemaps,
                    &mut is_index,
                    &mut truncated,
                    &mut urls,
                    &mut seen_urls,
                );
                current_wave = next_wave;
                break;
            }
        }
    } else {
        primary_url = root_seeds[0].clone();
        discovered_count = root_seeds.len() as u64;
        if root_seeds.len() > 1 {
            is_index = true;
            for seed in &root_seeds {
                if child_sitemaps.len() < MAX_CHILD_SITEMAP_LIST {
                    child_sitemaps.push(seed.clone());
                }
            }
        }
        for seed in root_seeds {
            current_wave.push((seed, 0));
        }
    }

    // 2. Breadth-first wave traversal with bounded concurrency.
    let concurrency = limits.concurrency.max(1);
    while !current_wave.is_empty() {
        if urls.len() >= limits.max_urls {
            truncated = true;
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            truncated = true;
            break;
        }
        let remaining_files = limits.max_files.saturating_sub(fetch_attempts);
        if remaining_files == 0 {
            truncated = true;
            break;
        }
        if current_wave.len() > remaining_files {
            current_wave.truncate(remaining_files);
            truncated = true;
        }
        fetch_attempts += current_wave.len();

        let wave = std::mem::take(&mut current_wave);
        let remaining_time = deadline.saturating_duration_since(now);
        let wave_fut = stream::iter(wave)
            .map(|(url, depth)| {
                let fut = fetcher(url.clone());
                async move { (url, depth, fut.await) }
            })
            .buffered(concurrency)
            .collect::<Vec<_>>();

        let results = match tokio::time::timeout(remaining_time, wave_fut).await {
            Ok(res) => res,
            Err(_) => {
                truncated = true;
                break;
            }
        };

        let mut next_wave = Vec::new();
        for (requested_url, depth, (final_url, status, body)) in results {
            if primary_status.is_none() && requested_url == primary_url {
                primary_url = final_url.clone();
                primary_status = status;
            }
            visited.insert(canonical_sitemap_key(&final_url));
            if let Some(xml) = body {
                fetched_count += 1;
                process_doc(
                    &final_url,
                    depth,
                    &xml,
                    &mut next_wave,
                    &mut visited,
                    &mut discovered_count,
                    &mut child_sitemaps,
                    &mut is_index,
                    &mut truncated,
                    &mut urls,
                    &mut seen_urls,
                );
            }
        }
        current_wave = next_wave;
    }

    SitemapCrawlOutcome {
        primary_url,
        primary_status,
        urls,
        meta: SitemapCrawlMeta {
            is_index,
            sitemaps_discovered: discovered_count,
            sitemaps_fetched: fetched_count,
            child_sitemaps,
            truncated,
        },
    }
}

/// Executes an SSRF-safe GEO readiness audit (`robots.txt`, `llms.txt`, `llms-full.txt`,
/// `sitemap.xml` / routed `<sitemapindex>` trees) and correlates it against Trackdock's
/// live crawler telemetry for `range`.
pub async fn run_site_geo_audit(
    meta: &Arc<dyn MetadataStore>,
    events: &Arc<dyn EventStore>,
    project_id: Uuid,
    range: &DateRange,
    override_origin: Option<&str>,
) -> TrackdockResult<GeoAuditResult> {
    range.validate()?;

    let raw_target = match override_origin.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v.to_string(),
        None => meta
            .get_project(project_id)
            .await?
            .map(|p| p.domain)
            .filter(|d| !d.trim().is_empty())
            .ok_or_else(|| {
                TrackdockError::InvalidInput(
                    "configure a project domain or provide an origin URL to run a GEO audit".into(),
                )
            })?,
    };

    let (origin, host) = normalize_audit_origin(&raw_target)?;
    // Enforce SSRF validation up front so disallowed targets return 400 InvalidInput.
    trackdock_worker::validate_outbound_webhook_url(&origin)
        .await
        .map_err(TrackdockError::InvalidInput)?;

    let client = build_audit_http_client();
    let robots_url = format!("{origin}/robots.txt");
    let llms_url = format!("{origin}/llms.txt");
    let llms_full_url = format!("{origin}/llms-full.txt");

    let geo_pages_query = GeoPagesQuery {
        project_id,
        range: range.clone(),
        limit: MAX_SITEMAP_URLS as u32,
    };

    let (
        (robots_final_url, robots_status, robots_body),
        (llms_final_url, llms_status, llms_body),
        llms_full_status,
        summary_res,
        pages_res,
    ) = tokio::join!(
        fetch_bounded_text(&client, &robots_url, &host, MAX_ROBOTS_BYTES, true, false),
        fetch_bounded_text(&client, &llms_url, &host, MAX_LLMS_BYTES, true, false),
        check_status_only(&client, &llms_full_url, &host),
        events.query_crawler_summary(project_id, range),
        events.query_geo_pages(&geo_pages_query),
    );

    let summary = summary_res?;
    let pages = pages_res?;

    let robots_sitemaps = robots_body
        .as_deref()
        .map(|body| parse_robots_txt(body).0)
        .unwrap_or_default();

    let sitemap_outcome = crawl_sitemaps_with_fetcher(
        &origin,
        &host,
        &robots_sitemaps,
        SitemapCrawlLimits::default(),
        |target_url| {
            let client = client.clone();
            let host = host.clone();
            async move {
                fetch_bounded_text(&client, &target_url, &host, MAX_SITEMAP_BYTES, true, true).await
            }
        },
    )
    .await;

    Ok(build_geo_audit_result(
        &origin,
        &host,
        Utc::now().timestamp_millis(),
        robots_final_url,
        robots_status,
        robots_body.as_deref(),
        llms_final_url,
        llms_status,
        llms_body.as_deref(),
        llms_full_status,
        sitemap_outcome.primary_url,
        sitemap_outcome.primary_status,
        &sitemap_outcome.urls,
        Some(&sitemap_outcome.meta),
        &summary,
        &pages.pages,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::collections::HashMap;
    use std::io::Write;

    #[tokio::test]
    async fn traverses_multi_level_routed_sitemap_index_beyond_three_children_with_cycles_and_queries()
    {
        let mut fixtures: HashMap<String, (u16, String)> = HashMap::new();

        // Root index routes to 5 child sitemaps: 1 nested sub-index, 2 query-routed sitemaps,
        // 1 relative path sitemap, 1 cross-origin sitemap (must be ignored), and 1 cycle back to root.
        fixtures.insert(
            "https://example.test/sitemap.xml".into(),
            (
                200,
                r#"<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://example.test/en/sitemap.xml</loc></sitemap>
  <sitemap><loc>https://example.test/sitemap-posts.xml?page=1</loc></sitemap>
  <sitemap><loc>https://example.test/sitemap-posts.xml?page=2</loc></sitemap>
  <sitemap><loc>/sitemaps/changelog.xml</loc></sitemap>
  <sitemap><loc>https://other.test/sitemap.xml</loc></sitemap>
  <sitemap><loc>https://example.test/sitemap.xml</loc></sitemap>
</sitemapindex>"#
                    .into(),
            ),
        );

        // Nested sub-index routes to 2 leaf sitemaps + cycles back to root.
        fixtures.insert(
            "https://example.test/en/sitemap.xml".into(),
            (
                200,
                r#"<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sm:sitemap><sm:loc>https://example.test/en/docs-sitemap.xml</sm:loc></sm:sitemap>
  <sm:sitemap><sm:loc>https://example.test/en/guides-sitemap.xml</sm:loc></sm:sitemap>
  <sm:sitemap><sm:loc>https://example.test/sitemap.xml</sm:loc></sm:sitemap>
</sm:sitemapindex>"#
                    .into(),
            ),
        );

        fixtures.insert(
            "https://example.test/en/docs-sitemap.xml".into(),
            (
                200,
                r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.test/en/docs/intro</loc></url>
  <url><loc>https://example.test/en/docs/install</loc></url>
</urlset>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://example.test/en/guides-sitemap.xml".into(),
            (
                200,
                r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.test/en/guides/geo</loc></url>
</urlset>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://example.test/sitemap-posts.xml?page=1".into(),
            (
                200,
                r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.test/blog/post-1</loc></url>
</urlset>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://example.test/sitemap-posts.xml?page=2".into(),
            (
                200,
                r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.test/blog/post-2</loc></url>
</urlset>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://example.test/sitemaps/changelog.xml".into(),
            (
                200,
                r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.test/changelog</loc></url>
</urlset>"#
                    .into(),
            ),
        );

        let fixtures = Arc::new(fixtures);
        let outcome = crawl_sitemaps_with_fetcher(
            "https://example.test",
            "example.test",
            &["https://example.test/sitemap.xml".into()],
            SitemapCrawlLimits::default(),
            |url| {
                let fixtures = fixtures.clone();
                async move {
                    match fixtures.get(&url) {
                        Some((status, body)) => (url, Some(*status), Some(body.clone())),
                        None => (url, Some(404), None),
                    }
                }
            },
        )
        .await;

        assert_eq!(outcome.primary_status, Some(200));
        assert!(outcome.meta.is_index);
        assert!(!outcome.meta.truncated);
        assert_eq!(outcome.meta.sitemaps_discovered, 7);
        assert_eq!(outcome.meta.sitemaps_fetched, 7);
        assert_eq!(outcome.urls.len(), 6);
        assert!(outcome.urls.contains(&"https://example.test/en/docs/intro".to_string()));
        assert!(outcome.urls.contains(&"https://example.test/en/docs/install".to_string()));
        assert!(outcome.urls.contains(&"https://example.test/en/guides/geo".to_string()));
        assert!(outcome.urls.contains(&"https://example.test/blog/post-1".to_string()));
        assert!(outcome.urls.contains(&"https://example.test/blog/post-2".to_string()));
        assert!(outcome.urls.contains(&"https://example.test/changelog".to_string()));
        // Child sitemap XML URLs must never leak into content page URLs.
        assert!(!outcome.urls.iter().any(|u| u.ends_with(".xml")));
    }

    #[tokio::test]
    async fn crawls_all_robots_sitemaps_and_falls_back_to_sitemap_index_xml() {
        let mut fixtures: HashMap<String, (u16, String)> = HashMap::new();
        fixtures.insert(
            "https://example.test/sitemap-pages.xml".into(),
            (
                200,
                r#"<urlset><url><loc>https://example.test/</loc></url></urlset>"#.into(),
            ),
        );
        fixtures.insert(
            "https://example.test/sitemap-blog.xml".into(),
            (
                200,
                r#"<urlset><url><loc>https://example.test/blog/launch</loc></url></urlset>"#.into(),
            ),
        );
        let fixtures = Arc::new(fixtures);
        let multi = crawl_sitemaps_with_fetcher(
            "https://example.test",
            "example.test",
            &[
                "https://example.test/sitemap-pages.xml".into(),
                "https://example.test/sitemap-blog.xml".into(),
            ],
            SitemapCrawlLimits::default(),
            |url| {
                let fixtures = fixtures.clone();
                async move {
                    match fixtures.get(&url) {
                        Some((s, b)) => (url, Some(*s), Some(b.clone())),
                        None => (url, Some(404), None),
                    }
                }
            },
        )
        .await;
        assert!(multi.meta.is_index);
        assert_eq!(multi.meta.sitemaps_fetched, 2);
        assert_eq!(multi.urls.len(), 2);

        // Fallback when robots.txt has no Sitemap and `/sitemap.xml` is 404,
        // while `/sitemap-index.xml` routes to a child urlset.
        let mut fb_fixtures: HashMap<String, (u16, String)> = HashMap::new();
        fb_fixtures.insert(
            "https://example.test/sitemap-index.xml".into(),
            (
                200,
                r#"<sitemapindex><sitemap><loc>https://example.test/sitemap-0.xml</loc></sitemap></sitemapindex>"#
                    .into(),
            ),
        );
        fb_fixtures.insert(
            "https://example.test/sitemap-0.xml".into(),
            (
                200,
                r#"<urlset><url><loc>https://example.test/docs</loc></url></urlset>"#.into(),
            ),
        );
        let fb_fixtures = Arc::new(fb_fixtures);
        let fb = crawl_sitemaps_with_fetcher(
            "https://example.test",
            "example.test",
            &[],
            SitemapCrawlLimits::default(),
            |url| {
                let fb_fixtures = fb_fixtures.clone();
                async move {
                    match fb_fixtures.get(&url) {
                        Some((s, b)) => (url, Some(*s), Some(b.clone())),
                        None => (url, Some(404), None),
                    }
                }
            },
        )
        .await;
        assert_eq!(fb.primary_url, "https://example.test/sitemap-index.xml");
        assert_eq!(fb.primary_status, Some(200));
        assert!(fb.meta.is_index);
        assert_eq!(fb.meta.sitemaps_fetched, 2);
        assert_eq!(fb.urls, vec!["https://example.test/docs"]);
    }

    #[tokio::test]
    async fn enforces_depth_and_file_caps_without_leaking_index_urls_into_pages() {
        let mut fixtures: HashMap<String, (u16, String)> = HashMap::new();
        fixtures.insert(
            "https://example.test/sitemap.xml".into(),
            (
                200,
                r#"<sitemapindex>
  <sitemap><loc>https://example.test/sub-index.xml</loc></sitemap>
  <sitemap><loc>https://example.test/leaf-1.xml</loc></sitemap>
  <sitemap><loc>https://example.test/leaf-2.xml</loc></sitemap>
</sitemapindex>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://example.test/sub-index.xml".into(),
            (
                200,
                r#"<sitemapindex>
  <sitemap><loc>https://example.test/too-deep.xml</loc></sitemap>
</sitemapindex>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://example.test/leaf-1.xml".into(),
            (
                200,
                r#"<urlset><url><loc>https://example.test/p1</loc></url></urlset>"#.into(),
            ),
        );
        fixtures.insert(
            "https://example.test/leaf-2.xml".into(),
            (
                200,
                r#"<urlset><url><loc>https://example.test/p2</loc></url></urlset>"#.into(),
            ),
        );
        let fixtures = Arc::new(fixtures);
        let outcome = crawl_sitemaps_with_fetcher(
            "https://example.test",
            "example.test",
            &["https://example.test/sitemap.xml".into()],
            SitemapCrawlLimits {
                max_files: 3,
                max_depth: 1,
                max_urls: 100,
                concurrency: 2,
                budget: Duration::from_secs(5),
            },
            |url| {
                let fixtures = fixtures.clone();
                async move {
                    match fixtures.get(&url) {
                        Some((s, b)) => (url, Some(*s), Some(b.clone())),
                        None => (url, Some(404), None),
                    }
                }
            },
        )
        .await;

        assert!(outcome.meta.truncated);
        assert_eq!(outcome.meta.sitemaps_fetched, 3);
        // `too-deep.xml` and `leaf-2.xml` must NOT leak into page URLs.
        assert_eq!(outcome.urls, vec!["https://example.test/p1"]);
    }

    #[test]
    fn decodes_gzipped_sitemap_and_enforces_decompressed_size_cap() {
        let xml = r#"<urlset><url><loc>https://example.test/gz-page</loc></url></urlset>"#;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(xml.as_bytes()).unwrap();
        let gz_bytes = encoder.finish().unwrap();

        let decoded = decode_response_bytes(&gz_bytes, true, 1024).expect("gzip decode");
        let (is_index, urls) = parse_sitemap_xml(&decoded);
        assert!(!is_index);
        assert_eq!(urls, vec!["https://example.test/gz-page"]);

        // Capped decompression must not exceed max_decompressed bytes.
        let capped = decode_response_bytes(&gz_bytes, true, 16).expect("capped decode");
        assert!(capped.len() <= 16);
    }

    #[test]
    fn resolves_same_origin_and_rejects_cross_origin_or_credential_urls() {
        assert_eq!(
            resolve_same_origin_url(
                "https://example.test/sitemaps/index.xml",
                "posts.xml?page=2#frag",
                "example.test"
            ),
            Some("https://example.test/sitemaps/posts.xml?page=2".into())
        );
        assert_eq!(
            resolve_same_origin_url(
                "https://example.test/sitemap.xml",
                "https://www.example.test/sitemap-0.xml",
                "example.test"
            ),
            Some("https://www.example.test/sitemap-0.xml".into())
        );
        assert_eq!(
            resolve_same_origin_url(
                "https://example.test/sitemap.xml",
                "https://evil.test/sitemap.xml",
                "example.test"
            ),
            None
        );
        assert_eq!(
            resolve_same_origin_url(
                "https://example.test/sitemap.xml",
                "https://user:pass@example.test/sitemap.xml",
                "example.test"
            ),
            None
        );

        // Sitemap file fetches allow strict descendant subdomains (e.g. sitemaps.example.test)
        // while rejecting sibling subdomains on shared hosting (e.g. victim.github.io).
        assert_eq!(
            resolve_sitemap_fetch_url(
                "https://www.example.test/robots.txt",
                "https://sitemaps.example.test/index.xml",
                "www.example.test"
            ),
            Some("https://sitemaps.example.test/index.xml".into())
        );
        assert_eq!(
            resolve_sitemap_fetch_url(
                "https://myorg.github.io/robots.txt",
                "https://victim.github.io/sitemap.xml",
                "myorg.github.io"
            ),
            None
        );
    }

    #[tokio::test]
    async fn supports_subdomain_sitemaps_wp_fallback_rss_atom_and_hreflang() {
        // 1. Subdomain-hosted sitemap index routing to CDN child sitemaps + RSS feed + hreflang
        let mut fixtures: HashMap<String, (u16, String)> = HashMap::new();
        fixtures.insert(
            "https://sitemaps.example.test/root.xml".into(),
            (
                200,
                r#"<sitemapindex>
  <sitemap><loc>https://cdn.example.test/docs.xml</loc></sitemap>
  <sitemap><loc>https://cdn.example.test/rss.xml</loc></sitemap>
  <sitemap><loc>https://evil.test/sitemap.xml</loc></sitemap>
</sitemapindex>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://cdn.example.test/docs.xml".into(),
            (
                200,
                r#"<urlset xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>https://example.test/en/docs</loc>
    <xhtml:link rel="alternate" hreflang="zh-CN" href="https://example.test/zh/docs"/>
  </url>
</urlset>"#
                    .into(),
            ),
        );
        fixtures.insert(
            "https://cdn.example.test/rss.xml".into(),
            (
                200,
                r#"<rss version="2.0"><channel><item><link>https://example.test/blog/hello</link></item></channel></rss>"#
                    .into(),
            ),
        );
        let fixtures = Arc::new(fixtures);
        let outcome = crawl_sitemaps_with_fetcher(
            "https://example.test",
            "example.test",
            &["https://sitemaps.example.test/root.xml".into()],
            SitemapCrawlLimits::default(),
            |url| {
                let fixtures = fixtures.clone();
                async move {
                    match fixtures.get(&url) {
                        Some((s, b)) => (url, Some(*s), Some(b.clone())),
                        None => (url, Some(404), None),
                    }
                }
            },
        )
        .await;
        assert!(outcome.meta.is_index);
        assert_eq!(outcome.meta.sitemaps_fetched, 3);
        assert_eq!(
            outcome.urls,
            vec![
                "https://example.test/en/docs",
                "https://example.test/zh/docs",
                "https://example.test/blog/hello",
            ]
        );

        // 2. Fallback to /wp-sitemap.xml when /sitemap.xml and /sitemap-index.xml are 404
        let mut wp_fixtures: HashMap<String, (u16, String)> = HashMap::new();
        wp_fixtures.insert(
            "https://example.test/wp-sitemap.xml".into(),
            (
                200,
                r#"<sitemapindex><sitemap><loc>https://example.test/wp-sitemap-posts-post-1.xml</loc></sitemap></sitemapindex>"#
                    .into(),
            ),
        );
        wp_fixtures.insert(
            "https://example.test/wp-sitemap-posts-post-1.xml".into(),
            (
                200,
                r#"<urlset><url><loc>https://example.test/hello-world</loc></url></urlset>"#
                    .into(),
            ),
        );
        let wp_fixtures = Arc::new(wp_fixtures);
        let wp = crawl_sitemaps_with_fetcher(
            "https://example.test",
            "example.test",
            &[],
            SitemapCrawlLimits::default(),
            |url| {
                let wp_fixtures = wp_fixtures.clone();
                async move {
                    match wp_fixtures.get(&url) {
                        Some((s, b)) => (url, Some(*s), Some(b.clone())),
                        None => (url, Some(404), None),
                    }
                }
            },
        )
        .await;
        assert_eq!(wp.primary_url, "https://example.test/wp-sitemap.xml");
        assert_eq!(wp.urls, vec!["https://example.test/hello-world"]);
    }
}
