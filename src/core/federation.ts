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
import { watchStatements } from './slow-statement.js';
import { existsSync, mkdirSync, opendirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyFederationPragmas, applyConnectionPragmas, loadExtensions, FinalizingDatabase } from './database.js';
import { migrationPlan } from './migration-gate.js';
import { assertPostCp068RoleInvariant, assertPostV10SchemaInvariants, getMigrationManifest } from './migrations.js';
import { admitDatabaseFrom, admitRemoteDatabase } from './remote-admission.js';
import { referenceTableDefinition, storedTableDefinition } from './table-definition.js';
import {
  FEDERATION_REGISTRATION_REQUIRED, FederationIdentityError, FederationRootError, SAMSError, ValidationError,
  type FederationRootProblem,
} from '../errors.js';
import { BUSY_TIMEOUT, DEV_REGISTRY_PROJECT_ID, FEDERATION_DIR_GITIGNORE } from '../constants.js';
import type { ProjectRegistration, RegistryEntryType } from '../types.js';

/**
 * The `projects` table (CP-028; CP-stm-094 D). A current path CLAIM is unique only among active
 * rows (`idx_projects_active_path`, created by {@link ensureFederationProjectsShape}); inactive
 * rows keep their address and links without monopolizing the path. `missing_since` is the first
 * observed unavailability in the current absence episode, not the disconnection time.
 */
function projectsTableSql(name: string, ifNotExists: boolean): string {
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL,
    db_relative TEXT NOT NULL DEFAULT '.state/sams.db', git_remote TEXT,
    git_common_dir TEXT, schema_version INTEGER DEFAULT 1,
    entry_count INTEGER DEFAULT 0, last_accessed TEXT, last_synced TEXT,
    state_summary TEXT, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    missing_since TEXT
) STRICT;`;
}

/** The pre-CP-stm-094 `projects` shape (unchanged since v0.21.2): the only rebuild source. */
const LEGACY_PROJECTS_SQL = `CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
    db_relative TEXT NOT NULL DEFAULT '.state/sams.db', git_remote TEXT,
    git_common_dir TEXT, schema_version INTEGER DEFAULT 1,
    entry_count INTEGER DEFAULT 0, last_accessed TEXT, last_synced TEXT,
    state_summary TEXT, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;`;

const LEGACY_PROJECT_COLUMNS = [
  'id', 'name', 'path', 'db_relative', 'git_remote', 'git_common_dir', 'schema_version',
  'entry_count', 'last_accessed', 'last_synced', 'state_summary', 'active', 'created_at',
] as const;

const PROJECTS_ACTIVE_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_projects_active ON projects(active, last_accessed DESC)';
const PROJECTS_ACTIVE_PATH_INDEX_SQL = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_active_path ON projects(path) WHERE active = 1';

/** Federation DDL — Based on Appendix A (CP-028) */
export const FEDERATION_DDL = `
${projectsTableSql('projects', true)}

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
  /**
   * Test seams: `afterValidation` runs between validation and creation, to exercise the open race
   * deterministically; `migration` reaches the CP-stm-094 D projects rebuild.
   */
  seam?: { afterValidation?: () => void; migration?: ProjectsMigrationSeam },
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
  // Design audit SAMS-08: .sams holds project names, paths and notices; a `*` rule file inside it keeps the folder out
  // of Git when the workspace is inside a repository. Exclusive create: an existing .sams/.gitignore is never
  // overwritten, and a failure to write one does not stop the federation opening (as for .state/.gitignore).
  try { writeFileSync(join(samsDir, '.gitignore'), FEDERATION_DIR_GITIGNORE, { flag: 'wx' }); } catch { /* present, or not writable */ }

  const dbPath = join(samsDir, 'federation.db');
  const db = watchStatements(new Database(dbPath, { create: true }), 'federation-write');
  try {
    applyFederationPragmas(db);
    db.exec(FEDERATION_DDL);
    // CP-stm-094 D: one federation-only schema step (never the project runMigrations). A
    // legacy ledger is rebuilt once; a current one is inspected only. Drift fails the open.
    ensureFederationProjectsShape(db, seam?.migration);
  } catch (error) {
    try { db.close(); } catch { /* the open/initialization error is the one reported */ }
    throw error;
  }
  return db;
}

// ─── Projects table shape and its one-time rebuild (CP-stm-094 D) ─────

/** Test seams for the legacy rebuild: each runs inside its transaction and may throw. */
export interface ProjectsMigrationSeam {
  afterCopy?: (db: Database) => void;
  afterDrop?: (db: Database) => void;
  beforeCommit?: (db: Database) => void;
}

const REBUILD_TABLE = 'projects_cp094_rebuild';
/** Tables whose foreign keys reference `projects` in the supported schema. */
const KNOWN_PROJECT_REFERENCERS = ['cross_project_notifications', 'path_history', 'project_group_members'] as const;

interface ColumnShape { name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }
interface IndexShape { name: string; unique: number; origin: string; partial: number; columns: string[]; sql: string | null }

function columnShapes(db: Database, table: string): ColumnShape[] {
  return db.query<ColumnShape, [string]>(
    'SELECT name, type, "notnull" AS "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
  ).all(table);
}

