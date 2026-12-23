use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use trackdock_core::{
    build_geo_audit_result, parse_robots_txt, parse_sitemap_xml, same_origin_sitemap_path,
    DateRange, EventStore, GeoAuditResult, GeoPagesQuery, MetadataStore, TrackdockError,
    TrackdockResult,
};
use uuid::Uuid;

const MAX_ROBOTS_BYTES: usize = 256 * 1024;
const MAX_LLMS_BYTES: usize = 512 * 1024;
const MAX_SITEMAP_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHILD_SITEMAPS: usize = 3;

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
    // Disabling redirects prevents an attacker-controlled public domain from bouncing
    // the audit fetcher onto loopback or cloud metadata IPs.
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .user_agent(concat!("Trackdock-GEO-Audit/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

async fn fetch_bounded_text(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> (Option<u16>, Option<String>) {
    // Re-validate every outbound URL against SSRF rules before opening any socket.
    if trackdock_worker::validate_outbound_webhook_url(url)
        .await
        .is_err()
    {
        return (None, None);
    }
    let Ok(mut resp) = client.get(url).send().await else {
        return (None, None);
    };
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return (Some(status), None);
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
    let text = String::from_utf8_lossy(&buf).into_owned();
    (Some(status), Some(text))
}

async fn check_status_only(client: &reqwest::Client, url: &str) -> Option<u16> {
    if trackdock_worker::validate_outbound_webhook_url(url)
        .await
        .is_err()
    {
        return None;
    }
    if let Ok(resp) = client.head(url).send().await {
        let code = resp.status().as_u16();
        if code != 405 && code != 501 {
            return Some(code);
        }
    }
    client.get(url).send().await.ok().map(|r| r.status().as_u16())
}

/// Executes an SSRF-safe GEO readiness audit (`robots.txt`, `llms.txt`, `llms-full.txt`,
/// `sitemap.xml`) and correlates it against Trackdock's live crawler telemetry for `range`.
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
        limit: 200,
    };

    let (
        (robots_status, robots_body),
        (llms_status, llms_body),
        llms_full_status,
        summary_res,
        pages_res,
    ) = tokio::join!(
        fetch_bounded_text(&client, &robots_url, MAX_ROBOTS_BYTES),
        fetch_bounded_text(&client, &llms_url, MAX_LLMS_BYTES),
        check_status_only(&client, &llms_full_url),
        events.query_crawler_summary(project_id, range),
        events.query_geo_pages(&geo_pages_query),
    );

    let summary = summary_res?;
    let pages = pages_res?;

    // Discover same-origin sitemap URL from robots.txt, falling back to `<origin>/sitemap.xml`.
    let sitemap_url = robots_body
        .as_deref()
        .and_then(|body| {
            let (sitemaps, _) = parse_robots_txt(body);
            sitemaps
                .into_iter()
                .find(|u| same_origin_sitemap_path(u, &host).is_some())
        })
        .unwrap_or_else(|| format!("{origin}/sitemap.xml"));

    let (sitemap_status, sitemap_body) =
        fetch_bounded_text(&client, &sitemap_url, MAX_SITEMAP_BYTES).await;

    let mut sitemap_urls = Vec::new();
    if let Some(ref xml) = sitemap_body {
        let (is_index, locs) = parse_sitemap_xml(xml);
        if is_index {
            for child_url in locs
                .into_iter()
                .filter(|u| same_origin_sitemap_path(u, &host).is_some())
                .take(MAX_CHILD_SITEMAPS)
            {
                let (_, child_xml) =
                    fetch_bounded_text(&client, &child_url, MAX_SITEMAP_BYTES).await;
                if let Some(cxml) = child_xml {
                    let (_, child_locs) = parse_sitemap_xml(&cxml);
                    sitemap_urls.extend(child_locs);
                    if sitemap_urls.len() >= 5_000 {
                        sitemap_urls.truncate(5_000);
                        break;
                    }
                }
            }
        } else {
            sitemap_urls = locs;
        }
    }

    Ok(build_geo_audit_result(
        &origin,
        &host,
        Utc::now().timestamp_millis(),
        robots_url,
        robots_status,
        robots_body.as_deref(),
        llms_url,
        llms_status,
        llms_body.as_deref(),
        llms_full_status,
        sitemap_url,
        sitemap_status,
        &sitemap_urls,
        &summary,
        &pages.pages,
    ))
}
