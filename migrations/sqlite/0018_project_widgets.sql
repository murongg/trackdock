-- Trackdock L0 SQLite Embeddable Public Widgets (0018)

CREATE TABLE IF NOT EXISTS project_widgets (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    widget_type  TEXT NOT NULL CHECK (widget_type IN ('realtime', 'counter', 'badge')),
    token        TEXT NOT NULL UNIQUE,
    enabled      INTEGER NOT NULL DEFAULT 0,
    options_json TEXT NOT NULL DEFAULT '{}',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    UNIQUE(project_id, widget_type)
);

CREATE INDEX IF NOT EXISTS idx_project_widgets_project
    ON project_widgets(project_id);