function indexShapes(db: Database, table: string): IndexShape[] {
  const list = db.query<{ name: string; unique: number; origin: string; partial: number }, [string]>(
    'SELECT name, "unique" AS "unique", origin, partial FROM pragma_index_list(?)',
  ).all(table);
  return list.map(index => ({
    ...index,
    columns: db.query<{ name: string | null }, [string]>('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(index.name).map(column => column.name ?? ''),
    sql: db.query<{ sql: string | null }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(index.name)?.sql ?? null,
  }));
}

let projectsReferenceShapes: { legacy: string; current: string } | null = null;

/** Column shapes of the legacy and current DDL, read from SQLite itself rather than hand-copied. */
function referenceShapes(): { legacy: string; current: string } {
  if (projectsReferenceShapes) return projectsReferenceShapes;
  const reference = new Database(':memory:');
  try {
    reference.exec(LEGACY_PROJECTS_SQL);
    const legacy = JSON.stringify(columnShapes(reference, 'projects'));
    reference.exec('DROP TABLE projects');
    reference.exec(projectsTableSql('projects', false));
    projectsReferenceShapes = { legacy, current: JSON.stringify(columnShapes(reference, 'projects')) };
    return projectsReferenceShapes;
  } finally { reference.close(); }
}

function normalizedSql(sql: string | null): string {
  return (sql ?? '').replace(/\s+IF\s+NOT\s+EXISTS\s+/i, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

export type ProjectsShape =
  | { kind: 'current'; activePathIndex: boolean }
  | { kind: 'legacy' }
  | { kind: 'drift'; detail: string };

/** Classify the `projects` table by inspection only (no writes). */
export function classifyProjectsShape(db: Database): ProjectsShape {
  const table = db.query<{ sql: string | null }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'projects'",
  ).get();
  if (!table?.sql) return { kind: 'drift', detail: 'projects table missing' };
  if (!/\)\s*STRICT\s*;?\s*$/i.test(table.sql)) return { kind: 'drift', detail: 'projects table is not STRICT' };
  const columns = JSON.stringify(columnShapes(db, 'projects'));
  const indexes = indexShapes(db, 'projects');
  const unconditionalPath = indexes.find(index => index.unique && !index.partial && index.columns.join(',') === 'path');
  const reference = referenceShapes();
  if (columns === reference.legacy) {
    if (!unconditionalPath || unconditionalPath.origin !== 'u') {
      return { kind: 'drift', detail: 'legacy columns without the legacy path constraint' };
    }
    // The rebuild re-creates the table from the current DDL, so anything the column/index pragmas
    // do not show (CHECK, collation, an outbound foreign key, any other clause) would be dropped
    // silently. Only the exact supported legacy definition is a rebuild source (audit M-D2).
    const outbound = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM pragma_foreign_key_list('projects')").get()?.count ?? 0;
    if (outbound) return { kind: 'drift', detail: `projects declares ${outbound} foreign key reference(s) the supported legacy table does not` };
    if (storedTableDefinition(db, 'projects') !== referenceTableDefinition(LEGACY_PROJECTS_SQL, 'projects')) {
      return { kind: 'drift', detail: 'the projects definition differs from the supported legacy table (constraints, collations or other clauses)' };
    }
    return { kind: 'legacy' };
  }
  if (columns === reference.current) {
    if (unconditionalPath) return { kind: 'drift', detail: 'unconditional path uniqueness on the current columns' };
    const activePath = indexes.find(index => index.name === 'idx_projects_active_path');
    if (activePath && normalizedSql(activePath.sql) !== normalizedSql(PROJECTS_ACTIVE_PATH_INDEX_SQL)) {
      return { kind: 'drift', detail: 'idx_projects_active_path has an unexpected definition' };
    }
    return { kind: 'current', activePathIndex: Boolean(activePath) };
  }
  return { kind: 'drift', detail: 'unrecognized projects columns' };
}

/**
 * Bring `projects` to the CP-stm-094 D shape: inspection on a current ledger (creating only the
 * active-path index when absent); one transactional rebuild on the exact legacy shape. Unknown
 * schema throws and leaves the ledger unchanged.
 */
export function ensureFederationProjectsShape(
  db: Database,
  seam?: ProjectsMigrationSeam,
): 'current' | 'created_index' | 'migrated' {
  const shape = classifyProjectsShape(db);
  if (shape.kind === 'drift') {
    throw new SAMSError('FEDERATION_SCHEMA_DRIFT',
      `Federation projects table has an unsupported shape (${shape.detail}); it was left unchanged`);
  }
  if (shape.kind === 'current') {
    if (shape.activePathIndex) return 'current';
    db.exec(PROJECTS_ACTIVE_PATH_INDEX_SQL);
    return 'created_index';
  }
  return migrateLegacyProjectsTable(db, seam);
}

function migrationAbort(detail: string): SAMSError {
  return new SAMSError('FEDERATION_MIGRATION_ABORTED', `Federation projects migration aborted: ${detail}; the ledger is unchanged`);
}

/** Every protected table except `projects`, serialized row by row (rowid order). */
function protectedTableImages(db: Database): Map<string, string> {
  const tables = db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('projects', ?) ORDER BY name",
  ).all(REBUILD_TABLE);
  const images = new Map<string, string>();
  for (const { name } of tables) {
    images.set(name, JSON.stringify(db.query(`SELECT rowid AS _rowid, * FROM "${name.replace(/"/g, '""')}" ORDER BY rowid`).all()));
  }
  return images;
}

function foreignKeyViolations(db: Database): string {
  const rows = db.query<Record<string, unknown>, []>('PRAGMA foreign_key_check').all();
  return JSON.stringify(rows.map(row => JSON.stringify(row)).sort());
}

/** Abort unless the legacy rebuild's preconditions hold (run inside the write transaction). */
function assertRebuildPreconditions(db: Database): void {
  const triggers = db.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'projects'",
  ).get()?.count ?? 0;
  if (triggers) throw migrationAbort(`${triggers} trigger(s) on projects`);
  const views = db.query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'view'").all()
    .filter(view => /\bprojects\b/i.test(view.sql ?? ''));
  if (views.length) throw migrationAbort(`view(s) referencing projects: ${views.map(view => view.name).join(', ')}`);
  if (db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE name = ?").get(REBUILD_TABLE)) {
    throw migrationAbort(`leftover ${REBUILD_TABLE}`);
  }
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'projects'",
  ).all();
  const referencers = tables.filter(({ name }) => db.query<{ table: string }, [string]>(
    'SELECT "table" AS "table" FROM pragma_foreign_key_list(?)',
  ).all(name).some(fk => fk.table.toLowerCase() === 'projects')).map(({ name }) => name).sort();
  const unknown = referencers.filter(name => !(KNOWN_PROJECT_REFERENCERS as readonly string[]).includes(name));
  if (unknown.length) throw migrationAbort(`unknown table(s) referencing projects: ${unknown.join(', ')}`);
  const indexes = indexShapes(db, 'projects');
  for (const index of indexes) {
    const expected = index.origin === 'pk'
      || (index.origin === 'u' && index.columns.join(',') === 'path')
      || (index.name === 'idx_projects_active' && index.columns.join(',') === 'active,last_accessed');
    if (!expected) throw migrationAbort(`unexpected index ${index.name} on projects`);
  }
  const invalidActive = db.query<{ count: number }, []>(
    'SELECT COUNT(*) AS count FROM projects WHERE active NOT IN (0, 1)',
  ).get()?.count ?? 0;
  if (invalidActive) throw migrationAbort(`${invalidActive} row(s) with an invalid active flag`);
  const duplicateActive = db.query<{ count: number }, []>(
    'SELECT COUNT(*) AS count FROM (SELECT path FROM projects WHERE active = 1 GROUP BY path HAVING COUNT(*) > 1)',
  ).get()?.count ?? 0;
  if (duplicateActive) throw migrationAbort(`${duplicateActive} duplicate active path claim(s)`);
}

