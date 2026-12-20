use uuid::Uuid;

/// Route segments reserved by the Trackdock web router or HTTP API so generated
/// org/project slugs never shadow static pages or API prefixes.
const RESERVED_SLUGS: &[&str] = &[
    "login",
    "logout",
    "register",
    "invite",
    "share",
    "api",
    "v1",
    "track",
    "ingest",
    "health",
    "members",
    "settings",
    "reports",
    "dashboards",
    "pages",
    "realtime",
    "funnels",
    "retention",
    "revenue",
    "events",
    "profiles",
    "replays",
    "geo",
    "alerts",
    "projects",
    "new",
];

/// Produces a clean, OpenPanel-style URL slug from an organization or project name:
/// - Lowercase ASCII alphanumerics separated by single `-` (e.g. `"Web App 2.0"` -> `"web-app-2-0"`)
/// - Max 40 characters, trimmed of leading/trailing hyphens
/// - Reserved route names get `-workspace` / `-project` disambiguation
/// - Non-ASCII-only names (e.g. `"主站"`) fall back to `<fallback_prefix>-<4hex>`
pub fn slugify(name: &str, fallback_prefix: &str) -> String {
    let raw: String = name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();

    let collapsed = raw
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");

    if collapsed.is_empty() {
        return with_random_suffix(fallback_prefix);
    }

    let capped: String = collapsed.chars().take(40).collect();
    let clean = capped.trim_end_matches('-');
    if clean.is_empty() {
        return with_random_suffix(fallback_prefix);
    }

    if RESERVED_SLUGS.contains(&clean) {
        return format!("{clean}-{fallback_prefix}");
    }

    clean.to_string()
}

/// Appends a short 4-char random lowercase hex suffix on slug collisions (e.g. `web-app-a4f2`),
/// matching OpenPanel's clean-first, suffix-only-on-conflict strategy.
pub fn with_random_suffix(base: &str) -> String {
    let suffix = &Uuid::new_v4().simple().to_string()[..4];
    let trimmed: String = base.chars().take(35).collect();
    let clean = trimmed.trim_end_matches('-');
    format!("{clean}-{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_clean_openpanel_style_slugs() {
        assert_eq!(slugify("Web App", "proj"), "web-app");
        assert_eq!(slugify("  Acme Corp. (Prod)  ", "org"), "acme-corp-prod");
        assert_eq!(slugify("iOS_Client 2.0", "proj"), "ios-client-2-0");
    }

    #[test]
    fn disambiguates_reserved_route_segments() {
        assert_eq!(slugify("settings", "proj"), "settings-proj");
        assert_eq!(slugify("Login", "org"), "login-org");
        assert_eq!(slugify("funnels", "proj"), "funnels-proj");
    }

    #[test]
    fn falls_back_cleanly_for_non_ascii_names() {
        let s = slugify("官网主站", "proj");
        assert!(s.starts_with("proj-"));
        assert_eq!(s.len(), "proj-".len() + 4);
    }

    #[test]
    fn appends_short_random_suffix_on_collision() {
        let s = with_random_suffix("web-app");
        assert!(s.starts_with("web-app-"));
        assert_eq!(s.len(), "web-app-".len() + 4);
    }
}
