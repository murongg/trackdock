-- Trackdock L1 PostgreSQL Metadata Schema (0001)
CREATE TABLE IF NOT EXISTS system_state (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS organizations (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    plan        TEXT NOT NULL DEFAULT 'self_hosted',
    created_at  BIGINT NOT NULL,
    updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    BIGINT NOT NULL,
    updated_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_members (
    org_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'write', 'read')),
    created_at  BIGINT NOT NULL,
    PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS projects (
    id             UUID PRIMARY KEY,
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    domain         TEXT NOT NULL DEFAULT '',
    cors_origins   JSONB NOT NULL DEFAULT '[]'::jsonb,
    retention_days INTEGER NOT NULL DEFAULT 365,
    settings       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at     BIGINT NOT NULL,
    updated_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(org_id);

CREATE TABLE IF NOT EXISTS clients (
    id           UUID PRIMARY KEY,
    project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    client_id    TEXT NOT NULL UNIQUE,
    secret_hash  TEXT NOT NULL,
    mode         TEXT NOT NULL CHECK (mode IN ('read', 'write', 'root')),
    cors_origins JSONB NOT NULL DEFAULT '[]'::jsonb,
    revoked_at   BIGINT,
    created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clients_project ON clients(project_id);

CREATE TABLE IF NOT EXISTS dashboards (
    id          UUID PRIMARY KEY,
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    layout      JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_default  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  BIGINT NOT NULL,
    updated_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dashboards_project ON dashboards(project_id);

CREATE TABLE IF NOT EXISTS chart_reports (
    id           UUID PRIMARY KEY,
    dashboard_id UUID NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    chart_type   TEXT NOT NULL CHECK (chart_type IN ('linear', 'bar', 'pie', 'funnel', 'retention', 'metric', 'table')),
    query_spec   JSONB NOT NULL,
    created_at   BIGINT NOT NULL,
    updated_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_charts_dashboard ON chart_reports(dashboard_id);

CREATE TABLE IF NOT EXISTS alert_rules (
    id                UUID PRIMARY KEY,
    project_id        UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    kind              TEXT NOT NULL CHECK (kind IN ('event_realtime', 'metric_threshold', 'funnel_drop', 'digest')),
    condition_spec    JSONB NOT NULL,
    channels_spec     JSONB NOT NULL,
    cooldown_seconds  INTEGER NOT NULL DEFAULT 300,
    last_triggered_at BIGINT,
    created_at        BIGINT NOT NULL,
    updated_at        BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_project_enabled ON alert_rules(project_id, enabled);

CREATE TABLE IF NOT EXISTS share_links (
    id            UUID PRIMARY KEY,
    project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    dashboard_id  UUID REFERENCES dashboards(id) ON DELETE CASCADE,
    token         TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    expires_at    BIGINT,
    created_at    BIGINT NOT NULL
);