/**
 * The one-table rebuild (CP §3.D3). FK enforcement is disabled on THIS connection only, outside
 * the transaction, and restored in `finally`; the transaction rechecks the shape (another opener
 * may have migrated while this one waited), copies every row with its rowid, drops and renames,
 * recreates both indexes, then proves every original cell, every other table and the foreign-key
 * violation set unchanged before COMMIT. Any mismatch or seam failure rolls back.
 */
function migrateLegacyProjectsTable(db: Database, seam?: ProjectsMigrationSeam): 'current' | 'created_index' | 'migrated' {
  if (db.inTransaction) throw migrationAbort('the connection is already inside a transaction');
  const priorForeignKeys = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys ?? 0;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const recheck = classifyProjectsShape(db);
      if (recheck.kind === 'current') {
        // Another opener completed the rebuild while this one waited for the lock.
        if (!recheck.activePathIndex) db.exec(PROJECTS_ACTIVE_PATH_INDEX_SQL);
        db.exec('COMMIT');
        return recheck.activePathIndex ? 'current' : 'created_index';
      }
      if (recheck.kind !== 'legacy') throw migrationAbort(`shape changed under the lock (${recheck.detail})`);
      assertRebuildPreconditions(db);

      const migrationTime = db.query<{ now: string }, []>("SELECT datetime('now') AS now").get()!.now;
      const before = db.query<Record<string, unknown>, []>('SELECT rowid AS _rowid, * FROM projects ORDER BY rowid').all();
      const protectedBefore = protectedTableImages(db);
      const violationsBefore = foreignKeyViolations(db);

      const columns = LEGACY_PROJECT_COLUMNS.join(', ');
      db.exec(projectsTableSql(REBUILD_TABLE, false));
      const copied = db.prepare(
        `INSERT INTO ${REBUILD_TABLE} (rowid, ${columns}, missing_since)
         SELECT rowid, ${columns}, CASE WHEN active = 0 THEN ? ELSE NULL END FROM projects ORDER BY rowid`,
      ).run(migrationTime).changes;
      if (copied !== before.length) throw migrationAbort(`copied ${copied} of ${before.length} rows`);
      seam?.afterCopy?.(db);
      db.exec('DROP TABLE projects');
      seam?.afterDrop?.(db);
      db.exec(`ALTER TABLE ${REBUILD_TABLE} RENAME TO projects`);
      db.exec(PROJECTS_ACTIVE_INDEX_SQL);
      db.exec(PROJECTS_ACTIVE_PATH_INDEX_SQL);

      const after = db.query<Record<string, unknown>, []>('SELECT rowid AS _rowid, * FROM projects ORDER BY rowid').all();
      if (after.length !== before.length) throw migrationAbort(`row count ${before.length} became ${after.length}`);
      for (let i = 0; i < before.length; i++) {
        const original = before[i];
        const rebuilt = after[i];
        if (!Object.is(original._rowid, rebuilt._rowid)) throw migrationAbort(`rowid order changed at ${String(original.id)}`);
        for (const column of LEGACY_PROJECT_COLUMNS) {
          if (!Object.is(original[column], rebuilt[column])) throw migrationAbort(`cell ${column} of ${String(original.id)} changed`);
        }
        const expectedClock = original.active === 0 ? migrationTime : null;
        if (!Object.is(rebuilt.missing_since, expectedClock)) throw migrationAbort(`absence clock of ${String(original.id)} is wrong`);
      }
      const protectedAfter = protectedTableImages(db);
      for (const [name, image] of protectedBefore) {
        if (protectedAfter.get(name) !== image) throw migrationAbort(`protected table ${name} changed`);
      }
      if (protectedAfter.size !== protectedBefore.size) throw migrationAbort('protected table set changed');
      if (foreignKeyViolations(db) !== violationsBefore) throw migrationAbort('foreign-key violations changed');
      const final = classifyProjectsShape(db);
      if (final.kind !== 'current' || !final.activePathIndex) throw migrationAbort('rebuilt table does not have the current shape');
      if (storedTableDefinition(db, 'projects') !== referenceTableDefinition(projectsTableSql('projects', false), 'projects')) {
        throw migrationAbort('rebuilt table definition differs from the current DDL');
      }
      try {
        db.exec(
          `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
           ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
        );
      } catch { /* non-fatal - user_preferences may not exist in test DBs */ }
      seam?.beforeCommit?.(db);
      db.exec('COMMIT');
      return 'migrated';
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* the transaction may already be gone */ }
      throw error;
    }
  } finally {
    db.exec(`PRAGMA foreign_keys = ${priorForeignKeys ? 'ON' : 'OFF'}`);
  }
}

// ─── Identity evidence at a registered path (CP-stm-094 D5/D6) ─────

/** Existence/size/mtime observation of a database file: an observation guard, not identity. */
export interface FileFingerprint { size: number; mtimeMs: number }

/**
 * What one stat of a database path establishes (CP-stm-094 audit S-D1). Only a missing path
 * (`ENOENT`, or `ENOTDIR` for a non-directory component) is `absent`; a path that exists but is
 * not a regular file, or cannot be observed (access denied, I/O error), is `unknown` - never
 * absence evidence for a claim replacement, deactivation or pruning.
 */
export type FileObservation =
  | { state: 'absent' }
  | { state: 'file'; fingerprint: FileFingerprint }
  | { state: 'unknown'; detail: string };

export function observeDatabaseFile(path: string): FileObservation {
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'unknown', detail: `the database path could not be observed (${code ?? 'unknown error'})` };
  }
  if (!stats.isFile()) return { state: 'unknown', detail: 'the database path exists but is not a regular file' };
  return { state: 'file', fingerprint: { size: stats.size, mtimeMs: stats.mtimeMs } };
}

/** The fingerprint of a regular file at `path`; null when absent or not observable as a file. */
export function fileFingerprint(path: string): FileFingerprint | null {
  const observation = observeDatabaseFile(path);
  return observation.state === 'file' ? observation.fingerprint : null;
}

function sameFingerprint(a: FileFingerprint | null, b: FileFingerprint | null): boolean {
  if (!a || !b) return a === b;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Under the ledger lock (stat only): the path still shows exactly what was observed outside it. */
function observationUnchanged(path: string, expected: FileFingerprint | null): boolean {
  const now = observeDatabaseFile(path);
  if (now.state === 'unknown') return false;
  return sameFingerprint(now.state === 'file' ? now.fingerprint : null, expected);
}

/**
 * What the database at a registered path says it is. `absent`: no file; `identity`: readable,
 * with `id` = its project UUID, or the fixed registry ID when it carries only that marker, or
 * null for legacy metadata without a UUID (`uuid`/`legacyId` keep the raw project_uuid and
 * project_id); `unreadable`: its identity could not be read (busy, corrupt, not a SAMS
 * database, not a regular file, or a path that could not be observed - `fingerprint` null).
 */
export type FederationIdentityEvidence =
  | { state: 'absent'; fingerprint: null }
  | { state: 'identity'; id: string | null; uuid: string | null; legacyId: string | null; fingerprint: FileFingerprint }
  | { state: 'unreadable'; detail: string; fingerprint: FileFingerprint | null };

export type FederationIdentityReader = (dbPath: string) => FederationIdentityEvidence;

/**
 * Read a project database's identity existing-only and read-only: no create, migrations,
 * extensions or initialization, a short busy wait. Never called while the ledger lock is held.
 */
export function readProjectIdentity(dbPath: string): FederationIdentityEvidence {
  const observation = observeDatabaseFile(dbPath);
  if (observation.state === 'absent') return { state: 'absent', fingerprint: null };
  if (observation.state === 'unknown') return { state: 'unreadable', detail: observation.detail, fingerprint: null };
  const fingerprint = observation.fingerprint;
  let db: Database | null = null;
  try {
    db = watchStatements(new Database(dbPath, { readonly: true }), 'federation-identity');
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA busy_timeout = 250');
    const rows = db.query<{ key: string; value: string }, []>(
      "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id')",
    ).all();
    const uuid = rows.find(row => row.key === 'project_uuid')?.value?.trim() || null;
    const legacyId = rows.find(row => row.key === 'project_id')?.value ?? null;
    return {
      state: 'identity',
      id: uuid ?? (legacyId === DEV_REGISTRY_PROJECT_ID ? legacyId : null),
      uuid,
      legacyId,
      fingerprint,
    };
  } catch (error) {
    return { state: 'unreadable', detail: (error instanceof Error ? error.message : String(error)).slice(0, 200), fingerprint };
  } finally {
    try { db?.close(); } catch { /* read-only handle */ }
  }
}

/** Agent reads never reach the initializer or fall back to the writable handle. */
export function openFederationReadonly(workspaceRoot: string): Database {
  return openPlainReadonly(join(workspaceRoot, '.sams', 'federation.db'));
}

function openPlainReadonly(path: string): Database {
  const db = watchStatements(new Database(path, { readonly: true }), 'federation-read');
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
  admitDatabaseFrom(fed, dbPath);
  if (!existsSync(dbPath)) throw new ValidationError(`Project database not found: ${row.name}`, 'project');
  return { id: row.id, name: row.name, path: row.path, dbPath };
}

/** No schema, migration, journal-mode change or target-db cache on this path. */
export function openRegisteredReadDb(project: RegisteredReadProject, source?: Database | null): Database {
  admitDatabaseFrom(source, project.dbPath);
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
  /** CP-stm-094 D5 test seam: how identity evidence at a contested path is read. */
  options?: { readIdentity?: FederationIdentityReader },
): void {
  const readIdentity = options?.readIdentity ?? readProjectIdentity;
  // CP-stm-094 D5: a different ACTIVE claim at this path is resolved from the identity verified
  // at its actual file, read OUTSIDE the ledger lock; the transaction rechecks the observation and
  // the claim, and a mismatch is reprobed once, then deferred.
  for (let attempt = 0; attempt < 2; attempt++) {
    const claim = fed.query<{ id: string; db_relative: string }, [string, string]>(
      'SELECT id, db_relative FROM projects WHERE active = 1 AND path = ? AND id <> ?',
    ).get(projectPath, projectId);
    let resolution: ContradictedClaim | null = null;
    if (claim) {
      if (fed.inTransaction) {
        throw new FederationIdentityError('deferred', {
          path: projectPath, claimedId: claim.id, requestingId: projectId, observedId: null,
          reason: 'A contested path claim needs identity evidence, which is never read inside a ledger transaction',
        });
      }
      // The requesting registration's own database: its row's location, or the default for a new row.
      const requesterDbRelative = fed.query<{ db_relative: string }, [string]>(
        'SELECT db_relative FROM projects WHERE id = ?',
      ).get(projectId)?.db_relative ?? DEFAULT_PROJECT_DB_RELATIVE;
      resolution = resolveContestedClaim(claim, projectId, projectPath, requesterDbRelative, readIdentity);
    }
    if (applyRegistration(fed, projectId, projectPath, projectName, resolution) === 'applied') return;
  }
  throw new FederationIdentityError('deferred', {
    path: projectPath, claimedId: '(changing)', requestingId: projectId, observedId: null,
    reason: 'The path claim or its identity evidence changed during registration twice; registration deferred',
  });
}

/** The `projects.db_relative` default: where a new registration's database is. */
const DEFAULT_PROJECT_DB_RELATIVE = '.state/sams.db';

interface ContradictedClaim {
  claimId: string;
  dbRelative: string;
  dbPath: string;
  fingerprint: FileFingerprint | null;
  /** The requesting registration's database, verified to carry the requesting ID. */
  verifiedPath: string;
  verifiedFingerprint: FileFingerprint;
}

/**
 * Decide a different active claim at the requesting project's path (CP §3.D5). Returns the claim
 * to deactivate when the file at ITS path disproves it AND the requesting registration's own
 * database verifiably carries the requesting ID; otherwise throws the typed refusal. Disproving
 * the old claim does not prove the requester: a third identity, or no database, at the path
 * never authorizes the requested ID (CP-stm-094 audit M-D1). A reserved claim is never overridden
 * by an ordinary registration; a legacy identity without a UUID is ambiguity, not evidence;
 * unreadable evidence defers and never authorizes a takeover.
 */
function resolveContestedClaim(
  claim: { id: string; db_relative: string },
  projectId: string,
  projectPath: string,
  requesterDbRelative: string,
  readIdentity: FederationIdentityReader,
): ContradictedClaim {
  const detail = (observedId: string | null, reason: string) => ({
    path: projectPath, claimedId: claim.id, requestingId: projectId, observedId, reason,
  });
  if (claim.id === DEV_REGISTRY_PROJECT_ID && projectId !== DEV_REGISTRY_PROJECT_ID) {
    throw new FederationIdentityError('conflict', detail(null, 'The path is held by the reserved registry claim, which an ordinary registration cannot override'));
  }
  const dbPath = join(projectPath, claim.db_relative);
  const evidence = readIdentity(dbPath);
  if (evidence.state === 'unreadable') {
    throw new FederationIdentityError('deferred', detail(null, `Identity at the claimed path is unreadable (${evidence.detail})`));
  }
  if (evidence.state === 'identity') {
    if (evidence.id === claim.id) {
      throw new FederationIdentityError('conflict', detail(evidence.id, 'The database at the claimed path still carries the registered project'));
    }
    if (evidence.id === null) {
      throw new FederationIdentityError('conflict', detail(evidence.legacyId,
        evidence.legacyId === claim.id
          ? 'The database at the claimed path carries a legacy marker equal to the registered ID (ambiguous)'
          : 'The database at the claimed path has legacy metadata without a project UUID (unresolvable)'));
    }
  }
  // Absent, or a different verified identity: the claim's file no longer carries it. The
  // replacement is bound to the identity verified for the REQUESTED registration.
  const verifiedPath = join(projectPath, requesterDbRelative);
  const requested = federationPathKey(verifiedPath) === federationPathKey(dbPath) ? evidence : readIdentity(verifiedPath);
  if (requested.state === 'unreadable') {
    throw new FederationIdentityError('deferred', detail(null, `Identity of the requesting project's database is unreadable (${requested.detail})`));
  }
  if (requested.state === 'absent') {
    throw new FederationIdentityError('conflict', detail(null,
      'The registered claim is disproved, but no database at the path carries the requesting project'));
  }
  if (requested.id !== projectId) {
    throw new FederationIdentityError('conflict', detail(requested.id ?? requested.legacyId, requested.id === null
      ? 'The database at the path has legacy metadata without a project UUID; it does not verify the requesting project'
      : 'The database at the path carries another project, not the requesting one; a disproved claim does not authorize the requested ID'));
  }
  return {
    claimId: claim.id, dbRelative: claim.db_relative, dbPath, fingerprint: evidence.fingerprint,
    verifiedPath, verifiedFingerprint: requested.fingerprint,
  };
}

/**
 * The registration transaction (CP-stm-094 A: one short transaction; D: claim flip). Returns
 * `retry` when the contradicted claim's observation or predicates changed, or a new active claim
 * appeared at the path, so the caller reprobes outside the lock.
 */
function applyRegistration(
  fed: Database,
  projectId: string,
  projectPath: string,
  projectName: string | undefined,
  resolution: ContradictedClaim | null,
): 'applied' | 'retry' {
  const ownTransaction = !fed.inTransaction;
  if (ownTransaction) fed.exec('BEGIN IMMEDIATE');
  const rollback = () => {
    if (ownTransaction) { try { fed.exec('ROLLBACK'); } catch { /* no transaction left to roll back */ } }
  };
  try {
    if (resolution) {
      // Stat only, never a foreign SQLite open, while the ledger lock is held: both the disproving
      // and the verifying observation must be unchanged.
      if (!observationUnchanged(resolution.dbPath, resolution.fingerprint)
        || !observationUnchanged(resolution.verifiedPath, resolution.verifiedFingerprint)) { rollback(); return 'retry'; }
      const deactivated = fed.prepare(
        `UPDATE projects SET active = 0, missing_since = datetime('now')
         WHERE id = ? AND active = 1 AND path = ? AND db_relative = ?`,
      ).run(resolution.claimId, projectPath, resolution.dbRelative).changes;
      if (deactivated !== 1) { rollback(); return 'retry'; }
    }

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

    // CP-stm-094 D1: successful registration/reactivation clears the absence clock.
    fed.query(
      `INSERT INTO projects (id, name, path, created_at, last_accessed)
       VALUES (?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         path = excluded.path,
         active = 1,
         missing_since = NULL,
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
    return 'applied';
  } catch (error) {
    rollback();
    // A new active claim appeared at the path after observation: reprobe it outside the lock.
    if (ownTransaction && /UNIQUE constraint failed: projects\.path/i.test(error instanceof Error ? error.message : '')) return 'retry';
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
            entry_count, last_accessed, active, missing_since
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
  /** CP-stm-128 §3.2: the project's registered folder, where a write's file links to it are checked. */
  path: string;
}

/** Open cross-project write target connections, one per target file, each shared by the calls holding it (acquireTargetDb). */
const targetDbCache = new Map<string, { db: Database; holders: number }>();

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
  admitDatabaseFrom(fed, dbPath);
  if (!existsSync(dbPath)) return null;

  return {
    dbPath,
    projectName: row.name,
    projectId: row.id,
    path: row.path,
  };
}

// ─── Orphaned Project Cleanup (CP-028.06) ──────────────────

/**
 * CP-stm-094 D4: the absence clock needs (re)starting — the row is active, its clock is null or
 * unparseable, or the clock predates the last access (an old window reactivated it, or an old
 * window deactivated it without a clock). Instants are compared with julianday, never lexically.
 */
const ABSENCE_CLOCK_STALE = `(active = 1 OR missing_since IS NULL OR julianday(missing_since) IS NULL
  OR (julianday(last_accessed) IS NOT NULL AND julianday(missing_since) < julianday(last_accessed)))`;

/**
 * Deactivate projects whose sams.db no longer exists on disk, starting or refreshing the absence
 * clock (CP-028.06; CP-stm-094 D1/D4). Called after registerProject() on each plugin init. Only
 * cheap stats: no project database is opened. Only established absence counts; a path that
 * cannot be observed, or is not a regular file, is left as it is (audit S-D1). One sourced UTC
 * time per pass; an inactive row whose episode clock is still valid keeps it. Mere file presence
 * reactivates nothing. Returns the number of rows that went from active to inactive.
 */
export function deactivateStaleProjects(fed: Database, options?: { now?: string }): number {
  const absent = (p: { path: string; db_relative: string }) =>
    observeDatabaseFile(join(p.path, p.db_relative)).state === 'absent';
  const candidates = fed.query<{ id: string; path: string; db_relative: string; active: number }, []>(
    `SELECT id, path, db_relative, active FROM projects WHERE ${ABSENCE_CLOCK_STALE}`,
  ).all().filter(absent);
  if (!candidates.length) return 0;
  const ownTransaction = !fed.inTransaction;
  if (ownTransaction) fed.exec('BEGIN IMMEDIATE');
  try {
    const now = options?.now ?? fed.query<{ now: string }, []>("SELECT datetime('now') AS now").get()!.now;
    let changed = 0;
    let deactivated = 0;
    const update = fed.prepare(
      `UPDATE projects SET active = 0, missing_since = ?
       WHERE id = ? AND path = ? AND db_relative = ? AND ${ABSENCE_CLOCK_STALE}`,
    );
    for (const p of candidates) {
      // Recheck (stat only) under the lock: a project that came back is not marked missing.
      if (!absent(p)) continue;
      const changes = update.run(now, p.id, p.path, p.db_relative).changes;
      changed += changes;
      if (changes && p.active === 1) deactivated++;
    }
    // CP-027: Increment federation backup change counter if any row changed
    if (changed > 0) {
      try {
        fed.exec(
          `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
           ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
        );
      } catch { /* non-fatal */ }
    }
    if (ownTransaction) fed.exec('COMMIT');
    return deactivated;
  } catch (error) {
    if (ownTransaction) { try { fed.exec('ROLLBACK'); } catch { /* none */ } }
    throw error;
  }
}

