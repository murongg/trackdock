-- Trackdock L1 PostgreSQL Instance Admin & Organization Quota Foundations (0013)

ALTER TABLE users ADD COLUMN IF NOT EXISTS is_instance_admin BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at BIGINT;

-- Promote the earliest existing user on upgraded instances so the initial owner retains global control.
UPDATE users
SET is_instance_admin = TRUE
WHERE id = (SELECT id FROM users ORDER BY created_at ASC LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM users WHERE is_instance_admin = TRUE);

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'));
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS monthly_event_limit BIGINT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS retention_days INTEGER;
