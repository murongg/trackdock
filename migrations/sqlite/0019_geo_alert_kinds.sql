-- Expand alert_rules.kind CHECK constraint for GEO/SEO anomaly alerts inside sqlx's transaction.
-- Snapshot and restore alert_deliveries so ON DELETE CASCADE on DROP TABLE alert_rules
-- never loses historical delivery logs when PRAGMA foreign_keys = ON is active.
CREATE TEMP TABLE _alert_deliveries_bak AS
SELECT id, alert_id, project_id, event_name, status, message, created_at
FROM alert_deliveries;

CREATE TABLE alert_rules_new (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    enabled           INTEGER NOT NULL DEFAULT 1,
    kind              TEXT NOT NULL CHECK (kind IN ('event_realtime', 'metric_threshold', 'funnel_drop', 'digest', 'geo_crawler_error_spike', 'geo_referral_drop')),
    condition_spec    TEXT NOT NULL,
    channels_spec     TEXT NOT NULL,
    cooldown_seconds  INTEGER NOT NULL DEFAULT 300,
    last_triggered_at INTEGER,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
);

INSERT INTO alert_rules_new (
    id, project_id, name, enabled, kind, condition_spec, channels_spec,
    cooldown_seconds, last_triggered_at, created_at, updated_at
)
SELECT
    id, project_id, name, enabled, kind, condition_spec, channels_spec,
    cooldown_seconds, last_triggered_at, created_at, updated_at
FROM alert_rules;

DROP TABLE alert_rules;
ALTER TABLE alert_rules_new RENAME TO alert_rules;
CREATE INDEX IF NOT EXISTS idx_alerts_project_enabled ON alert_rules(project_id, enabled);

INSERT OR IGNORE INTO alert_deliveries (
    id, alert_id, project_id, event_name, status, message, created_at
)
SELECT id, alert_id, project_id, event_name, status, message, created_at
FROM _alert_deliveries_bak;

DROP TABLE _alert_deliveries_bak;
