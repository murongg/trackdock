-- Trackdock L1 PostgreSQL User OAuth Account Links Schema (0017)

CREATE TABLE IF NOT EXISTS user_oauth_accounts (
    id                UUID PRIMARY KEY,
    user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider          TEXT NOT NULL,
    provider_user_id  TEXT NOT NULL,
    provider_email    TEXT,
    provider_username TEXT,
    created_at        BIGINT NOT NULL,
    updated_at        BIGINT NOT NULL,
    UNIQUE(provider, provider_user_id),
    UNIQUE(user_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_user_oauth_accounts_user ON user_oauth_accounts(user_id);
