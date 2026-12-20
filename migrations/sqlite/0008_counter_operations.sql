CREATE TABLE IF NOT EXISTS counter_operations (
    project_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    PRIMARY KEY (project_id, profile_id, operation_id)
);
