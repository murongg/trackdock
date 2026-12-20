-- OpenPanel-style project platform type: 'web' | 'app' | 'backend'.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS project_type TEXT NOT NULL DEFAULT 'web';
