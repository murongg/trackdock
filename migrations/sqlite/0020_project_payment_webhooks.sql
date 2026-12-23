-- Trackdock L0 SQLite Per-Project Payment Webhook Secrets (0020)

CREATE TABLE IF NOT EXISTS project_payment_webhooks (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    provider       TEXT NOT NULL CHECK (provider IN ('stripe', 'polar', 'dodo')),
    signing_secret TEXT NOT NULL,
    secret_hint    TEXT NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    UNIQUE(project_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_project_payment_webhooks_project
    ON project_payment_webhooks(project_id);
