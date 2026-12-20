CREATE TABLE IF NOT EXISTS analytics_groups (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    data JSONB NOT NULL,
    PRIMARY KEY (project_id, group_id)
);
