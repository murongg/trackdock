-- Trackdock L1 PostgreSQL Embeddable Public Widgets (0019)

CREATE TABLE IF NOT EXISTS project_widgets (
    id           UUID PRIMARY KEY,
    project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    widget_type  TEXT NOT NULL CHECK (widget_type IN ('realtime', 'counter', 'badge')),
    token        TEXT NOT NULL UNIQUE,
    enabled      BOOLEAN NOT NULL DEFAULT FALSE,
    options_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   BIGINT NOT NULL,
    updated_at   BIGINT NOT NULL,
    UNIQUE(project_id, widget_type)
);

CREATE INDEX IF NOT EXISTS idx_project_widgets_project
    ON project_widgets(project_id);
