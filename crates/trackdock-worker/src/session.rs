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
        let non_interaction = is_non_interaction(&ev.properties);

        if self.active.len() >= MAX_ACTIVE_SESSIONS_PER_SHARD {
            let cutoff = ev.created_at_ms - SESSION_IDLE_TIMEOUT_MS;
            self.active.retain(|_, s| s.ended_at_ms >= cutoff);
        }

        let updated = match self.active.get_mut(&key) {
            // Keep slightly out-of-order concurrent beacons inside the same 30m session instead
            // of splitting them into phantom 0-pageview sessions.
            Some(sess)
                if (sess.profile_id == sess.device_id || sess.profile_id == ev.profile_id)
                    && sess.started_at_ms - ev.created_at_ms <= SESSION_IDLE_TIMEOUT_MS
                    && ev.created_at_ms - sess.ended_at_ms <= SESSION_IDLE_TIMEOUT_MS
                    && (ev.session_id.is_empty() || ev.session_id == sess.session_id) =>
            {
                ev.session_id = sess.session_id.clone();
                if !ev.profile_id.is_empty() {
                    sess.profile_id = ev.profile_id.clone();
                }
                // Passive events (`non_interaction: true` / `nonInteraction: true`, e.g. automatic
                // ad impressions) still attach to the session but must not fabricate dwell time.
                if !non_interaction {
                    if ev.created_at_ms < sess.started_at_ms {
                        sess.started_at_ms = ev.created_at_ms;
                        if !ev.path.is_empty() {
                            sess.entry_path = ev.path.clone();
                        }
                        // Late entry beacons replace the entire attribution, including empty values.
                        sess.referrer.clone_from(&ev.referrer);
                        sess.channel.clone_from(&ev.channel);
                        sess.ai_engine.clone_from(&ev.ai_engine);
                        sess.utm_source.clone_from(&ev.utm_source);
                        sess.utm_medium.clone_from(&ev.utm_medium);
                        sess.utm_campaign.clone_from(&ev.utm_campaign);
                    } else if sess.entry_path.is_empty() && !ev.path.is_empty() {
                        sess.entry_path = ev.path.clone();
                    }
                    if ev.created_at_ms >= sess.ended_at_ms {
                        sess.ended_at_ms = ev.created_at_ms;
                        if !ev.path.is_empty() {
                            sess.exit_path = ev.path.clone();
                        }
                    }
                    sess.duration_ms = (sess.ended_at_ms - sess.started_at_ms).max(0) as u64;
                }
                sess.event_count = sess.event_count.saturating_add(1);
                if is_pageview {
                    sess.pageview_count = sess.pageview_count.saturating_add(1);
                }
                // Strictly monotonic version so ClickHouse ReplacingMergeTree(updated_at) never
                // discards a session update triggered by a late-arriving out-of-order event.
                sess.updated_at_ms = sess.updated_at_ms.saturating_add(1).max(ev.created_at_ms);
                sess.clone()
            }
            // Passive impressions may attach to a visit but cannot create one or reset idle time.
            _ if non_interaction && !is_pageview && matches!(ev.source, EventSource::Web) => {
                ev.session_id.clear();
                return None;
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

fn is_non_interaction(props: &serde_json::Value) -> bool {
    props
        .get("non_interaction")
        .or_else(|| props.get("nonInteraction"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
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

    #[test]
    fn keeps_out_of_order_events_in_same_session_with_monotonic_updated_at() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let t0 = 1_766_200_000_000_i64;

        // Concurrent browser beacon arrives slightly before earlier screen_view.
        let mut e_late_first = make_event(pid, EventSource::Web, "ad_impression", "/landing", t0 + 15);
        let s1 = tracker.process(&mut e_late_first).expect("session 1");
        assert_eq!(s1.event_count, 1);
        assert_eq!(s1.pageview_count, 0);

        let mut e_earlier_pv = make_event(pid, EventSource::Web, "screen_view", "/home", t0);
        let s2 = tracker.process(&mut e_earlier_pv).expect("same session");
        assert_eq!(e_earlier_pv.session_id, e_late_first.session_id);
        assert_eq!(s2.started_at_ms, t0);
        assert_eq!(s2.ended_at_ms, t0 + 15);
        assert_eq!(s2.duration_ms, 15);
        assert_eq!(s2.event_count, 2);
        assert_eq!(s2.pageview_count, 1);
        assert_eq!(s2.entry_path, "/home");
        assert_eq!(s2.exit_path, "/landing");
        assert!(s2.updated_at_ms > s1.updated_at_ms);

        // Newer pageview advances ended_at and exit_path.
        let mut e_next = make_event(pid, EventSource::Web, "screen_view", "/checkout", t0 + 5_000);
        let s3 = tracker.process(&mut e_next).expect("same session");
        assert_eq!(s3.exit_path, "/checkout");

        // Mid-session delayed event must not overwrite exit_path or regress updated_at_ms.
        let mut e_mid = make_event(pid, EventSource::Web, "button_click", "/pricing", t0 + 2_000);
        let s4 = tracker.process(&mut e_mid).expect("same session");
        assert_eq!(e_mid.session_id, e_late_first.session_id);
        assert_eq!(s4.exit_path, "/checkout");
        assert_eq!(s4.event_count, 4);
        assert!(s4.updated_at_ms > s3.updated_at_ms);
    }

    #[test]
    fn backfills_empty_entry_path_from_later_event() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let t0 = 1_766_200_000_000_i64;

        let mut e1 = make_event(pid, EventSource::Web, "app_boot", "", t0);
        let s1 = tracker.process(&mut e1).expect("session 1");
        assert_eq!(s1.entry_path, "");

        let mut e2 = make_event(pid, EventSource::Web, "screen_view", "/welcome", t0 + 500);
        let s2 = tracker.process(&mut e2).expect("same session");
        assert_eq!(s2.entry_path, "/welcome");
        assert_eq!(s2.exit_path, "/welcome");
    }

    #[test]
    fn passive_impressions_cannot_start_or_renew_web_sessions() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let mut ad = make_event(pid, EventSource::Web, "impression", "/", 100);
        ad.properties = json!({"nonInteraction":true});
        assert!(tracker.process(&mut ad).is_none());
        assert!(ad.session_id.is_empty());
        let mut pv = make_event(pid, EventSource::Web, "screen_view", "/", 5000);
        assert_eq!(tracker.process(&mut pv).unwrap().duration_ms, 0);
        ad.created_at_ms = 5001 + SESSION_IDLE_TIMEOUT_MS;
        assert!(tracker.process(&mut ad).is_none());
    }

    #[test]
    fn late_entry_replaces_all_attribution_fields_together() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let mut later = make_event(pid, EventSource::Web, "screen_view", "/two", 200);
        tracker.process(&mut later);
        let mut entry = make_event(pid, EventSource::Web, "screen_view", "/", 100);
        entry.referrer.clear();
        entry.utm_source = "synth".into();
        entry.channel = "referral".into();
        entry.ai_engine.clear();
        let session = tracker.process(&mut entry).unwrap();
        assert_eq!(session.utm_source, "synth");
        assert!(session.referrer.is_empty() && session.ai_engine.is_empty());
        assert_eq!(session.channel, "referral");
    }

    #[test]
    fn non_interaction_events_attach_to_session_without_inflating_duration() {
        let mut tracker = ShardSessionTracker::new();
        let pid = Uuid::now_v7();
        let t0 = 1_766_200_000_000_i64;

        let mut pv = make_event(pid, EventSource::Web, "screen_view", "/report/1", t0);
        let s1 = tracker.process(&mut pv).expect("session 1");
        assert_eq!(s1.duration_ms, 0);

        let mut passive = make_event(pid, EventSource::Web, "ad_impression", "/report/1", t0 + 2_500);
        passive.properties = json!({ "non_interaction": true });
        let s2 = tracker.process(&mut passive).expect("same session");
        assert_eq!(passive.session_id, pv.session_id);
        assert_eq!(s2.event_count, 2);
        assert_eq!(s2.pageview_count, 1);
        assert_eq!(s2.duration_ms, 0, "passive event must not extend dwell time");
        assert_eq!(s2.ended_at_ms, t0);

        let mut camel_passive = make_event(pid, EventSource::Web, "report_open", "/report/1", t0 + 3_000);
        camel_passive.properties = json!({ "nonInteraction": true });
        let s3 = tracker.process(&mut camel_passive).expect("same session");
        assert_eq!(s3.event_count, 3);
        assert_eq!(s3.duration_ms, 0);

        // Real interaction still extends duration normally.
        let mut click = make_event(pid, EventSource::Web, "cta_click", "/signup", t0 + 45_000);
        let s4 = tracker.process(&mut click).expect("same session");
        assert_eq!(s4.duration_ms, 45_000);
        assert_eq!(s4.exit_path, "/signup");
    }
}
