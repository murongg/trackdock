-- Trackdock L1 PostgreSQL Project Slugs (0005)
-- Adds OpenPanel-style URL-friendly `slug` per project, unique within each organization.

ALTER TABLE projects ADD COLUMN IF NOT EXISTS slug TEXT NOT NULL DEFAULT '';

UPDATE projects
SET slug = CASE
    WHEN lower(trim(name)) = 'default project' THEN 'default'
    ELSE 'proj-' || lower(substr(replace(id::text, '-', ''), 1, 8))
END
WHERE slug = '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_org_slug ON projects(org_id, slug);
