-- OpenPanel-style project platform type: 'web' | 'app' | 'backend'.
ALTER TABLE projects ADD COLUMN project_type TEXT NOT NULL DEFAULT 'web';