/**
 * Any link that keeps a project row (CP §3.D7): group membership, notification sender/recipient,
 * path history, or a registry association/origin naming the project by UUID or by the documented
 * legacy name/path forms (case-insensitive, either separator) — conservatively.
 */
const PROJECT_LINKED = (p: string) => `(
  EXISTS (SELECT 1 FROM project_group_members m WHERE m.project_id = ${p}.id)
  OR EXISTS (SELECT 1 FROM cross_project_notifications n WHERE n.from_project_id = ${p}.id OR n.to_project_id = ${p}.id)
  OR EXISTS (SELECT 1 FROM path_history h WHERE h.project_id = ${p}.id)
  OR EXISTS (SELECT 1 FROM registry_project_associations a
             WHERE lower(a.project_id) IN (lower(${p}.id), lower(${p}.name), lower(${p}.path), lower(replace(${p}.path, char(92), '/'))))
  OR EXISTS (SELECT 1 FROM registry_entries r WHERE r.created_in_project IS NOT NULL
             AND lower(r.created_in_project) IN (lower(${p}.id), lower(${p}.name), lower(${p}.path), lower(replace(${p}.path, char(92), '/'))))
)`;

/** Grace elapsed on a valid clock that is not older than the last access (CP §3.D6). */
const PRUNE_CLOCK_ELIGIBLE = (p: string) => `(${p}.active = 0
  AND julianday(${p}.missing_since) IS NOT NULL
  AND julianday(?) - julianday(${p}.missing_since) > 30
  AND (${p}.last_accessed IS NULL
       OR (julianday(${p}.last_accessed) IS NOT NULL AND julianday(${p}.missing_since) >= julianday(${p}.last_accessed))))`;

