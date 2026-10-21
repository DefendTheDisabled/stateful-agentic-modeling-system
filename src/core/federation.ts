/**
 * SAMS Federation Database Setup (§3.10, §8)
 * 
 * Federation DB at {WORKSPACE_ROOT}/.sams/federation.db provides:
 * - Project registry with path, git remote, entry counts
 * - Project grouping for scoped cross-project search
 * - Workspace-level TODO/IDEA/OBSERVATION registry
 * - Inter-project notifications
 * - Path history tracking
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, opendirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyFederationPragmas, applyConnectionPragmas, loadExtensions } from './database.js';
import { runMigrations } from './migrations.js';
import {
  FEDERATION_REGISTRATION_REQUIRED, FederationRootError, SAMSError, ValidationError, type FederationRootProblem,
} from '../errors.js';
import type { ProjectRegistration, RegistryEntryType } from '../types.js';

/** Federation DDL — Based on Appendix A (CP-028) */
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

-- DTD Registry (§8.6) — global TODO/IDEA/OBS/PLAN coordination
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
`;

/**
 * CP-stm-094 A: whether a selected workspace root is an existing, readable directory.
 * Returns null when it is, otherwise the problem and a bounded detail.
 */
export function checkWorkspaceDirectory(root: string): { problem: FederationRootProblem; detail: string } | null {
  let stats;
  try { stats = statSync(root); } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'missing_root', detail: 'Workspace directory does not exist' };
    return { problem: 'root_unreadable', detail: `Workspace directory is not accessible (${code ?? 'unknown error'})` };
  }
  if (!stats.isDirectory()) return { problem: 'root_not_directory', detail: 'Workspace path is not a directory' };
  try { opendirSync(root).closeSync(); } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { problem: 'root_unreadable', detail: `Workspace directory is not readable (${code ?? 'unknown error'})` };
  }
  return null;
}

/**
 * Open or create the federation database at {WORKSPACE_ROOT}/.sams/federation.db.
 *
 * CP-stm-094 A: the workspace must already exist as a directory. `.sams` is created
 * NON-recursively inside it, so a workspace removed or renamed after validation is never
 * recreated (the creating opener once rebuilt a renamed workspace's tree with an empty ledger).
 * Another opener's concurrent creation (`EEXIST`) is accepted once it is confirmed to be a
 * directory. Database creation inside an existing workspace is unchanged. Failures throw
 * {@link FederationRootError} (or the SQLite error) and leave no handle open.
 */
export function openFederation(
  workspaceRoot: string,
  /** Test seam: runs between validation and creation, to exercise the open race deterministically. */
  seam?: { afterValidation?: () => void },
): Database {
  const problem = checkWorkspaceDirectory(workspaceRoot);
  if (problem) throw new FederationRootError(problem.problem, workspaceRoot, problem.detail);
  seam?.afterValidation?.();
  const samsDir = join(workspaceRoot, '.sams');
  try {
    mkdirSync(samsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new FederationRootError('missing_root', workspaceRoot, 'Workspace directory disappeared before .sams could be created');
    }
    if (code !== 'EEXIST') throw error;
    let isDirectory: boolean;
    try { isDirectory = statSync(samsDir).isDirectory(); } catch {
      throw new FederationRootError('missing_root', workspaceRoot, 'Workspace .sams disappeared while opening');
    }
    if (!isDirectory) throw new FederationRootError('marker_not_directory', workspaceRoot, 'Workspace .sams exists but is not a directory');
  }

  const dbPath = join(samsDir, 'federation.db');
  const db = new Database(dbPath, { create: true });
  try {
    applyFederationPragmas(db);
    db.exec(FEDERATION_DDL);
  } catch (error) {
    try { db.close(); } catch { /* the open/initialization error is the one reported */ }
    throw error;
  }
  return db;
}

/** Agent reads never reach the initializer or fall back to the writable handle. */
export function openFederationReadonly(workspaceRoot: string): Database {
  return openPlainReadonly(join(workspaceRoot, '.sams', 'federation.db'));
}

function openPlainReadonly(path: string): Database {
  const db = new Database(path, { readonly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA busy_timeout = 2000');
    return db;
  } catch (error) { db.close(); throw error; }
}

export interface RegisteredReadProject { id: string; name: string; path: string; dbPath: string }
interface ReadProjectRow { id: string; name: string; path: string; db_relative: string; active: number }

export function resolveRegisteredReadProject(fed: Database | null | undefined, selector: string): RegisteredReadProject {
  if (!fed) throw new ValidationError('Federation unavailable; cannot resolve a registered project', 'project');
  const exact = fed.query<ReadProjectRow, [string]>(
    'SELECT id, name, path, db_relative, active FROM projects WHERE id = ?',
  ).get(selector);
  const matches = exact ? [exact] : fed.query<ReadProjectRow, [string]>(
    'SELECT id, name, path, db_relative, active FROM projects WHERE name = ? AND active = 1',
  ).all(selector);
  if (matches.length !== 1) throw new ValidationError(matches.length
    ? `Ambiguous registered project: ${selector}` : `Registered project not found: ${selector}`, 'project');
  const row = matches[0];
  if (!row.active) throw new ValidationError(`Registered project is inactive: ${selector}`, 'project');
  const dbPath = join(row.path, row.db_relative);
  if (!existsSync(dbPath)) throw new ValidationError(`Project database not found: ${row.name}`, 'project');
  return { id: row.id, name: row.name, path: row.path, dbPath };
}

/** No schema, migration, journal-mode change or target-db cache on this path. */
export function openRegisteredReadDb(project: RegisteredReadProject): Database {
  const db = openPlainReadonly(project.dbPath);
  try { loadExtensions(db); return db; }
  catch (error) { db.close(); throw error; }
}

/**
 * Register a project in the federation index (CP-028.08).
 * Accepts UUID from project_meta (not path-derived).
 * On path change: records path_history before updating.
 */
export function registerProject(
  fed: Database,
  projectId: string,
  projectPath: string,
  projectName?: string,
): void {
  // CP-stm-094 A: register/update/history is ONE short transaction, so a lock failure (and the
  // lazy maintenance retry after it) can never leave a path_history row without its update.
  // A caller already inside a transaction keeps ownership of it.
  const ownTransaction = !fed.inTransaction;
  if (ownTransaction) fed.exec('BEGIN IMMEDIATE');
  try {
    // Check if path has changed (rename/move detection — CP-028.08)
    const existing = fed.query<{ path: string }, [string]>(
      'SELECT path FROM projects WHERE id = ?'
    ).get(projectId);

    if (existing && existing.path !== projectPath) {
      // Record path change in history
      fed.prepare(
        `INSERT INTO path_history (project_id, old_path, new_path) VALUES (?, ?, ?)`
      ).run(projectId, existing.path, projectPath);
    }

    fed.query(
      `INSERT INTO projects (id, name, path, created_at, last_accessed)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         path = excluded.path,
         active = 1,
         last_accessed = datetime('now')`
    ).run(projectId, projectName ?? projectId, projectPath);

    // CP-027 audit F1: Increment federation backup change counter
    try {
      fed.exec(
        `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
      );
    } catch { /* non-fatal — user_preferences may not exist in test DBs */ }
    if (ownTransaction) fed.exec('COMMIT');
  } catch (error) {
    if (ownTransaction) {
      try { fed.exec('ROLLBACK'); } catch { /* no transaction left to roll back */ }
    }
    throw error;
  }
}

