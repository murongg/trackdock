-- Per-project Google Search Console OAuth2 connection (tokens encrypted at rest).
CREATE TABLE IF NOT EXISTS project_gsc_connections (
    id                      TEXT PRIMARY KEY,
    project_id              TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
    google_email            TEXT NOT NULL DEFAULT '',
    site_url                TEXT,
    brand_terms             TEXT NOT NULL DEFAULT '',
    encrypted_refresh_token TEXT NOT NULL,
    encrypted_access_token  TEXT,
    token_expires_at        INTEGER,
    created_at              INTEGER NOT NULL,
    updated_at              INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_gsc_project ON project_gsc_connections(project_id);
