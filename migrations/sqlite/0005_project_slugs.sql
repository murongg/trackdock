-- Trackdock L0 SQLite Project Slugs (0005)
-- Adds OpenPanel-style URL-friendly `slug` per project, unique within each organization.

ALTER TABLE projects ADD COLUMN slug TEXT NOT NULL DEFAULT '';

-- Backfill any pre-existing projects cleanly so the unique index never collides.
UPDATE projects
SET slug = CASE
    WHEN lower(trim(name)) = 'default project' THEN 'default'
    ELSE 'proj-' || lower(substr(replace(id, '-', ''), 1, 8))
END
WHERE slug = '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_org_slug ON projects(org_id, slug);