/** What a prune pass did and why it kept the rest. Counts are of this pass, not a census. */
export interface FederationPruneReport {
  pruned: string[];
  /** Grace-eligible rows kept because something links to them. */
  retainedLinked: number;
  /** The database at the row's path still carries this project (it came back). */
  retainedPresent: number;
  /** Identity evidence unreadable or a legacy identity without a UUID: never a deletion ground. */
  retainedUnverified: number;
  /** Inactive rows whose clock or last access cannot be parsed: retained and reported. */
  retainedInvalidClock: number;
  /** Observation changed under the lock twice. */
  deferred: number;
  /** A table/trigger outside the supported schema references projects: nothing was pruned. */
  blocked: string | null;
}

function unknownProjectDependency(fed: Database): string | null {
  const triggers = fed.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'projects'",
  ).all();
  if (triggers.length) return `trigger(s) on projects: ${triggers.map(t => t.name).join(', ')}`;
  const tables = fed.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'projects'",
  ).all();
  const unknown = tables.filter(({ name }) => !(KNOWN_PROJECT_REFERENCERS as readonly string[]).includes(name)
    && fed.query<{ table: string }, [string]>('SELECT "table" AS "table" FROM pragma_foreign_key_list(?)').all(name)
      .some(fk => fk.table.toLowerCase() === 'projects'));
  return unknown.length ? `unknown table(s) referencing projects: ${unknown.map(t => t.name).join(', ')}` : null;
}

