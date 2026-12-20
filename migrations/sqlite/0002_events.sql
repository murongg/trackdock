-- Trackdock L0 SQLite Event & Analytics Schema (0002)

CREATE TABLE IF NOT EXISTS events (
    event_id     TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    name         TEXT NOT NULL,
    source       TEXT NOT NULL DEFAULT 'web',
    profile_id   TEXT NOT NULL,
    device_id    TEXT NOT NULL,
    session_id   TEXT NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,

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

    revenue      REAL,
    currency     TEXT,
    properties   TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_events_proj_ts
    ON events(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_proj_name_ts
    ON events(project_id, name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_proj_profile_ts
    ON events(project_id, profile_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_proj_session
    ON events(project_id, session_id) WHERE session_id != '';

CREATE TABLE IF NOT EXISTS events_hourly_rollup (
    project_id    TEXT NOT NULL,
    hour_ts       INTEGER NOT NULL,
    name          TEXT NOT NULL,
    event_count   INTEGER NOT NULL DEFAULT 0,
    revenue_sum   REAL NOT NULL DEFAULT 0.0,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (project_id, hour_ts, name)
);

CREATE TABLE IF NOT EXISTS sessions (
    project_id     TEXT NOT NULL,
    session_id     TEXT NOT NULL,
    profile_id     TEXT NOT NULL,
    device_id      TEXT NOT NULL,
    started_at     INTEGER NOT NULL,
    ended_at       INTEGER NOT NULL,
    duration_ms    INTEGER NOT NULL DEFAULT 0,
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
    updated_at     INTEGER NOT NULL,
    PRIMARY KEY (project_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_proj_started
    ON sessions(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS profiles (
    project_id   TEXT NOT NULL,
    profile_id   TEXT NOT NULL,
    email        TEXT,
    first_name   TEXT,
    last_name    TEXT,
    avatar       TEXT,
    properties   TEXT NOT NULL DEFAULT '{}',
    first_seen   INTEGER NOT NULL,
    last_seen    INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (project_id, profile_id)
);
CREATE INDEX IF NOT EXISTS idx_profiles_proj_last_seen
    ON profiles(project_id, last_seen DESC);

CREATE TABLE IF NOT EXISTS profile_counters (
    project_id  TEXT NOT NULL,
    profile_id  TEXT NOT NULL,
    metric_key  TEXT NOT NULL,
    value       REAL NOT NULL DEFAULT 0.0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, profile_id, metric_key)
);

CREATE TABLE IF NOT EXISTS identity_map (
    project_id  TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    profile_id  TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_identity_profile
    ON identity_map(project_id, profile_id);

CREATE TABLE IF NOT EXISTS ai_crawler_hits (
    hit_id         TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    bot_name       TEXT NOT NULL,
    bot_category   TEXT NOT NULL,
    method         TEXT NOT NULL DEFAULT 'GET',
    path           TEXT NOT NULL,
    status_code    INTEGER NOT NULL,
    latency_ms     INTEGER NOT NULL DEFAULT 0,
    response_bytes INTEGER NOT NULL DEFAULT 0,
    user_agent     TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crawler_proj_ts
    ON ai_crawler_hits(project_id, created_at DESC);
