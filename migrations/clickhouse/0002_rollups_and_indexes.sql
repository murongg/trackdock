-- Trackdock L2 ClickHouse Rollup Materialized Views & Time-Range Skipping Index (0002)

-- Allows ClickHouse to skip granules by `created_at` even when queries do not filter on `name`
-- (e.g. Overview, `$all` trends, and cross-event breakdowns over 90d-365d ranges).
ALTER TABLE events
    ADD INDEX IF NOT EXISTS idx_events_created_at created_at TYPE minmax GRANULARITY 4;

CREATE TABLE IF NOT EXISTS events_hourly_rollup (
    project_id    UUID,
    hour_ts       Int64,
    name          LowCardinality(String),
    count_state   AggregateFunction(count, UInt64),
    revenue_state AggregateFunction(sum, Float64)
)
ENGINE = AggregatingMergeTree()
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(hour_ts))
ORDER BY (project_id, name, hour_ts);

CREATE MATERIALIZED VIEW IF NOT EXISTS events_hourly_mv
TO events_hourly_rollup
AS
SELECT
    project_id,
    intDiv(created_at, 3600000) * 3600000 AS hour_ts,
    name,
    countState(toUInt64(1)) AS count_state,
    sumState(ifNull(revenue, 0.0)) AS revenue_state
FROM events
GROUP BY project_id, hour_ts, name;
