-- Trackdock L1 PostgreSQL Partitioned Events & Analytics Schema (0002)
CREATE TABLE IF NOT EXISTS events (
    event_id     UUID NOT NULL,
    project_id   UUID NOT NULL,
    name         TEXT NOT NULL,
    source       TEXT NOT NULL DEFAULT 'web',
    profile_id   TEXT NOT NULL,
    device_id    TEXT NOT NULL,
    session_id   TEXT NOT NULL DEFAULT '',
    created_at   BIGINT NOT NULL,

    path         TEXT NOT NULL DEFAULT '',
    origin       TEXT NOT NULL DEFAULT '',
    referrer     TEXT NOT NULL DEFAULT '',
    channel      TEXT NOT NULL DEFAULT '',
    ai_engine    TEXT NOT NULL DEFAULT '',
    utm_source   TEXT NOT NULL DEFAULT '',
    utm_medium   TEXT NOT NULL DEFAULT '',
    utm_campaign TEXT NOT NULL DEFAULT '',
    country      TEXT NOT NULL DEFAULT '',
    region       TEXT NOT NULL DEFAULT '',
    city         TEXT NOT NULL DEFAULT '',
    device       TEXT NOT NULL DEFAULT '',
    browser      TEXT NOT NULL DEFAULT '',
    os           TEXT NOT NULL DEFAULT '',

    revenue      DOUBLE PRECISION,
    currency     TEXT,
    properties   JSONB NOT NULL DEFAULT '{}'::jsonb,

    PRIMARY KEY (created_at, event_id)
) PARTITION BY RANGE (created_at);

-- Default fallback partition guarantees writes never fail before daily partitions are provisioned.
CREATE TABLE IF NOT EXISTS events_default PARTITION OF events DEFAULT;

CREATE INDEX IF NOT EXISTS idx_events_proj_ts
    ON events (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_proj_name_ts
    ON events (project_id, name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_proj_profile_ts
    ON events (project_id, profile_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_created_brin
    ON events USING BRIN (created_at) WITH (pages_per_range = 32);

CREATE TABLE IF NOT EXISTS sessions (
    project_id     UUID NOT NULL,
    session_id     TEXT NOT NULL,
    profile_id     TEXT NOT NULL,
    device_id      TEXT NOT NULL,
    started_at     BIGINT NOT NULL,
    ended_at       BIGINT NOT NULL,
    duration_ms    BIGINT NOT NULL DEFAULT 0,
    event_count    INTEGER NOT NULL DEFAULT 1,
    pageview_count INTEGER NOT NULL DEFAULT 0,
    entry_path     TEXT NOT NULL DEFAULT '',
    exit_path      TEXT NOT NULL DEFAULT '',
    referrer       TEXT NOT NULL DEFAULT '',
    channel        TEXT NOT NULL DEFAULT '',
    ai_engine      TEXT NOT NULL DEFAULT '',
    utm_source     TEXT NOT NULL DEFAULT '',
    utm_medium     TEXT NOT NULL DEFAULT '',
    utm_campaign   TEXT NOT NULL DEFAULT '',
    country        TEXT NOT NULL DEFAULT '',
    device         TEXT NOT NULL DEFAULT '',
    browser        TEXT NOT NULL DEFAULT '',
    os             TEXT NOT NULL DEFAULT '',
    updated_at     BIGINT NOT NULL,
    PRIMARY KEY (project_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_proj_started
    ON sessions (project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS profiles (
    project_id   UUID NOT NULL,
    profile_id   TEXT NOT NULL,
    email        TEXT,
    first_name   TEXT,
    last_name    TEXT,
    avatar       TEXT,
    properties   JSONB NOT NULL DEFAULT '{}'::jsonb,
    first_seen   BIGINT NOT NULL,
    last_seen    BIGINT NOT NULL,
    updated_at   BIGINT NOT NULL,
    PRIMARY KEY (project_id, profile_id)
);
CREATE INDEX IF NOT EXISTS idx_profiles_proj_last_seen
    ON profiles (project_id, last_seen DESC);

CREATE TABLE IF NOT EXISTS profile_counters (
    project_id  UUID NOT NULL,
    profile_id  TEXT NOT NULL,
    metric_key  TEXT NOT NULL,
    value       DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    updated_at  BIGINT NOT NULL,
    PRIMARY KEY (project_id, profile_id, metric_key)
);

CREATE TABLE IF NOT EXISTS identity_map (
    project_id  UUID NOT NULL,
    device_id   TEXT NOT NULL,
    profile_id  TEXT NOT NULL,
    created_at  BIGINT NOT NULL,
    updated_at  BIGINT NOT NULL,
    PRIMARY KEY (project_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_identity_profile
    ON identity_map (project_id, profile_id);

CREATE TABLE IF NOT EXISTS ai_crawler_hits (
    hit_id         UUID PRIMARY KEY,
    project_id     UUID NOT NULL,
    bot_name       TEXT NOT NULL,
    bot_category   TEXT NOT NULL,
    method         TEXT NOT NULL DEFAULT 'GET',
    path           TEXT NOT NULL,
    status_code    INTEGER NOT NULL,
    latency_ms     INTEGER NOT NULL DEFAULT 0,
    response_bytes INTEGER NOT NULL DEFAULT 0,
    user_agent     TEXT NOT NULL DEFAULT '',
    created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crawler_proj_ts
    ON ai_crawler_hits (project_id, created_at DESC);
