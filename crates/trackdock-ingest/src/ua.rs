/// Lightweight, zero-allocation-heavy User-Agent parser returning `(browser, os, device)`.
/// Matches OpenPanel's standard tech breakdown dimensions (`Chrome`/`Safari`/`Firefox`/`Edge`/...,
/// `macOS`/`Windows`/`Linux`/`iOS`/`Android`, `desktop`/`mobile`/`tablet`/`bot`).
pub fn parse_user_agent(user_agent: &str) -> (&'static str, &'static str, &'static str) {
    if user_agent.trim().is_empty() {
        return ("", "", "");
    }
    let ua = user_agent.to_ascii_lowercase();

    let is_bot = ua.contains("bot")
        || ua.contains("spider")
        || ua.contains("crawler")
        || ua.contains("headless")
        || ua.contains("chatgpt-user")
        || ua.contains("claude-user")
        || ua.contains("perplexity-user");

    let device = if is_bot {
        "bot"
    } else if ua.contains("ipad") || ua.contains("tablet") || (ua.contains("android") && !ua.contains("mobile")) {
        "tablet"
    } else if ua.contains("iphone") || ua.contains("mobile") || ua.contains("android") {
        "mobile"
    } else {
        "desktop"
    };

    let os = if ua.contains("iphone") || ua.contains("ipad") || ua.contains("cpu os") || ua.contains("ios") {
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
    } else if ua.contains("edg/") || ua.contains("edge/") {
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

    (browser, os, device)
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
}
