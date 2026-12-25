use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{normalize_geo_path, GeoPageRow, PageStatRow};

/// Encrypted OAuth2 connection record stored per project in `MetadataStore`.
/// Tokens are encrypted at rest with AES-256-GCM derived from `auth_secret` and must never
/// be serialized to API responses.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectGscConnectionRecord {
    pub id: Uuid,
    pub project_id: Uuid,
    pub google_email: String,
    pub site_url: Option<String>,
    pub brand_terms: String,
    pub encrypted_refresh_token: String,
    pub encrypted_access_token: Option<String>,
    pub token_expires_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Public-safe status DTO returned by `GET /v1/gsc/status`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscStatusDto {
    pub oauth_configured: bool,
    pub connected: bool,
    pub google_email: Option<String>,
    pub site_url: Option<String>,
    pub brand_terms: String,
    pub updated_at_ms: Option<i64>,
    /// Effective OAuth callback URI that Trackdock sends to Google (helps diagnose/configure Google Console).
    #[serde(default)]
    pub redirect_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GscSiteEntry {
    pub site_url: String,
    pub permission_level: String,
}

/// Raw Search Analytics row parsed from Google Search Console API responses.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscRawRow {
    pub keys: Vec<String>,
    pub clicks: f64,
    pub impressions: f64,
    /// Fractional CTR (`0.0..=1.0`) returned by GSC API.
    pub ctr: f64,
    pub position: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscOverviewMetrics {
    pub clicks: f64,
    pub impressions: f64,
    /// Percentage (`0.0..=100.0`).
    pub ctr_pct: f64,
    pub avg_position: f64,
    pub prev_clicks: f64,
    pub prev_impressions: f64,
    pub prev_ctr_pct: f64,
    pub prev_avg_position: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscDailyPoint {
    pub date: String,
    pub clicks: f64,
    pub impressions: f64,
    pub ctr_pct: f64,
    pub position: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscSegmentSummary {
    pub clicks: f64,
    pub impressions: f64,
    pub ctr_pct: f64,
    pub avg_position: f64,
    pub query_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscBrandedSplit {
    pub terms: Vec<String>,
    pub branded: GscSegmentSummary,
    pub non_branded: GscSegmentSummary,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscQueryRow {
    pub query: String,
    pub branded: bool,
    pub clicks: f64,
    pub impressions: f64,
    pub ctr_pct: f64,
    pub position: f64,
    pub prev_clicks: f64,
    pub prev_impressions: f64,
    pub clicks_delta: f64,
    pub position_delta: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GscOpportunityKind {
    /// Position 4..=15 with meaningful impressions — quick win to push into top 3.
    StrikeZone,
    /// Position <= 5 with CTR well below position benchmark — title/meta snippet win.
    LowCtr,
    /// Largest positive click momentum vs previous period.
    Rising,
    /// Largest click drop vs previous period.
    Falling,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GscOpportunity {
    pub kind: GscOpportunityKind,
    pub query: String,
    pub clicks: f64,
    pub impressions: f64,
    pub ctr_pct: f64,
    pub position: f64,
    pub clicks_delta: f64,
    pub position_delta: f64,
    pub expected_ctr_pct: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeoGeoSignal {
    /// High/growing Google impressions without ranking loss, yet CTR dropped materially —
    /// classic Google AI Overview / zero-click SERP capture pattern.
    AiOverviewRisk,
    /// Strong Google organic clicks with zero AI search referrals yet.
    SeoStrongGeoWeak,
    /// AI search referrals outpacing or succeeding despite minimal Google clicks.
    GeoLeadingSeo,
    #[default]
    Balanced,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscPageInsight {
    pub path: String,
    pub clicks: f64,
    pub impressions: f64,
    pub ctr_pct: f64,
    pub position: f64,
    pub prev_clicks: f64,
    pub prev_impressions: f64,
    pub prev_ctr_pct: f64,
    pub prev_position: f64,
    // Trackdock onsite + GEO + revenue metrics aligned by normalized path
    pub site_sessions: u64,
    pub site_bounce_rate: f64,
    pub site_avg_duration_ms: f64,
    pub ai_crawler_hits: u64,
    pub ai_sessions: u64,
    pub ai_revenue_events: u64,
    pub ai_revenue: f64,
    pub ai_revenue_by_currency: BTreeMap<String, f64>,
    pub signal: SeoGeoSignal,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscDimensionRow {
    pub key: String,
    pub clicks: f64,
    pub impressions: f64,
    pub ctr_pct: f64,
    pub position: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GscReportResult {
    pub site_url: String,
    pub start_date: String,
    pub end_date: String,
    pub overview: GscOverviewMetrics,
    pub daily: Vec<GscDailyPoint>,
    pub branded_split: GscBrandedSplit,
    pub queries: Vec<GscQueryRow>,
    pub opportunities: Vec<GscOpportunity>,
    pub pages: Vec<GscPageInsight>,
    pub devices: Vec<GscDimensionRow>,
    pub countries: Vec<GscDimensionRow>,
    pub synced_at_ms: i64,
}

/// Normalizes a full GSC page URL (e.g. `https://example.com/docs/?ref=1`) into a path
/// aligned with Trackdock's `sessions.entry_path` and `ai_crawler_hits.path`.
pub fn normalize_gsc_page_path(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let path_part = match without_scheme.find('/') {
        Some(idx) => &without_scheme[idx..],
        None => "/",
    };
    let clean = path_part.split(['?', '#']).next().unwrap_or("/");
    let no_trailing = if clean.len() > 1 {
        clean.trim_end_matches('/')
    } else {
        clean
    };
    normalize_geo_path(no_trailing)
}

/// Derives effective brand keywords from explicit user config, falling back to project name
/// and root domain label so Branded vs Non-Branded splits work out of the box.
pub fn resolve_brand_terms(explicit_csv: &str, project_name: &str, domain: &str) -> Vec<String> {
    let mut terms: Vec<String> = explicit_csv
        .split([',', '\n', ';'])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() >= 2)
        .collect();
    if terms.is_empty() {
        let name = project_name.trim().to_ascii_lowercase();
        if name.len() >= 2 && name != "default project" {
            terms.push(name);
        }
        let clean_domain = domain
            .trim()
            .to_ascii_lowercase()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap_or("")
            .trim_start_matches("www.")
            .to_string();
        if let Some(label) = clean_domain.split('.').next() {
            if label.len() >= 2
                && !matches!(label, "example" | "localhost" | "app" | "www")
                && !terms.iter().any(|t| t == label)
            {
                terms.push(label.to_string());
            }
        }
    }
    terms.sort();
    terms.dedup();
    terms
}

fn is_branded_query(query: &str, brand_terms: &[String]) -> bool {
    if brand_terms.is_empty() {
        return false;
    }
    let lc = query.to_ascii_lowercase();
    brand_terms.iter().any(|term| lc.contains(term))
}

/// Conservative CTR benchmark (%) by average top-5 organic position.
fn expected_top_ctr_pct(position: f64) -> f64 {
    if position <= 1.5 {
        22.0
    } else if position <= 2.5 {
        12.0
    } else if position <= 3.5 {
        8.0
    } else if position <= 5.0 {
        5.0
    } else {
        3.0
    }
}

fn aggregate_rows(rows: &[GscRawRow]) -> (f64, f64, f64, f64) {
    let mut clicks = 0.0;
    let mut impressions = 0.0;
    let mut weighted_pos = 0.0;
    for r in rows {
        clicks += r.clicks.max(0.0);
        let imp = r.impressions.max(0.0);
        impressions += imp;
        weighted_pos += r.position.max(0.0) * imp;
    }
    let ctr_pct = if impressions > 0.0 {
        (clicks / impressions) * 100.0
    } else {
        0.0
    };
    let avg_pos = if impressions > 0.0 {
        weighted_pos / impressions
    } else {
        0.0
    };
    (clicks, impressions, ctr_pct, avg_pos)
}

/// Classifies the cross-channel SEO × GEO signal for a page.
pub fn classify_seo_geo_signal(
    clicks: f64,
    impressions: f64,
    ctr_pct: f64,
    position: f64,
    prev_impressions: f64,
    prev_ctr_pct: f64,
    prev_position: f64,
    ai_sessions: u64,
) -> SeoGeoSignal {
    // AI Overview / zero-click capture: meaningful impressions that stayed flat or grew,
    // ranking did not meaningfully worsen (<= +1.5 spots), yet CTR dropped by >= 25% relative
    // (and at least 1.5 percentage points).
    let impressions_held = prev_impressions >= 50.0 && impressions >= prev_impressions * 0.85;
    let rank_held = prev_position > 0.0 && position <= prev_position + 1.5;
    let ctr_fell = prev_ctr_pct >= 2.0
        && ctr_pct <= prev_ctr_pct * 0.75
        && (prev_ctr_pct - ctr_pct) >= 1.5;
    if impressions_held && rank_held && ctr_fell {
        return SeoGeoSignal::AiOverviewRisk;
    }
    if clicks >= 10.0 && ai_sessions == 0 {
        return SeoGeoSignal::SeoStrongGeoWeak;
    }
    if ai_sessions >= 3 && (clicks < 5.0 || ai_sessions as f64 > clicks * 1.5) {
        return SeoGeoSignal::GeoLeadingSeo;
    }
    SeoGeoSignal::Balanced
}

/// Pure, network-free assembler combining raw GSC Search Analytics rows (current + previous)
/// with Trackdock's onsite pages & GEO page matrix into a complete [`GscReportResult`].
#[allow(clippy::too_many_arguments)]
pub fn build_gsc_report(
    site_url: String,
    start_date: String,
    end_date: String,
    synced_at_ms: i64,
    brand_terms: Vec<String>,
    curr_daily: &[GscRawRow],
    prev_daily: &[GscRawRow],
    curr_queries: &[GscRawRow],
    prev_queries: &[GscRawRow],
    curr_pages: &[GscRawRow],
    prev_pages: &[GscRawRow],
    devices: &[GscRawRow],
    countries: &[GscRawRow],
    site_pages: &[PageStatRow],
    geo_pages: &[GeoPageRow],
) -> GscReportResult {
    // 1. Overview KPIs + daily trend
    let (clicks, impressions, ctr_pct, avg_position) = aggregate_rows(curr_daily);
    let (prev_clicks, prev_impressions, prev_ctr_pct, prev_avg_position) =
        aggregate_rows(prev_daily);
    let overview = GscOverviewMetrics {
        clicks,
        impressions,
        ctr_pct,
        avg_position,
        prev_clicks,
        prev_impressions,
        prev_ctr_pct,
        prev_avg_position,
    };

    let mut daily: Vec<GscDailyPoint> = curr_daily
        .iter()
        .filter_map(|r| {
            let date = r.keys.first()?.trim().to_string();
            if date.is_empty() {
                return None;
            }
            Some(GscDailyPoint {
                date,
                clicks: r.clicks.max(0.0),
                impressions: r.impressions.max(0.0),
                ctr_pct: (r.ctr * 100.0).clamp(0.0, 100.0),
                position: r.position.max(0.0),
            })
        })
        .collect();
    daily.sort_by(|a, b| a.date.cmp(&b.date));

    // 2. Queries + Branded vs Non-Branded + Opportunities
    let prev_q_map: HashMap<&str, &GscRawRow> = prev_queries
        .iter()
        .filter_map(|r| Some((r.keys.first()?.as_str(), r)))
        .collect();

    let mut branded_clicks = 0.0;
    let mut branded_imp = 0.0;
    let mut branded_wpos = 0.0;
    let mut branded_cnt = 0u64;
    let mut non_clicks = 0.0;
    let mut non_imp = 0.0;
    let mut non_wpos = 0.0;
    let mut non_cnt = 0u64;

    let mut queries: Vec<GscQueryRow> = curr_queries
        .iter()
        .filter_map(|r| {
            let q = r.keys.first()?.trim().to_string();
            if q.is_empty() {
                return None;
            }
            let branded = is_branded_query(&q, &brand_terms);
            let imp = r.impressions.max(0.0);
            let clk = r.clicks.max(0.0);
            let pos = r.position.max(0.0);
            if branded {
                branded_clicks += clk;
                branded_imp += imp;
                branded_wpos += pos * imp;
                branded_cnt += 1;
            } else {
                non_clicks += clk;
                non_imp += imp;
                non_wpos += pos * imp;
                non_cnt += 1;
            }
            let prev = prev_q_map.get(q.as_str()).copied();
            let prev_clicks = prev.map(|p| p.clicks.max(0.0)).unwrap_or(0.0);
            let prev_impressions = prev.map(|p| p.impressions.max(0.0)).unwrap_or(0.0);
            // Positive position_delta means rank improved (e.g. from #8 to #3 => +5.0).
            let position_delta = prev
                .filter(|p| p.position > 0.0 && pos > 0.0)
                .map(|p| p.position - pos)
                .unwrap_or(0.0);
            Some(GscQueryRow {
                query: q,
                branded,
                clicks: clk,
                impressions: imp,
                ctr_pct: (r.ctr * 100.0).clamp(0.0, 100.0),
                position: pos,
                prev_clicks,
                prev_impressions,
                clicks_delta: clk - prev_clicks,
                position_delta,
            })
        })
        .collect();
    queries.sort_by(|a, b| {
        b.clicks
            .total_cmp(&a.clicks)
            .then_with(|| b.impressions.total_cmp(&a.impressions))
            .then_with(|| a.query.cmp(&b.query))
    });

    let branded_split = GscBrandedSplit {
        terms: brand_terms,
        branded: GscSegmentSummary {
            clicks: branded_clicks,
            impressions: branded_imp,
            ctr_pct: if branded_imp > 0.0 {
                (branded_clicks / branded_imp) * 100.0
            } else {
                0.0
            },
            avg_position: if branded_imp > 0.0 {
                branded_wpos / branded_imp
            } else {
                0.0
            },
            query_count: branded_cnt,
        },
        non_branded: GscSegmentSummary {
            clicks: non_clicks,
            impressions: non_imp,
            ctr_pct: if non_imp > 0.0 {
                (non_clicks / non_imp) * 100.0
            } else {
                0.0
            },
            avg_position: if non_imp > 0.0 {
                non_wpos / non_imp
            } else {
                0.0
            },
            query_count: non_cnt,
        },
    };

    // Build curated opportunities (max 15 per bucket)
    let mut opportunities = Vec::new();

    let mut strike: Vec<&GscQueryRow> = queries
        .iter()
        .filter(|q| q.position >= 4.0 && q.position <= 15.0 && q.impressions >= 20.0)
        .collect();
    strike.sort_by(|a, b| b.impressions.total_cmp(&a.impressions));
    for q in strike.into_iter().take(15) {
        opportunities.push(GscOpportunity {
            kind: GscOpportunityKind::StrikeZone,
            query: q.query.clone(),
            clicks: q.clicks,
            impressions: q.impressions,
            ctr_pct: q.ctr_pct,
            position: q.position,
            clicks_delta: q.clicks_delta,
            position_delta: q.position_delta,
            expected_ctr_pct: None,
        });
    }

    let mut low_ctr: Vec<(&GscQueryRow, f64)> = queries
        .iter()
        .filter_map(|q| {
            if q.position <= 0.0 || q.position > 5.0 || q.impressions < 30.0 {
                return None;
            }
            let expected = expected_top_ctr_pct(q.position);
            if q.ctr_pct < expected * 0.6 {
                Some((q, expected))
            } else {
                None
            }
        })
        .collect();
    low_ctr.sort_by(|a, b| b.0.impressions.total_cmp(&a.0.impressions));
    for (q, expected) in low_ctr.into_iter().take(15) {
        opportunities.push(GscOpportunity {
            kind: GscOpportunityKind::LowCtr,
            query: q.query.clone(),
            clicks: q.clicks,
            impressions: q.impressions,
            ctr_pct: q.ctr_pct,
            position: q.position,
            clicks_delta: q.clicks_delta,
            position_delta: q.position_delta,
            expected_ctr_pct: Some(expected),
        });
    }

    let mut rising: Vec<&GscQueryRow> = queries
        .iter()
        .filter(|q| q.clicks_delta >= 3.0)
        .collect();
    rising.sort_by(|a, b| b.clicks_delta.total_cmp(&a.clicks_delta));
    for q in rising.into_iter().take(10) {
        opportunities.push(GscOpportunity {
            kind: GscOpportunityKind::Rising,
            query: q.query.clone(),
            clicks: q.clicks,
            impressions: q.impressions,
            ctr_pct: q.ctr_pct,
            position: q.position,
            clicks_delta: q.clicks_delta,
            position_delta: q.position_delta,
            expected_ctr_pct: None,
        });
    }

    let mut falling: Vec<&GscQueryRow> = queries
        .iter()
        .filter(|q| q.clicks_delta <= -3.0)
        .collect();
    falling.sort_by(|a, b| a.clicks_delta.total_cmp(&b.clicks_delta));
    for q in falling.into_iter().take(10) {
        opportunities.push(GscOpportunity {
            kind: GscOpportunityKind::Falling,
            query: q.query.clone(),
            clicks: q.clicks,
            impressions: q.impressions,
            ctr_pct: q.ctr_pct,
            position: q.position,
            clicks_delta: q.clicks_delta,
            position_delta: q.position_delta,
            expected_ctr_pct: None,
        });
    }

    // 3. Pages correlated with Trackdock onsite + GEO + Revenue
    #[derive(Default)]
    struct PageAgg {
        clicks: f64,
        impressions: f64,
        weighted_pos: f64,
    }
    let fold_pages = |rows: &[GscRawRow]| -> HashMap<String, PageAgg> {
        let mut map: HashMap<String, PageAgg> = HashMap::new();
        for r in rows {
            let Some(url) = r.keys.first() else {
                continue;
            };
            let path = normalize_gsc_page_path(url);
            let e = map.entry(path).or_default();
            let imp = r.impressions.max(0.0);
            e.clicks += r.clicks.max(0.0);
            e.impressions += imp;
            e.weighted_pos += r.position.max(0.0) * imp;
        }
        map
    };
    let curr_p_map = fold_pages(curr_pages);
    let prev_p_map = fold_pages(prev_pages);

    let site_map: HashMap<String, &PageStatRow> = site_pages
        .iter()
        .map(|p| (normalize_gsc_page_path(&p.path), p))
        .collect();
    let geo_map: HashMap<String, &GeoPageRow> = geo_pages
        .iter()
        .map(|g| (normalize_gsc_page_path(&g.path), g))
        .collect();

    let mut all_paths: std::collections::BTreeSet<String> = curr_p_map.keys().cloned().collect();
    for (p, g) in &geo_map {
        if g.ai_sessions > 0 {
            all_paths.insert(p.clone());
        }
    }

    let mut pages: Vec<GscPageInsight> = all_paths
        .into_iter()
        .map(|path| {
            let curr = curr_p_map.get(&path);
            let prev = prev_p_map.get(&path);
            let clicks = curr.map(|c| c.clicks).unwrap_or(0.0);
            let impressions = curr.map(|c| c.impressions).unwrap_or(0.0);
            let ctr_pct = if impressions > 0.0 {
                (clicks / impressions) * 100.0
            } else {
                0.0
            };
            let position = curr
                .filter(|c| c.impressions > 0.0)
                .map(|c| c.weighted_pos / c.impressions)
                .unwrap_or(0.0);

            let prev_clicks = prev.map(|p| p.clicks).unwrap_or(0.0);
            let prev_impressions = prev.map(|p| p.impressions).unwrap_or(0.0);
            let prev_ctr_pct = if prev_impressions > 0.0 {
                (prev_clicks / prev_impressions) * 100.0
            } else {
                0.0
            };
            let prev_position = prev
                .filter(|p| p.impressions > 0.0)
                .map(|p| p.weighted_pos / p.impressions)
                .unwrap_or(0.0);

            let site = site_map.get(&path).copied();
            let geo = geo_map.get(&path).copied();
            let ai_sessions = geo.map(|g| g.ai_sessions).unwrap_or(0);
            let signal = classify_seo_geo_signal(
                clicks,
                impressions,
                ctr_pct,
                position,
                prev_impressions,
                prev_ctr_pct,
                prev_position,
                ai_sessions,
            );

            GscPageInsight {
                path,
                clicks,
                impressions,
                ctr_pct,
                position,
                prev_clicks,
                prev_impressions,
                prev_ctr_pct,
                prev_position,
                site_sessions: site.map(|s| s.sessions).unwrap_or(0),
                site_bounce_rate: site.map(|s| s.bounce_rate).unwrap_or(0.0),
                site_avg_duration_ms: site.map(|s| s.avg_duration_ms).unwrap_or(0.0),
                ai_crawler_hits: geo.map(|g| g.crawler_hits).unwrap_or(0),
                ai_sessions,
                ai_revenue_events: geo.map(|g| g.ai_revenue_events).unwrap_or(0),
                ai_revenue: geo.map(|g| g.ai_revenue).unwrap_or(0.0),
                ai_revenue_by_currency: geo
                    .map(|g| g.ai_revenue_by_currency.clone())
                    .unwrap_or_default(),
                signal,
            }
        })
        .collect();
    pages.sort_by(|a, b| {
        b.clicks
            .total_cmp(&a.clicks)
            .then_with(|| b.ai_sessions.cmp(&a.ai_sessions))
            .then_with(|| b.impressions.total_cmp(&a.impressions))
            .then_with(|| a.path.cmp(&b.path))
    });
    pages.truncate(100);

    let map_dims = |rows: &[GscRawRow]| -> Vec<GscDimensionRow> {
        let mut out: Vec<GscDimensionRow> = rows
            .iter()
            .filter_map(|r| {
                let key = r.keys.first()?.trim().to_string();
                if key.is_empty() {
                    return None;
                }
                Some(GscDimensionRow {
                    key,
                    clicks: r.clicks.max(0.0),
                    impressions: r.impressions.max(0.0),
                    ctr_pct: (r.ctr * 100.0).clamp(0.0, 100.0),
                    position: r.position.max(0.0),
                })
            })
            .collect();
        out.sort_by(|a, b| b.clicks.total_cmp(&a.clicks).then_with(|| a.key.cmp(&b.key)));
        out
    };

    GscReportResult {
        site_url,
        start_date,
        end_date,
        overview,
        daily,
        branded_split,
        queries,
        opportunities,
        pages,
        devices: map_dims(devices),
        countries: map_dims(countries).into_iter().take(20).collect(),
        synced_at_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_brand_terms_and_normalizes_gsc_paths() {
        assert_eq!(
            resolve_brand_terms("", "Trackdock", "https://analytics.trackdock.test"),
            vec!["analytics", "trackdock"]
        );
        assert_eq!(
            resolve_brand_terms("Acme, acme cloud", "Other", "example.test"),
            vec!["acme", "acme cloud"]
        );
        assert_eq!(
            normalize_gsc_page_path("https://example.test/docs/quickstart/?utm_source=x"),
            "/docs/quickstart"
        );
        assert_eq!(normalize_gsc_page_path("https://example.test/"), "/");
    }

    #[test]
    fn builds_gsc_report_with_branded_split_opportunities_and_seo_geo_signals() {
        let curr_daily = vec![GscRawRow {
            keys: vec!["2026-12-20".into()],
            clicks: 120.0,
            impressions: 2400.0,
            ctr: 0.05,
            position: 4.5,
        }];
        let prev_daily = vec![GscRawRow {
            keys: vec!["2026-12-13".into()],
            clicks: 100.0,
            impressions: 2000.0,
            ctr: 0.05,
            position: 5.5,
        }];
        let curr_queries = vec![
            // Branded query
            GscRawRow {
                keys: vec!["acme analytics".into()],
                clicks: 50.0,
                impressions: 120.0,
                ctr: 50.0 / 120.0,
                position: 1.2,
            },
            // Strike-zone opportunity (pos 7.5, 600 imp)
            GscRawRow {
                keys: vec!["rust product analytics".into()],
                clicks: 18.0,
                impressions: 600.0,
                ctr: 0.03,
                position: 7.5,
            },
            // Low-CTR top-5 opportunity (pos 2.0 -> expected 12%, actual 2%)
            GscRawRow {
                keys: vec!["self hosted analytics".into()],
                clicks: 8.0,
                impressions: 400.0,
                ctr: 0.02,
                position: 2.0,
            },
        ];
        let prev_queries = vec![GscRawRow {
            keys: vec!["rust product analytics".into()],
            clicks: 10.0,
            impressions: 400.0,
            ctr: 0.025,
            position: 10.5,
        }];
        let curr_pages = vec![
            // AI Overview risk: impressions grew (500 -> 600), rank steady (2.5 -> 2.6), CTR fell (10% -> 4%)
            GscRawRow {
                keys: vec!["https://example.test/blog/what-is-geo".into()],
                clicks: 24.0,
                impressions: 600.0,
                ctr: 0.04,
                position: 2.6,
            },
            // SEO strong, GEO weak
            GscRawRow {
                keys: vec!["https://example.test/docs/install".into()],
                clicks: 45.0,
                impressions: 500.0,
                ctr: 0.09,
                position: 1.8,
            },
        ];
        let prev_pages = vec![GscRawRow {
            keys: vec!["https://example.test/blog/what-is-geo".into()],
            clicks: 50.0,
            impressions: 500.0,
            ctr: 0.10,
            position: 2.5,
        }];
        let geo_pages = vec![GeoPageRow {
            path: "/guide/ai".into(),
            crawler_hits: 15,
            ai_sessions: 12,
            ai_revenue_events: 2,
            ai_revenue: 98.0,
            ai_revenue_by_currency: BTreeMap::from([("USD".into(), 98.0)]),
            ..Default::default()
        }];

        let report = build_gsc_report(
            "sc-domain:example.test".into(),
            "2026-12-14".into(),
            "2026-12-21".into(),
            1_766_000_000_000,
            vec!["acme".into()],
            &curr_daily,
            &prev_daily,
            &curr_queries,
            &prev_queries,
            &curr_pages,
            &prev_pages,
            &[],
            &[],
            &[],
            &geo_pages,
        );

        assert_eq!(report.branded_split.branded.query_count, 1);
        assert_eq!(report.branded_split.non_branded.query_count, 2);
        assert!(report
            .opportunities
            .iter()
            .any(|o| o.kind == GscOpportunityKind::StrikeZone && o.query == "rust product analytics"));
        assert!(report
            .opportunities
            .iter()
            .any(|o| o.kind == GscOpportunityKind::LowCtr && o.query == "self hosted analytics"));
        assert!(report
            .opportunities
            .iter()
            .any(|o| o.kind == GscOpportunityKind::Rising && o.query == "rust product analytics"));

        let aio = report
            .pages
            .iter()
            .find(|p| p.path == "/blog/what-is-geo")
            .unwrap();
        assert_eq!(aio.signal, SeoGeoSignal::AiOverviewRisk);

        let seo_only = report
            .pages
            .iter()
            .find(|p| p.path == "/docs/install")
            .unwrap();
        assert_eq!(seo_only.signal, SeoGeoSignal::SeoStrongGeoWeak);

        let geo_lead = report
            .pages
            .iter()
            .find(|p| p.path == "/guide/ai")
            .unwrap();
        assert_eq!(geo_lead.signal, SeoGeoSignal::GeoLeadingSeo);
        assert_eq!(geo_lead.ai_revenue, 98.0);
    }
}
