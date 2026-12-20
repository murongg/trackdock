-- Trackdock L0 SQLite Daily Dimension Rollup Table for Fast Long-Range Breakdowns (0007)
CREATE TABLE IF NOT EXISTS events_daily_dim_rollup (
    project_id    TEXT NOT NULL,
    day_ts        INTEGER NOT NULL,
    dim_key       TEXT NOT NULL,
    dim_val       TEXT NOT NULL,
    event_count   INTEGER NOT NULL DEFAULT 0,
    revenue_sum   REAL NOT NULL DEFAULT 0.0,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (project_id, day_ts, dim_key, dim_val)
);

CREATE INDEX IF NOT EXISTS idx_events_daily_dim_rollup_lookup
    ON events_daily_dim_rollup(project_id, dim_key, day_ts);
