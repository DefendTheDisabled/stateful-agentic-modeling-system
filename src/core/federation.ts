/**
 * SAMS Federation Database Setup (§3.10, §8)
 * 
 * Federation DB at {DTD_ROOT}/.sams/federation.db provides:
 * - Project registry with path, git remote, entry counts
 * - Project grouping for scoped cross-project search
 * - DTD-level TODO/IDEA/OBSERVATION registry
 * - Inter-project notifications
 * - Path history tracking
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { applyFederationPragmas } from './database.js';
import type { ProjectRegistration } from '../types.js';

/** Federation DDL — VERBATIM from Appendix A (L4824-4897) */
const FEDERATION_DDL = `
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

CREATE TABLE IF NOT EXISTS registry_entries (
    id INTEGER PRIMARY KEY, entry_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK (type IN ('TODO','OBSERVATION','IDEA')),
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','DONE','DEFERRED')),
    priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW','NORMAL','HIGH','CRITICAL')),
    source_project_id TEXT REFERENCES projects(id),
    source_session_id TEXT,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('agent','user','icm','system')),
    actor_id TEXT, tags TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    modified_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT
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
CREATE INDEX IF NOT EXISTS idx_registry_type_status ON registry_entries(type, status) WHERE status != 'DONE';
CREATE INDEX IF NOT EXISTS idx_registry_project ON registry_entries(source_project_id) WHERE source_project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON cross_project_notifications(to_project_id, read) WHERE read = 0;
CREATE INDEX IF NOT EXISTS idx_path_history_project ON path_history(project_id);
`;

/**
 * Open or create the federation database at {DTD_ROOT}/.sams/federation.db
 * Creates the .sams/ directory if it doesn't exist.
 */
export function openFederation(dtdRoot: string): Database {
  const samsDir = join(dtdRoot, '.sams');
  if (!existsSync(samsDir)) {
    mkdirSync(samsDir, { recursive: true });
  }

  const dbPath = join(samsDir, 'federation.db');
  const db = new Database(dbPath, { create: true });
  applyFederationPragmas(db);
  db.exec(FEDERATION_DDL);

  return db;
}

/**
 * Register a project in the federation index.
 */
export function registerProject(
  fed: Database,
  projectId: string,
  projectPath: string,
  projectName?: string,
): void {
  fed.query(
    `INSERT INTO projects (id, name, path, created_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, path = excluded.path`
  ).run(projectId, projectName ?? projectId, projectPath);
}

/**
 * Get all registered projects from the federation index.
 */
export function getRegisteredProjects(fed: Database): ProjectRegistration[] {
  const rows = fed.query<ProjectRegistration, []>(
    `SELECT id, name, path, db_relative, git_remote, schema_version,
            entry_count, last_accessed, active
     FROM projects
     ORDER BY last_accessed DESC`
  ).all();
  return rows;
}

// ─── Cross-Project Write Support (§8.5, CP-017) ────────────

/** Result of resolving a target project for cross-project writes */
export interface ResolvedTargetProject {
  dbPath: string;
  projectName: string;
  projectId: string;
}

/** Module-level cache for target project DB connections */
const targetDbCache = new Map<string, Database>();

/**
 * Resolve a target project by ID from federation.db (§8.5, CP-017).
 * Returns the DB path and project name, or null if not found.
 */
export function resolveTargetProject(
  fed: Database,
  targetProjectId: string,
): ResolvedTargetProject | null {
  const row = fed.query<{ id: string; path: string; name: string; db_relative: string }, [string]>(
    `SELECT id, path, name, db_relative FROM projects WHERE id = ? AND active = 1`
  ).get(targetProjectId);

  if (!row) return null;

  const dbPath = join(row.path, row.db_relative);
  if (!existsSync(dbPath)) return null;

  return {
    dbPath,
    projectName: row.name,
    projectId: row.id,
  };
}

/**
 * Open or get cached target project DB for cross-project writes (§8.5, CP-017).
 * Lazily cached — connections remain open for repeated cross-project writes.
 */
export function openTargetDb(dbPath: string): Database {
  const cached = targetDbCache.get(dbPath);
  if (cached) return cached;

  // bun:sqlite requires { create: true } to open existing files without error
  // File existence is already verified by resolveTargetProject()
  const db = new Database(dbPath);
  // Apply basic pragmas for write access
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  targetDbCache.set(dbPath, db);
  return db;
}

/**
 * Create a cross-project notification in federation.db (§8.5, CP-017).
 * Notifies the target project's next injection about the new entry.
 */
export function createCrossProjectNotification(
  fed: Database,
  sourceProjectId: string,
  targetProjectId: string,
  entryTitle: string,
  entryId: string,
  actorId: string,
): void {
  fed.prepare(`
    INSERT INTO cross_project_notifications
    (from_project_id, to_project_id, notification_type, content, created_at)
    VALUES (?, ?, 'info', ?, datetime('now'))
  `).run(
    sourceProjectId,
    targetProjectId,
    `New cross-project entry: ${entryTitle} (${entryId}) from ${actorId}`,
  );
}
