-- Trackdock L1 PostgreSQL Multi-Tenancy Invitations Schema (0004)

CREATE TABLE IF NOT EXISTS org_invitations (
    id          UUID PRIMARY KEY,
    org_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email       TEXT NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'write', 'read')),
    token       TEXT NOT NULL UNIQUE,
    invited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    expires_at  BIGINT NOT NULL,
    accepted_at BIGINT,
    created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_org_invites_org ON org_invitations(org_id);
CREATE INDEX IF NOT EXISTS idx_org_invites_token ON org_invitations(token);
