-- Frozen fixture: FEDERATION_DDL of SAMS a9867a6 (src/core/federation.ts), the pre-CP-stm-094 ledger
-- shape (projects unchanged since v0.21.2). Used only to build legacy ledgers for the D migration tests.
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
    db_relative TEXT NOT NULL DEFAULT '.state/sams.db', git_remote TEXT,
    git_common_dir TEXT, schema_version INTEGER DEFAULT 1,
    entry_count INTEGER DEFAULT 0, last_accessed TEXT, last_synced TEXT,
    state_summary TEXT, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS project_groups (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    description TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS project_group_members (
    group_id INTEGER NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, project_id)
) STRICT;

-- DTD Registry (┬º8.6) ΓÇö global TODO/IDEA/OBS/PLAN coordination
CREATE TABLE IF NOT EXISTS registry_entries (
    id              INTEGER PRIMARY KEY,
    entry_type      TEXT    NOT NULL CHECK(entry_type IN ('todo', 'idea', 'observation', 'plan')),
    type_seq        INTEGER NOT NULL,
    title           TEXT    NOT NULL,
    content         TEXT    NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'open'
                    CHECK(status IN ('open', 'in_progress', 'done', 'deferred', 'transferred')),
    priority        TEXT    CHECK(priority IN ('critical', 'high', 'medium', 'low')),
    source_type     TEXT    NOT NULL DEFAULT 'user_directed'
                    CHECK(source_type IN ('user_directed', 'agent_suggested')),
    created_by_agent TEXT,
    created_in_session TEXT,
    created_in_project TEXT,
    completed_at    TEXT,
    completion_note TEXT,
    deferred_until  TEXT,
    transferred_to  TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    modified_at     TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE(entry_type, type_seq)
) STRICT;

-- Multi-project association (entries can reference multiple projects)
CREATE TABLE IF NOT EXISTS registry_project_associations (
    id              INTEGER PRIMARY KEY,
    registry_id     INTEGER NOT NULL REFERENCES registry_entries(id) ON DELETE CASCADE,
    project_id      TEXT    NOT NULL,
    UNIQUE(registry_id, project_id)
) STRICT;

-- Cross-references between registry entries
CREATE TABLE IF NOT EXISTS registry_cross_refs (
    id              INTEGER PRIMARY KEY,
    source_id       INTEGER NOT NULL REFERENCES registry_entries(id) ON DELETE CASCADE,
    target_id       INTEGER NOT NULL REFERENCES registry_entries(id) ON DELETE CASCADE,
    ref_type        TEXT    NOT NULL CHECK(ref_type IN ('related', 'depends_on', 'blocks', 'spawned_from', 'supersedes')),
    UNIQUE(source_id, target_id, ref_type)
) STRICT;

CREATE TABLE IF NOT EXISTS cross_project_notifications (
    id INTEGER PRIMARY KEY,
    from_project_id TEXT NOT NULL REFERENCES projects(id),
    to_project_id TEXT NOT NULL REFERENCES projects(id),
    source_entry_id TEXT, notification_type TEXT NOT NULL CHECK (notification_type IN ('info','action_required','fyi')),
    content TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), read_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS path_history (
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    old_path TEXT NOT NULL, new_path TEXT NOT NULL,
    detected_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS user_preferences (
    key TEXT PRIMARY KEY, value TEXT NOT NULL,
    modified_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_projects_active ON projects(active, last_accessed DESC);
CREATE INDEX IF NOT EXISTS idx_registry_type_status ON registry_entries(entry_type, status)
    WHERE status NOT IN ('done', 'transferred');
CREATE INDEX IF NOT EXISTS idx_registry_project ON registry_entries(created_in_project)
    WHERE created_in_project IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_registry_modified ON registry_entries(modified_at DESC);
CREATE INDEX IF NOT EXISTS idx_registry_assoc_registry ON registry_project_associations(registry_id);
CREATE INDEX IF NOT EXISTS idx_registry_assoc_project ON registry_project_associations(project_id);
CREATE INDEX IF NOT EXISTS idx_registry_xref_source ON registry_cross_refs(source_id);
CREATE INDEX IF NOT EXISTS idx_registry_xref_target ON registry_cross_refs(target_id);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON cross_project_notifications(to_project_id, read) WHERE read = 0;
CREATE INDEX IF NOT EXISTS idx_path_history_project ON path_history(project_id);
