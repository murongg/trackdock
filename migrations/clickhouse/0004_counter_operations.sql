CREATE TABLE IF NOT EXISTS counter_operations (
    project_id UUID,
    profile_id String,
    operation_id UUID,
    metric_key String,
    value Float64,
    updated_at Int64
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (project_id, profile_id, operation_id);