/**
 * Delete unlinked registration metadata whose absence grace has elapsed (CP-028.06; CP-stm-094
 * D6/D7). Linked rows are retained, never cascaded or orphan-swept. Absence or a different
 * verified UUID at the row's path is gathered OUTSIDE the write lock; the deletion transaction
 * rechecks the file observation (stat only) and every row/clock/link predicate. A changed
 * observation is reprobed once, then deferred. Called during Tier 1 maintenance.
 */
export function pruneInactiveProjectsDetailed(
  fed: Database,
  options?: { now?: string; readIdentity?: FederationIdentityReader },
): FederationPruneReport {
  const report: FederationPruneReport = {
    pruned: [], retainedLinked: 0, retainedPresent: 0, retainedUnverified: 0, retainedInvalidClock: 0, deferred: 0, blocked: null,
  };
  const blocked = unknownProjectDependency(fed);
  if (blocked) { report.blocked = blocked; return report; }
  const readIdentity = options?.readIdentity ?? readProjectIdentity;
  const now = options?.now ?? fed.query<{ now: string }, []>("SELECT datetime('now') AS now").get()!.now;

  report.retainedInvalidClock = fed.query<{ count: number }, []>(
    `SELECT COUNT(*) AS count FROM projects WHERE active = 0 AND (julianday(missing_since) IS NULL
       OR (last_accessed IS NOT NULL AND julianday(last_accessed) IS NULL))`,
  ).get()?.count ?? 0;
  const candidates = fed.query<{ id: string; path: string; db_relative: string; linked: number }, [string]>(
    `SELECT id, path, db_relative, ${PROJECT_LINKED('projects')} AS linked FROM projects WHERE ${PRUNE_CLOCK_ELIGIBLE('projects')}`,
  ).all(now);

  type Eligible = { id: string; dbPath: string; fingerprint: FileFingerprint | null };
  const probe = (candidate: { id: string; path: string; db_relative: string }): Eligible | 'present' | 'unverified' => {
    const dbPath = join(candidate.path, candidate.db_relative);
    const evidence = readIdentity(dbPath);
    if (evidence.state === 'absent') return { id: candidate.id, dbPath, fingerprint: null };
    if (evidence.state === 'unreadable' || evidence.id === null) return 'unverified';
    if (evidence.id === candidate.id) return 'present';
    return { id: candidate.id, dbPath, fingerprint: evidence.fingerprint };
  };

  let eligible: Eligible[] = [];
  for (const candidate of candidates) {
    if (candidate.linked) { report.retainedLinked++; continue; }
    const outcome = probe(candidate);
    if (outcome === 'present') report.retainedPresent++;
    else if (outcome === 'unverified') report.retainedUnverified++;
    else eligible.push(outcome);
  }

  const deleteOne = fed.prepare(
    `DELETE FROM projects WHERE id = ? AND ${PRUNE_CLOCK_ELIGIBLE('projects')} AND NOT ${PROJECT_LINKED('projects')}`,
  );
  for (let attempt = 0; attempt < 2 && eligible.length; attempt++) {
    const changedObservation: Eligible[] = [];
    fed.exec('BEGIN IMMEDIATE');
    try {
      let deleted = 0;
      for (const candidate of eligible) {
        if (!observationUnchanged(candidate.dbPath, candidate.fingerprint)) { changedObservation.push(candidate); continue; }
        // Re-registration, newer access or a new link since observation wins: zero changes.
        const changes = deleteOne.run(candidate.id, now).changes;
        if (changes) { report.pruned.push(candidate.id); deleted += changes; }
      }
      if (deleted > 0) {
        try {
          fed.exec(
            `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
             ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
          );
        } catch { /* non-fatal */ }
      }
      fed.exec('COMMIT');
    } catch (error) {
      try { fed.exec('ROLLBACK'); } catch { /* none */ }
      report.pruned = [];
      throw error;
    }
    if (attempt === 1) { report.deferred += changedObservation.length; break; }
    // One outside-lock reprobe of the changed observations.
    eligible = [];
    for (const candidate of changedObservation) {
      const row = fed.query<{ id: string; path: string; db_relative: string }, [string]>(
        'SELECT id, path, db_relative FROM projects WHERE id = ?',
      ).get(candidate.id);
      if (!row) continue;
      const outcome = probe(row);
      if (outcome === 'present') report.retainedPresent++;
      else if (outcome === 'unverified') report.retainedUnverified++;
      else eligible.push(outcome);
    }
  }
  return report;
}

/** Count-only form for maintenance (CP-028.06 contract). */
export function pruneInactiveProjects(fed: Database, options?: { now?: string; readIdentity?: FederationIdentityReader }): number {
  return pruneInactiveProjectsDetailed(fed, options).pruned.length;
}

/**
 * CP-stm-094 D9 bounded reporting: retained inactive registrations and legacy orphan registry
 * associations. Report-only: an absent project row never authorizes disposal of an authored link.
 * SQL only (no project database is opened).
 */
export function federationLedgerSummary(fed: Database): {
  inactive_projects: number; inactive_linked: number; inactive_invalid_clock: number; orphan_registry_associations: number;
} {
  const count = (sql: string) => fed.query<{ count: number }, []>(sql).get()?.count ?? 0;
  return {
    inactive_projects: count('SELECT COUNT(*) AS count FROM projects WHERE active = 0'),
    inactive_linked: count(`SELECT COUNT(*) AS count FROM projects WHERE active = 0 AND ${PROJECT_LINKED('projects')}`),
    inactive_invalid_clock: count(`SELECT COUNT(*) AS count FROM projects WHERE active = 0 AND (julianday(missing_since) IS NULL
      OR (last_accessed IS NOT NULL AND julianday(last_accessed) IS NULL))`),
    orphan_registry_associations: count(`SELECT COUNT(*) AS count FROM registry_project_associations a WHERE NOT EXISTS (
      SELECT 1 FROM projects p WHERE lower(a.project_id) IN (lower(p.id), lower(p.name), lower(p.path), lower(replace(p.path, char(92), '/'))))`),
  };
}

// ─── targetDbCache Shutdown Cleanup (CP-028.10) ─────────────

/**
 * Close every open target project connection, held or not (plugin shutdown, v2 instance disposal).
 * A call still holding one finds it closed, as before; its later release closes nothing again.
 */
export function closeCachedTargetDbs(): void {
  for (const [, entry] of targetDbCache) {
    try { entry.db.close(); } catch { /* ignore */ }
  }
  targetDbCache.clear();
}

/** One call's hold on a cross-project write target's connection; release() once the call no longer uses it. */
export interface TargetDbLease {
  readonly db: Database;
  release(): void;
}

/**
 * The connection for a cross-project write's target (§8.5, CP-017), held for one call. Calls that hold the same target at
 * the same time share one connection, as they always have; the last holder's release closes it. A closed target
 * connection keeps nothing of the file open (FinalizingDatabase), so a project another window has written to can be
 * restored, moved or renamed once that window's writes to it have returned, not only when the window exits.
 * Opening and closing per call costs a cross-project write about 25-30 ms more event-loop time than a cached connection
 * (open, pragmas, sqlite-vec and migration check; a cold page cache; close), measured on copies of the large homes
 * (evidence/s5-write-path); cross-project writes are a few a day, and concurrent ones share one open.
 */
export function acquireTargetDb(dbPath: string, source?: Database | null): TargetDbLease {
  let entry = targetDbCache.get(dbPath);
  if (!entry) {
    entry = { db: openTargetDb(dbPath, source), holders: 0 };
    targetDbCache.set(dbPath, entry);
  } else {
    // A held connection is not authority for another Location's call.
    admitDatabaseFrom(source, dbPath);
    admitRemoteDatabase(dbPath);
  }
  entry.holders++;
  const held = entry;
  let released = false;
  return {
    db: held.db,
    release() {
      if (released) return;
      released = true;
      held.holders--;
      // closeCachedTargetDbs may have closed and dropped this connection already; never close one opened after it.
      if (held.holders > 0 || targetDbCache.get(dbPath) !== held) return;
      targetDbCache.delete(dbPath);
      try { held.db.close(); } catch { /* ignore */ }
    },
  };
}

/**
 * Open a target project's database for cross-project writes (§8.5, CP-017): the project connection pragmas, sqlite-vec,
 * and the target brought to this build's schema. Not cached: the caller owns the connection. Writes reach it through
 * acquireTargetDb.
 */
export function openTargetDb(dbPath: string, source?: Database | null): Database {
  admitDatabaseFrom(source, dbPath);
  admitRemoteDatabase(dbPath);
  // Release item D (round 5): an existing file only, and only one already at this build's schema. A registered target
  // whose database has gone is refused, never created; nothing here migrates or creates a schema.
  let db: FinalizingDatabase;
  try {
    // bun:sqlite needs both options for an existing-only read-write open ({ create: false } alone is SQLITE_MISUSE).
    db = new FinalizingDatabase(dbPath, { create: false, readwrite: true });
  } catch (error) {
    throw new SAMSError('TARGET_DATABASE_MISSING', `Nothing was written. The target project's SAMS database (${dbPath}) `
      + `could not be opened (${error instanceof Error ? error.message : String(error)}). SAMS does not create a `
      + "project's database from another project: open that project in OpenCode once, then retry this write.");
  }
  // Any failure after the open closes the connection before it propagates: no caller holds it yet, so nothing else
  // would, and an unclosed connection keeps the target's file open (a file that is not a database fails at the first
  // read, not at the open).
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
    // CP-053 C-07: never write against a not-yet-migrated remote schema. Release item D: nor migrate one here. The
    // target is classified on this connection before any write-affecting pragma (core/migration-gate.ts): a database
    // from a newer or other SAMS, or with tables but no stamps, is refused as it is. One below this build's schema is
    // refused, not upgraded: an upgrade is preceded by a backup that runs in a Worker and can take minutes, which this
    // synchronous open on OpenCode's thread cannot wait for. The target backs itself up and upgrades the next time
    // SAMS starts in its project (lifecycle/premigration-upgrade.ts).
    const plan = migrationPlan(db);
    if (plan.kind === 'upgrade') {
      throw new SAMSError(
        'TARGET_UPGRADE_PENDING',
        `Nothing was written. The target project's SAMS database (${dbPath}) is at schema ${plan.step.fromVersion}; `
        + `this SAMS uses schema ${plan.step.toVersion}. SAMS upgrades a database only after backing it up, which `
        + 'happens the next time SAMS starts in that project. Open that project in OpenCode once, then retry this write.',
      );
    }
    if (plan.kind === 'create') {
      throw new SAMSError('TARGET_DATABASE_MISSING', `Nothing was written. The target project's file ${dbPath} holds no `
        + 'SAMS database. SAMS does not create a project\'s database from another project: open that project in '
        + 'OpenCode once, then retry this write.');
    }
    // The runner's read-only post-version checks, which it ran here before (CP-053): a target stamped current whose
    // schema lacks what this build's code relies on is refused, not written.
    try {
      const version = getMigrationManifest().at(-1)!.version;
      assertPostV10SchemaInvariants(db, version);
      assertPostCp068RoleInvariant(db, version);
    } catch (error) {
      throw new SAMSError('TARGET_MIGRATION_FAILED', `Nothing was written. The target project's SAMS database (${dbPath}) `
        + `failed this build's schema checks: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Apply full project DB pragmas (trusted_schema, recursive_triggers, etc.)
    applyConnectionPragmas(db);
    // CP-stm-080 Part C (audit S-2): sqlite-vec is per-connection, and every target_project write —
    // including one naming the writer's own project — writes vectors through THIS connection.
    // Without vec0 each vector write failed (the false-'complete' population). loadExtensions never throws: on
    // failure the target stays usable and a vector write ends 'pending' for the target's backfill.
    loadExtensions(db);
    return db;
  } catch (error) {
    try { db.close(); } catch { /* keep the original error */ }
    throw error;
  }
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
  // Finalized here: federation.db's connection lives for the process, and an unfinalized statement keeps the file
  // open after its close until garbage collection.
  const insert = fed.prepare(`
    INSERT INTO cross_project_notifications
    (from_project_id, to_project_id, source_entry_id, notification_type, content, created_at)
    VALUES (?, ?, ?, 'info', ?, datetime('now'))
  `);
  try {
    insert.run(
      sourceProjectId,
      targetProjectId,
      sourceEntryId ?? entryId,
      `New cross-project entry: ${entryTitle} (${entryId}) from ${actorId}`,
    );
  } finally {
    insert.finalize();
  }

  // CP-027 audit F1: Increment federation backup change counter
  try {
    fed.exec(
      `INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`
    );
  } catch { /* non-fatal — user_preferences may not exist in test DBs */ }
}
