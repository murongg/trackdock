-- Trackdock L0 SQLite OpenPanel 1:1 Parity Schema (0003)

CREATE TABLE IF NOT EXISTS replay_segments (
    segment_id   TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    session_id   TEXT NOT NULL,
    profile_id   TEXT NOT NULL DEFAULT '',
    seq          INTEGER NOT NULL DEFAULT 0,
    started_at   INTEGER NOT NULL,
    ended_at     INTEGER NOT NULL,
    event_count  INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replay_proj_sess_seq
    ON replay_segments(project_id, session_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_replay_proj_created
    ON replay_segments(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS alert_deliveries (
    id          TEXT PRIMARY KEY,
    alert_id    TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
    project_id  TEXT NOT NULL,
    event_name  TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL CHECK (status IN ('triggered', 'delivered', 'failed', 'test')),
    message     TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_proj_ts
    ON alert_deliveries(project_id, created_at DESC);
