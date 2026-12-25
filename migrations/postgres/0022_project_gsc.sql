-- Per-project Google Search Console OAuth2 connection (tokens encrypted at rest).
CREATE TABLE IF NOT EXISTS project_gsc_connections (
    id                      UUID PRIMARY KEY,
    project_id              UUID NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
    google_email            TEXT NOT NULL DEFAULT '',
    site_url                TEXT,
    brand_terms             TEXT NOT NULL DEFAULT '',
    encrypted_refresh_token TEXT NOT NULL,
    encrypted_access_token  TEXT,
    token_expires_at        BIGINT,
    created_at              BIGINT NOT NULL,
    updated_at              BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_gsc_project ON project_gsc_connections(project_id);
