-- Trackdock L2 ClickHouse Overview & Daily Dimension Materialized Views (0003)

-- Hourly Overview rollup storing exact counts/revenue plus HyperLogLog++ UV/session states
-- so 90d-365d Overview KPI queries complete in ~10-30ms without scanning raw events.
CREATE TABLE IF NOT EXISTS events_overview_hourly_rollup (
    project_id     UUID,
    hour_ts        Int64,
    events_state   AggregateFunction(count, UInt64),
    uv_state       AggregateFunction(uniq, String),
    sessions_state AggregateFunction(uniqIf, String, UInt8),
    pv_state       AggregateFunction(countIf, UInt8),
    revenue_state  AggregateFunction(sum, Float64)
)
ENGINE = AggregatingMergeTree()
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(hour_ts))
ORDER BY (project_id, hour_ts);

CREATE MATERIALIZED VIEW IF NOT EXISTS events_overview_hourly_mv
TO events_overview_hourly_rollup
AS
SELECT
    project_id,
    intDiv(created_at, 3600000) * 3600000 AS hour_ts,
    countState(toUInt64(1)) AS events_state,
    uniqState(profile_id) AS uv_state,
    uniqIfState(session_id, toUInt8(session_id != '')) AS sessions_state,
    countIfState(toUInt8(name = 'screen_view')) AS pv_state,
    sumState(ifNull(revenue, 0.0)) AS revenue_state
FROM events
GROUP BY project_id, hour_ts;

-- Daily dimension rollup covering the 8 standard Overview breakdown cards
-- (path, referrer, channel, ai_engine, country, browser, os, device).
CREATE TABLE IF NOT EXISTS events_daily_dim_rollup (
    project_id    UUID,
    day_ts        Int64,
    dim_key       LowCardinality(String),
    dim_val       String,
    count_state   AggregateFunction(count, UInt64),
    revenue_state AggregateFunction(sum, Float64)
)
ENGINE = AggregatingMergeTree()
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(day_ts))
ORDER BY (project_id, dim_key, day_ts, dim_val);

CREATE MATERIALIZED VIEW IF NOT EXISTS events_daily_dim_mv
TO events_daily_dim_rollup
AS
SELECT
    project_id,
    intDiv(created_at, 86400000) * 86400000 AS day_ts,
    dim.1 AS dim_key,
    dim.2 AS dim_val,
    countState(toUInt64(1)) AS count_state,
    sumState(ifNull(revenue, 0.0)) AS revenue_state
FROM events
ARRAY JOIN [
    ('path', path),
    ('referrer', referrer),
    ('channel', channel),
    ('ai_engine', ai_engine),
    ('country', country),
    ('browser', browser),
    ('os', os),
    ('device', device)
] AS dim
WHERE dim.2 != ''
GROUP BY project_id, day_ts, dim_key, dim_val;
