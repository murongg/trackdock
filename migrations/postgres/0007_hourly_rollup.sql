-- Trackdock L1 PostgreSQL Hourly Rollup Table for Fast Long-Range Trend Queries (0007)
CREATE TABLE IF NOT EXISTS events_hourly_rollup (
    project_id    UUID NOT NULL,
    hour_ts       BIGINT NOT NULL,
    name          TEXT NOT NULL,
    event_count   BIGINT NOT NULL DEFAULT 0,
    revenue_sum   DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    updated_at    BIGINT NOT NULL,
    PRIMARY KEY (project_id, hour_ts, name)
);

CREATE INDEX IF NOT EXISTS idx_events_hourly_rollup_proj_ts
    ON events_hourly_rollup (project_id, hour_ts);
