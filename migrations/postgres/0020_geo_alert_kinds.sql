-- Expand alert_rules.kind CHECK constraint to support GEO/SEO anomaly alert kinds.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check
    CHECK (kind IN ('event_realtime', 'metric_threshold', 'funnel_drop', 'digest', 'geo_crawler_error_spike', 'geo_referral_drop'));
