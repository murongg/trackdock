-- Trackdock L2 ClickHouse Core Analytics Tables (0001)
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     UInt32,
    name        String,
    checksum    String,
    applied_at  DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(applied_at)
ORDER BY version;

CREATE TABLE IF NOT EXISTS events (
    project_id   UUID,
    event_id     UUID,
    name         LowCardinality(String),
    source       LowCardinality(String) DEFAULT 'web',
    profile_id   String,
    device_id    String,
    session_id   String DEFAULT '',
    created_at   Int64,

    path         String DEFAULT '',
    origin       LowCardinality(String) DEFAULT '',
    referrer     String DEFAULT '',
    channel      LowCardinality(String) DEFAULT '',
    ai_engine    LowCardinality(String) DEFAULT '',
    utm_source   LowCardinality(String) DEFAULT '',
    utm_medium   LowCardinality(String) DEFAULT '',
    utm_campaign LowCardinality(String) DEFAULT '',
    country      LowCardinality(String) DEFAULT '',
    region       LowCardinality(String) DEFAULT '',
    city         LowCardinality(String) DEFAULT '',
    device       LowCardinality(String) DEFAULT '',
    browser      LowCardinality(String) DEFAULT '',
    os           LowCardinality(String) DEFAULT '',

    revenue      Nullable(Float64),
    currency     LowCardinality(Nullable(String)),
    properties   String DEFAULT '{}'
)
ENGINE = ReplacingMergeTree()
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(created_at))
ORDER BY (project_id, name, created_at, event_id);

CREATE TABLE IF NOT EXISTS sessions (
    project_id     UUID,
    session_id     String,
    profile_id     String,
    device_id      String,
    started_at     Int64,
    ended_at       Int64,
    duration_ms    UInt64 DEFAULT 0,
    event_count    UInt32 DEFAULT 1,
    pageview_count UInt32 DEFAULT 0,
    entry_path     String DEFAULT '',
    exit_path      String DEFAULT '',
    referrer       String DEFAULT '',
    channel        LowCardinality(String) DEFAULT '',
    ai_engine      LowCardinality(String) DEFAULT '',
    utm_source     LowCardinality(String) DEFAULT '',
    utm_medium     LowCardinality(String) DEFAULT '',
    utm_campaign   LowCardinality(String) DEFAULT '',
    country        LowCardinality(String) DEFAULT '',
    device         LowCardinality(String) DEFAULT '',
    browser        LowCardinality(String) DEFAULT '',
    os             LowCardinality(String) DEFAULT '',
    updated_at     Int64
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (project_id, session_id);

CREATE TABLE IF NOT EXISTS profiles (
    project_id   UUID,
    profile_id   String,
    email        Nullable(String),
    first_name   Nullable(String),
    last_name    Nullable(String),
    avatar       Nullable(String),
    properties   String DEFAULT '{}',
    first_seen   Int64,
    last_seen    Int64,
    updated_at   Int64
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (project_id, profile_id);

CREATE TABLE IF NOT EXISTS profile_counters (
    project_id  UUID,
    profile_id  String,
    metric_key  String,
    value       Float64 DEFAULT 0.0,
    updated_at  Int64
)
ENGINE = SummingMergeTree(value)
ORDER BY (project_id, profile_id, metric_key);

CREATE TABLE IF NOT EXISTS identity_map (
    project_id  UUID,
    device_id   String,
    profile_id  String,
    created_at  Int64,
    updated_at  Int64
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (project_id, device_id);

CREATE TABLE IF NOT EXISTS ai_crawler_hits (
    hit_id         UUID,
    project_id     UUID,
    bot_name       LowCardinality(String),
    bot_category   LowCardinality(String),
    method         LowCardinality(String) DEFAULT 'GET',
    path           String,
    status_code    UInt16,
    latency_ms     UInt32 DEFAULT 0,
    response_bytes UInt32 DEFAULT 0,
    user_agent     String DEFAULT '',
    created_at     Int64
)
ENGINE = ReplacingMergeTree()
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(created_at))
ORDER BY (project_id, created_at, hit_id);

CREATE TABLE IF NOT EXISTS replay_segments (
    segment_id   UUID,
    project_id   UUID,
    session_id   String,
    profile_id   String DEFAULT '',
    seq          UInt32 DEFAULT 0,
    started_at   Int64,
    ended_at     Int64,
    event_count  UInt32 DEFAULT 0,
    payload_json String DEFAULT '[]',
    created_at   Int64
)
ENGINE = ReplacingMergeTree()
ORDER BY (project_id, session_id, seq, segment_id);
