-- Trackdock Instance Admin & Organization Quota Foundations (0012)

ALTER TABLE users ADD COLUMN is_instance_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN disabled_at INTEGER;

-- Promote the earliest existing user on upgraded instances so the initial owner retains global control.
UPDATE users
SET is_instance_admin = 1
WHERE id = (SELECT id FROM users ORDER BY created_at ASC LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM users WHERE is_instance_admin = 1);

ALTER TABLE organizations ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'));
ALTER TABLE organizations ADD COLUMN monthly_event_limit INTEGER;
ALTER TABLE organizations ADD COLUMN retention_days INTEGER;
