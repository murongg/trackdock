use std::collections::HashMap;

use trackdock_core::{EnrichedEvent, EventSource, SessionDelta};
use uuid::Uuid;

pub const SESSION_IDLE_TIMEOUT_MS: i64 = 30 * 60 * 1000;
const MAX_ACTIVE_SESSIONS_PER_SHARD: usize = 32_768;

/// Per-shard lock-free 30-minute session state machine.
/// Because each `(project_id, device_id)` is deterministically routed to one worker shard,
/// this map requires zero locks and guarantees monotonic session counts and durations.
pub struct ShardSessionTracker {
    active: HashMap<(Uuid, String), SessionDelta>,
}

impl ShardSessionTracker {
    pub fn new() -> Self {
        Self {
            active: HashMap::new(),
        }
    }

    pub(crate) fn current(&self, project: Uuid, device: String, now: i64) -> Option<String> {
        self.active
            .get(&(project, device))
            .filter(|s| now - s.ended_at_ms <= SESSION_IDLE_TIMEOUT_MS)
            .map(|s| s.session_id.clone())
    }

    pub fn forget_anonymous(&mut self, project: Uuid, device: String) {
        let key = (project, device);
        if self
            .active
            .get(&key)
            .is_some_and(|s| s.profile_id == s.device_id)
        {
            self.active.remove(&key);
        }
    }

    pub fn forget(&mut self, project: Uuid, profile: Option<&str>) {
        self.active.retain(|(pid, device), session| {
            *pid != project || profile.is_some_and(|id| id != session.profile_id && id != device)
        });
    }

    /// Assigns/renews `session_id` on browser/mobile events and returns the updated `SessionDelta`.
    /// Server and webhook events keep `session_id` empty so backend events never distort bounce rate.
    pub fn process(&mut self, ev: &mut EnrichedEvent) -> Option<SessionDelta> {
        if matches!(ev.source, EventSource::Server | EventSource::Webhook) {
            ev.session_id.clear();
            return None;
        }

        let key = (ev.project_id, ev.device_id.clone());
        let is_pageview = ev.name == "screen_view";

        if self.active.len() >= MAX_ACTIVE_SESSIONS_PER_SHARD {
            let cutoff = ev.created_at_ms - SESSION_IDLE_TIMEOUT_MS;
            self.active.retain(|_, s| s.ended_at_ms >= cutoff);
        }

        let updated = match self.active.get_mut(&key) {
            Some(sess)
                if (sess.profile_id == sess.device_id || sess.profile_id == ev.profile_id)
                    && ev.created_at_ms >= sess.started_at_ms
                    && ev.created_at_ms - sess.ended_at_ms <= SESSION_IDLE_TIMEOUT_MS
                    && (ev.session_id.is_empty() || ev.session_id == sess.session_id) =>
            {
                ev.session_id = sess.session_id.clone();
                if !ev.profile_id.is_empty() {
                    sess.profile_id = ev.profile_id.clone();
                }
                if ev.created_at_ms > sess.ended_at_ms {
                    sess.ended_at_ms = ev.created_at_ms;
                }
                sess.duration_ms = (sess.ended_at_ms - sess.started_at_ms).max(0) as u64;
                sess.event_count = sess.event_count.saturating_add(1);
                if is_pageview {
                    sess.pageview_count = sess.pageview_count.saturating_add(1);
                }
                if !ev.path.is_empty() {
                    sess.exit_path = ev.path.clone();
                }
                sess.updated_at_ms = ev.created_at_ms;
                sess.clone()
            }
            _ => {
                let session_id = if !ev.session_id.is_empty() {
                    ev.session_id.clone()
                } else {
                    format!("sess_{}", Uuid::now_v7().simple())
                };
                ev.session_id = session_id.clone();

                let fresh = SessionDelta {
                    project_id: ev.project_id,
                    session_id,
                    profile_id: ev.profile_id.clone(),
                    device_id: ev.device_id.clone(),
                    started_at_ms: ev.created_at_ms,
                    ended_at_ms: ev.created_at_ms,
                    duration_ms: 0,
                    event_count: 1,
                    pageview_count: u32::from(is_pageview),
                    entry_path: ev.path.clone(),
                    exit_path: ev.path.clone(),
                    referrer: ev.referrer.clone(),
                    channel: ev.channel.clone(),
                    ai_engine: ev.ai_engine.clone(),
                    utm_source: ev.utm_source.clone(),
                    utm_medium: ev.utm_medium.clone(),
                    utm_campaign: ev.utm_campaign.clone(),
                    country: ev.country.clone(),
                    device: ev.device.clone(),
                    browser: ev.browser.clone(),
                    os: ev.os.clone(),
                    updated_at_ms: ev.created_at_ms,
                };
                self.active.insert(key, fresh.clone());
                fresh
            }
        };

        Some(updated)
    }
}

impl Default for ShardSessionTracker {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_event(project_id: Uuid, source: EventSource, name: &str, path: &str, ts: i64) -> EnrichedEvent {
        EnrichedEvent {
            event_id: Uuid::now_v7(),
            project_id,
            name: name.into(),
            source,
            profile_id: "dev_1".into(),
            device_id: "dev_1".into(),
            session_id: String::new(),
            created_at_ms: ts,
            path: path.into(),
            origin: String::new(),
            referrer: "https://chatgpt.com/".into(),
            channel: "ai_search".into(),
            ai_engine: "chatgpt".into(),
            utm_source: String::new(),
            utm_medium: String::new(),
            utm_campaign: String::new(),
            country: "US".into(),
            region: String::new(),
            city: String::new(),
            asn: String::new(),
            network_provider: String::new(),
            device: "desktop".into(),
            browser: "Chrome".into(),
            os: "macOS".into(),
            revenue: None,
            currency: None,
            properties: json!({}),
        }
    }

    #[test]
    fn reuses_session_within_30m_and_rolls_new_session_after_idle() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let t0 = 1_766_200_000_000_i64;

        let mut e1 = make_event(pid, EventSource::Web, "screen_view", "/", t0);
        let s1 = tracker.process(&mut e1).expect("session 1");
        assert!(!e1.session_id.is_empty());
        assert_eq!(s1.event_count, 1);
        assert_eq!(s1.pageview_count, 1);
        assert_eq!(s1.entry_path, "/");

        let mut e2 = make_event(pid, EventSource::Web, "button_click", "/pricing", t0 + 120_000);
        let s2 = tracker.process(&mut e2).expect("session 1 updated");
        assert_eq!(e2.session_id, e1.session_id);
        assert_eq!(s2.event_count, 2);
        assert_eq!(s2.pageview_count, 1);
        assert_eq!(s2.duration_ms, 120_000);
        assert_eq!(s2.entry_path, "/");
        assert_eq!(s2.exit_path, "/pricing");

        // 31 minutes later -> new session
        let mut e3 = make_event(pid, EventSource::Web, "screen_view", "/docs", t0 + 120_000 + 31 * 60_000);
        let s3 = tracker.process(&mut e3).expect("session 2");
        assert_ne!(e3.session_id, e1.session_id);
        assert_eq!(s3.event_count, 1);
        assert_eq!(s3.entry_path, "/docs");
    }

    #[test]
    fn skips_sessions_for_server_and_webhook_events() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let mut ev = make_event(pid, EventSource::Server, "$revenue", "", 1_766_200_000_000);
        assert!(tracker.process(&mut ev).is_none());
        assert!(ev.session_id.is_empty());
    }
}