// ─── Own-registration binding (CP-stm-094 A) ───────────────

/**
 * Lexical comparison key for a registered project path: absolute, separators unified, no
 * trailing separator; ASCII case-folded on Windows. Not a realpath/alias identity.
 */
export function federationPathKey(path: string): string {
  let key = resolve(path).replace(/[\\/]+/g, '/');
  if (key.length > 1 && key.endsWith('/') && !/^[A-Za-z]:\/$/.test(key)) key = key.replace(/\/+$/, '');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

/**
 * A ledger fact, not a refresh result: `active` when the federation holds an active row with
 * this project's UUID at this path; `absent` when the read succeeded and no such row exists;
 * `unknown` when the read failed (not evidence of absence).
 */
export type OwnBindingFact = 'active' | 'absent' | 'unknown';

/** The project a plugin federation handle acts for, bound by `plugin/index.ts`. */
export interface FederationBindingGuard {
  readonly projectId: string;
  readonly projectPath: string;
  /** Live-fact observer (the plugin's runtime record updates itself from each check). */
  onFact?: (fact: OwnBindingFact) => void;
}

const federationBindingGuards = new WeakMap<Database, FederationBindingGuard>();

/** Bind the own-registration guard to a plugin federation handle (CP-stm-094 A6). */
export function bindFederationGuard(fed: Database, guard: FederationBindingGuard): void {
  federationBindingGuards.set(fed, guard);
}

/** Read the own-binding ledger fact for a project at a path. Never throws. */
export function readOwnBinding(fed: Database, projectId: string, projectPath: string): OwnBindingFact {
  try {
    const row = fed.query<{ path: string; active: number }, [string]>(
      'SELECT path, active FROM projects WHERE id = ?',
    ).get(projectId);
    return row && row.active === 1 && federationPathKey(row.path) === federationPathKey(projectPath) ? 'active' : 'absent';
  } catch {
    return 'unknown';
  }
}

/**
 * Whether an own-ID-dependent federation mutation may proceed on this handle. Rechecked live at
 * each mutation: a failed refresh or a copied flag is never the authority. A handle with no bound
 * guard (library callers, test fixtures) is unaffected.
 */
export function ownFederationBinding(fed: Database | null | undefined): { allowed: true } | { allowed: false; fact: OwnBindingFact } {
  if (!fed) return { allowed: true };
  const guard = federationBindingGuards.get(fed);
  if (!guard) return { allowed: true };
  const fact = readOwnBinding(fed, guard.projectId, guard.projectPath);
  try { guard.onFact?.(fact); } catch { /* the observer cannot change the decision */ }
  return fact === 'active' ? { allowed: true } : { allowed: false, fact };
}

/** Message for a refused own-registration-dependent mutation. */
export function federationRegistrationRequiredMessage(operation: string, fact: OwnBindingFact): string {
  return `${operation} refused: this window has not confirmed an active federation registration for this project at this path`
    + ` (${fact === 'unknown' ? 'registration unreadable' : 'no active registration'}). Federation reads, local state and other targets continue.`;
}

/** Throw FEDERATION_REGISTRATION_REQUIRED unless the own binding is confirmed (CP-stm-094 A6). */
export function requireOwnFederationBinding(fed: Database | null | undefined, operation: string): void {
  const binding = ownFederationBinding(fed);
  if (!binding.allowed) {
    throw new SAMSError(FEDERATION_REGISTRATION_REQUIRED, federationRegistrationRequiredMessage(operation, binding.fact));
  }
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

/** Registry tables that should exist in federation.db */
export const FEDERATION_REGISTRY_TABLES = [
  'registry_entries',
  'registry_project_associations',
  'registry_cross_refs',
] as const;

// ─── Registry Helper Functions (§8.6) ───────────────────────

/**
 * Get the next sequential type_seq for a registry entry type (§8.6.2).
 * Returns the next available sequence number (e.g., TODO-001, TODO-002...).
 */
export function getNextRegistryId(fed: Database, entryType: RegistryEntryType): number {
  const row = fed.query<{ max_seq: number | null }, [string]>(
    'SELECT MAX(type_seq) AS max_seq FROM registry_entries WHERE entry_type = ?'
  ).get(entryType);
  return (row?.max_seq ?? 0) + 1;
}

/**
 * Create a new registry entry with auto-generated type_seq (§8.6.2).
 * Uses atomic inline subquery to avoid UNIQUE constraint violations under concurrent access.
 * Returns the new entry's rowid and display ID (e.g., 'TODO-025').
 */
export function createRegistryEntry(
  fed: Database,
  entry: {
    entry_type: RegistryEntryType;
    title: string;
    content: string;
    status?: string;
    priority?: string | null;
    source_type?: string;
    created_by_agent?: string | null;
    created_in_session?: string | null;
    created_in_project?: string | null;
  },
): { id: number; type_seq: number; display_id: string } {
  // Atomic inline subquery: SELECT MAX(type_seq) + 1 within the INSERT
  // prevents UNIQUE constraint violations under concurrent access (Fix-4)
  const result = fed.prepare(`
    INSERT INTO registry_entries (
      entry_type, type_seq, title, content, status, priority,
      source_type, created_by_agent, created_in_session, created_in_project
    ) VALUES (
      ?,
      (SELECT COALESCE(MAX(type_seq), 0) + 1 FROM registry_entries WHERE entry_type = ?),
      ?, ?, ?, ?, ?, ?, ?, ?
    )
  `).run(
    entry.entry_type,
    entry.entry_type,
    entry.title,
    entry.content,
    entry.status ?? 'open',
    entry.priority ?? null,
    entry.source_type ?? 'user_directed',
    entry.created_by_agent ?? null,
    entry.created_in_session ?? null,
    entry.created_in_project ?? null,
  );

  // CP-027 audit F1: Increment federation backup change counter
  try {
    fed.exec(
      `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
    );
  } catch { /* non-fatal — user_preferences may not exist in test DBs */ }

  const newId = Number(result.lastInsertRowid);

  // Fetch the generated type_seq back
  const seqRow = fed.query<{ type_seq: number }, [number]>(
    'SELECT type_seq FROM registry_entries WHERE id = ?'
  ).get(newId);
  const typeSeq = seqRow?.type_seq ?? 1;

  const DISPLAY_PREFIX: Record<string, string> = {
    todo: 'TODO', idea: 'IDEA', observation: 'OBS', plan: 'PLAN',
  };
  const prefix = DISPLAY_PREFIX[entry.entry_type] ?? entry.entry_type.toUpperCase();
  const displayId = `${prefix}-${String(typeSeq).padStart(3, '0')}`;

  return {
    id: newId,
    type_seq: typeSeq,
    display_id: displayId,
  };
}

/**
 * Update an existing registry entry (§8.6.4).
 * Only updates provided fields. Always updates modified_at.
 */
export function updateRegistryEntry(
  fed: Database,
  id: number,
  updates: Partial<{
    title: string;
    content: string;
    status: string;
    priority: string | null;
    completed_at: string | null;
    completion_note: string | null;
    deferred_until: string | null;
    transferred_to: string | null;
  }>,
): number {
  const setClauses: string[] = ["modified_at = datetime('now')"];
  const params: any[] = [];

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      setClauses.push(`${key} = ?`);
      params.push(value);
    }
  }

  params.push(id);
  const result = fed.prepare(
    `UPDATE registry_entries SET ${setClauses.join(', ')} WHERE id = ?`
  ).run(...params);

  // CP-027: Increment federation backup change counter
  if (result.changes > 0) {
    try {
      fed.exec(
        `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
      );
    } catch { /* non-fatal — user_preferences may not exist in test DBs */ }
  }

  return result.changes;
}

/**
 * Get registry entries with optional filters (§8.6.4).
 */
export function getRegistryEntries(
  fed: Database,
  filters?: {
    entry_type?: string;
    status?: string;
    created_in_project?: string;
    limit?: number;
  },
): any[] {
  let sql = 'SELECT * FROM registry_entries WHERE 1=1';
  const params: any[] = [];

  if (filters?.entry_type) {
    sql += ' AND entry_type = ?';
    params.push(filters.entry_type);
  }
  if (filters?.status) {
    sql += ' AND status = ?';
    params.push(filters.status);
  }
  if (filters?.created_in_project) {
    sql += ' AND created_in_project = ?';
    params.push(filters.created_in_project);
  }

  sql += ' ORDER BY modified_at DESC';

  if (filters?.limit) {
    sql += ' LIMIT ?';
    params.push(filters.limit);
  }

  return fed.prepare(sql).all(...params);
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
 * Resolve a target project by UUID OR project name from federation.db (§8.5, CP-017, CP-028.07).
 * Accepts EITHER UUID (projects.id) or human-readable name (projects.name).
 * Returns the DB path and project name, or null if not found.
 */
export function resolveTargetProject(
  fed: Database,
  targetProjectId: string,
): ResolvedTargetProject | null {
  // Try exact ID match first, then name match (CP-028.07)
  const row = fed.query<{ id: string; path: string; name: string; db_relative: string }, [string, string]>(
    `SELECT id, path, name, db_relative FROM projects WHERE (id = ? OR name = ?) AND active = 1`
  ).get(targetProjectId, targetProjectId);

  if (!row) return null;

  const dbPath = join(row.path, row.db_relative);
  if (!existsSync(dbPath)) return null;

  return {
    dbPath,
    projectName: row.name,
    projectId: row.id,
  };
}

// ─── Orphaned Project Cleanup (CP-028.06) ──────────────────

/**
 * Deactivate projects whose sams.db no longer exists on disk.
 * Called after registerProject() on each plugin init.
 * Sets active=0 for dead projects (30-day grace period before deletion).
 */
export function deactivateStaleProjects(fed: Database): number {
  const projects = fed.query<{ id: string; path: string; db_relative: string }, []>(
    'SELECT id, path, db_relative FROM projects WHERE active = 1'
  ).all();
  let deactivated = 0;
  for (const p of projects) {
    const dbPath = join(p.path, p.db_relative);
    if (!existsSync(dbPath)) {
      fed.prepare('UPDATE projects SET active = 0 WHERE id = ?').run(p.id);
      deactivated++;
    }
  }
  // CP-027: Increment federation backup change counter if any projects deactivated
  if (deactivated > 0) {
    try {
      fed.exec(
        `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
      );
    } catch { /* non-fatal */ }
  }
  return deactivated;
}

/**
 * Delete projects that have been inactive (active=0) for >30 days.
 * Also cleans up associated notifications and path_history.
 * Called during Tier 1 maintenance.
 */
export function pruneInactiveProjects(fed: Database): number {
  const result = fed.prepare(`
    DELETE FROM projects WHERE active = 0 AND last_accessed < datetime('now', '-30 days')
  `).run();
  // Clean up orphaned data for deleted projects
  fed.exec(`
    DELETE FROM cross_project_notifications
    WHERE from_project_id NOT IN (SELECT id FROM projects)
       OR to_project_id NOT IN (SELECT id FROM projects);
    DELETE FROM path_history
    WHERE project_id NOT IN (SELECT id FROM projects);
  `);
  // CP-027: Increment federation backup change counter if any projects pruned
  if (result.changes > 0) {
    try {
      fed.exec(
        `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
      );
    } catch { /* non-fatal */ }
  }
  return result.changes;
}

// ─── targetDbCache Shutdown Cleanup (CP-028.10) ─────────────

/**
 * Close all cached target project DB connections.
 * Called during plugin shutdown to ensure WAL checkpoint and clean close.
 */
export function closeCachedTargetDbs(): void {
  for (const [, db] of targetDbCache) {
    try { db.close(); } catch { /* ignore */ }
  }
  targetDbCache.clear();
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
  // Apply full project DB pragmas (trusted_schema, recursive_triggers, etc.)
  applyConnectionPragmas(db);
  // CP-stm-080 Part C (audit S-2): sqlite-vec is per-connection, and every target_project write —
  // including one naming the writer's own project — writes vectors through THIS connection.
  // Without vec0 each vector write failed (the false-'complete' population). Loaded before the
  // migrations, as the plugin's own connections are. loadExtensions never throws: on failure
  // the target stays usable and a vector write ends 'pending' for the target's backfill.
  loadExtensions(db);
  // CP-053 C-07: bring the target DB to the current schema BEFORE any cross-project
  // write, so a migrated local project can never write against a not-yet-migrated
  // remote schema (closes the staged-rollout window). Migrations are idempotent/guarded.
  const migrationResult = runMigrations(db);
  if (!migrationResult.success) {
    try { db.close(); } catch { /* ignore close failure during abort */ }
    throw new SAMSError(
      'TARGET_MIGRATION_FAILED',
      `Target project database migration failed for ${dbPath}: ${migrationResult.error}`,
    );
  }
  targetDbCache.set(dbPath, db);
  return db;
}

/**
 * Create a cross-project notification in federation.db (§8.5, CP-017).
 * Notifies the target project's next injection about the new entry.
 *
 * @param sourceEntryId Optional source entry ID to store in structured column (Fix-5)
 */
export function createCrossProjectNotification(
  fed: Database,
  sourceProjectId: string,
  targetProjectId: string,
  entryTitle: string,
  entryId: string,
  actorId: string,
  sourceEntryId?: string,
): void {
  fed.prepare(`
    INSERT INTO cross_project_notifications
    (from_project_id, to_project_id, source_entry_id, notification_type, content, created_at)
    VALUES (?, ?, ?, 'info', ?, datetime('now'))
  `).run(
    sourceProjectId,
    targetProjectId,
    sourceEntryId ?? entryId,
    `New cross-project entry: ${entryTitle} (${entryId}) from ${actorId}`,
  );

  // CP-027 audit F1: Increment federation backup change counter
  try {
    fed.exec(
      `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
    );
  } catch { /* non-fatal — user_preferences may not exist in test DBs */ }
}
