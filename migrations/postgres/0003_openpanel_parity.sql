-- Trackdock L1 PostgreSQL OpenPanel 1:1 Parity Schema (0003)

CREATE TABLE IF NOT EXISTS replay_segments (
    segment_id   UUID PRIMARY KEY,
    project_id   UUID NOT NULL,
    session_id   TEXT NOT NULL,
    profile_id   TEXT NOT NULL DEFAULT '',
    seq          INTEGER NOT NULL DEFAULT 0,
    started_at   BIGINT NOT NULL,
    ended_at     BIGINT NOT NULL,
    event_count  INTEGER NOT NULL DEFAULT 0,
    payload_json JSONB NOT NULL,
    created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replay_proj_sess_seq
    ON replay_segments(project_id, session_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_replay_proj_created
    ON replay_segments(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS alert_deliveries (
    id          UUID PRIMARY KEY,
    alert_id    UUID NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
    project_id  UUID NOT NULL,
    event_name  TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL CHECK (status IN ('triggered', 'delivered', 'failed', 'test')),
    message     TEXT NOT NULL DEFAULT '',
    created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_deliveries_proj_ts
    ON alert_deliveries(project_id, created_at DESC);
