-- Trackdock L1 PostgreSQL Per-Project Payment Webhook Secrets (0021)

CREATE TABLE IF NOT EXISTS project_payment_webhooks (
    id             UUID PRIMARY KEY,
    project_id     UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    provider       TEXT NOT NULL CHECK (provider IN ('stripe', 'polar', 'dodo')),
    signing_secret TEXT NOT NULL,
    secret_hint    TEXT NOT NULL DEFAULT '',
    created_at     BIGINT NOT NULL,
    updated_at     BIGINT NOT NULL,
    UNIQUE(project_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_project_payment_webhooks_project
    ON project_payment_webhooks(project_id);
