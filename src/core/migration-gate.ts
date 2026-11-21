/**
 * What a SAMS project database holds, judged against this build's migration manifest, and the gate every path that
 * opens one for writing passes before its first change (release item D; round 5 replaces round 3's receipts).
 *
 * One rule, two places:
 * - An existing database is upgraded only by the backup-and-upgrade sequence (lifecycle/premigration-upgrade.ts):
 *   one connection, holding SQLite's exclusive lock from before its first read until after the last migration,
 *   classifies the file, backs it up, checks the published backup, then migrates it. Nothing outside that sequence
 *   needs to know which backup belongs to which file: the backup and the migration are of the same open file.
 * - Every other writer (activation's `initializePlugin`, the `_dev-registry` provisioning, `bootstrapProject`, a
 *   cross-project write's target) classifies the file on the very connection it would write through, before any
 *   write-affecting pragma, and goes on only for a new database or one already at this build's schema
 *   (`assertNoUnbackedUpgrade`). An older database is refused unchanged: it was not upgraded by the sequence (it may
 *   have been put at the path after the sequence ran).
 *
 * The classifier refuses, before anything changes: tables with no stamps (UNSTAMPED_SAMS_DATABASE); a stamp this build
 * does not define, from a newer or other SAMS (NEWER_SAMS_DATABASE, admission's own words); and a stamp under another
 * name or a skipped slot (SAMS_SCHEMA_CONFLICT, with the migration runner's slot-specific diagnostic where it has one).
 */

import type { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { BoundDir } from './bound-fs.js';
import { SAMSError } from '../errors.js';
import { assertPostCp068RoleInvariant, assertPostV10SchemaInvariants, getMigrationManifest } from './migrations.js';
import { stampManifestProblem } from './stamp-check.js';
import {
  CP104_HISTORY_WRITE_ID_MIGRATION_NAME, CP104_HISTORY_WRITE_ID_MIGRATION_VERSION, SESSION_INDEX_DIRECTORIES_MIGRATION_NAME,
  migrationSlotConflictMessage, migrationSlotStamp, sessionScopeSlotConflictMessage, sessionScopeSlotStamp,
  vectorProvenanceSlotConflict,
} from './schema.js';
import { fileLayoutSlotConflict } from './file-layout-schema.js';
import { fileObservationSlotConflict } from './file-search-observation-schema.js';
import { vectorSwitchSlotConflict } from './vector-switch-schema.js';
import { servedModelSlotConflict } from './served-model-schema.js';
import { entryLinksSlotConflict } from './entry-links-schema.js';

export interface MigrationStep { fromVersion: number; toVersion: number }

/** What running the migrations on this database would do. */
export type MigrationPlan = { kind: 'current' } | { kind: 'create' } | { kind: 'upgrade'; step: MigrationStep };

/** The project_meta key the pre-migration backup records itself under, in the database it copied. */
export const PREMIGRATION_RECORD_KEY = 'last_premigration_backup';

/**
 * The codes the classifier and the gate refuse with; each leaves the database unchanged. `SOURCE_MOVED` (release item
 * D, round 10): the database opened is not the one the host admitted (lifecycle/backup.ts sourceProblem).
 */
export const MIGRATION_GATE_REFUSALS: ReadonlySet<string> = new Set([
  'UNSTAMPED_SAMS_DATABASE', 'NEWER_SAMS_DATABASE', 'SAMS_SCHEMA_CONFLICT', 'MIGRATION_NOT_BACKED_UP', 'SOURCE_MOVED',
]);

function read<T>(db: Database, sql: string): T[] {
  const statement = db.prepare(sql);
  try { return statement.all() as T[]; } finally { statement.finalize(); }
}

export function unstampedDatabaseError(dbPath: string): SAMSError {
  return new SAMSError('UNSTAMPED_SAMS_DATABASE', `SAMS will not open ${dbPath}: it holds SAMS tables but no record of `
    + 'the SAMS version that made them (its migration stamps are missing). Every database SAMS makes carries that '
    + 'record, so this one was made or changed by something else, and upgrading it could damage it. Nothing was '
    + 'changed. Restore one of this project\'s backups with scripts/restore-backup.ts, or move the file (with any '
    + '-wal and -shm beside it) somewhere safe to start this project afresh.');
}

/** Admission's refusal (host/v2/admission.ts), with what was found. */
export function newerDatabaseError(dbPath: string, detail: string): SAMSError {
  return new SAMSError('NEWER_SAMS_DATABASE', 'This SAMS database was migrated by a newer SAMS version; this SAMS will '
    + `not open or write it. (${dbPath}: ${detail}.) Nothing was changed.`);
}

/**
 * The runner's own slot diagnostic for a stamp under another name or a missing stamp below a later one, in the order
 * runMigrations checks them before its first transaction (core/migrations.ts); null when none of them names it.
 * Read-only.
 */
function slotDiagnostic(db: Database): string | null {
  const scope = sessionScopeSlotStamp(db);
  if (scope && scope.name !== SESSION_INDEX_DIRECTORIES_MIGRATION_NAME) return sessionScopeSlotConflictMessage(scope);
  const writeId = migrationSlotStamp(db, CP104_HISTORY_WRITE_ID_MIGRATION_VERSION);
  if (writeId && writeId.name !== CP104_HISTORY_WRITE_ID_MIGRATION_NAME) {
    return migrationSlotConflictMessage(CP104_HISTORY_WRITE_ID_MIGRATION_VERSION, CP104_HISTORY_WRITE_ID_MIGRATION_NAME, writeId);
  }
  return vectorProvenanceSlotConflict(db) ?? fileLayoutSlotConflict(db) ?? fileObservationSlotConflict(db)
    ?? vectorSwitchSlotConflict(db) ?? servedModelSlotConflict(db) ?? entryLinksSlotConflict(db);
}

/**
 * The plan for this database, judged against the whole manifest. Read-only; finalizes its statements. A stamp table
 * and nothing else, still empty, is a creation that stopped before its first migration. Throws, before any change:
 * UNSTAMPED_SAMS_DATABASE, NEWER_SAMS_DATABASE or SAMS_SCHEMA_CONFLICT.
 */
export function migrationPlan(db: Database): MigrationPlan {
  const label = db.filename || '(this database)';
  const tables = read<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .map(row => row.name);
  const stamps = tables.includes('schema_migrations')
    ? read<{ version: number; name: string }>(db, 'SELECT version, name FROM schema_migrations ORDER BY version') : [];
  if (stamps.length === 0) {
    if (tables.every(name => name === 'schema_migrations')) return { kind: 'create' };
    throw unstampedDatabaseError(label);
  }
  const manifest = getMigrationManifest();
  const defined = new Set(manifest.map(m => m.version));
  const unknown = stamps.find(stamp => !defined.has(stamp.version));
  if (unknown) throw newerDatabaseError(label, `schema version ${unknown.version} ('${unknown.name}') is not defined by this SAMS build`);
  const problem = stampManifestProblem(stamps);
  if (problem) throw new SAMSError('SAMS_SCHEMA_CONFLICT', slotDiagnostic(db) ?? `SAMS will not open ${label}: ${problem}. Nothing was changed.`);
  const highest = stamps.at(-1)!.version;
  const tip = manifest.at(-1)!.version;
  return highest < tip ? { kind: 'upgrade', step: { fromVersion: highest, toVersion: tip } } : { kind: 'current' };
}

function projectUuidOf(db: Database): string | null {
  const hasMeta = read<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'")[0]?.n;
  if (!hasMeta) return null;
  return read<{ value: string }>(db, "SELECT value FROM project_meta WHERE key = 'project_uuid'")[0]?.value ?? null;
}

/**
 * The plan for the database file at `path`, with its project UUID (which names its backup folder under a configured
 * backup_path), read on a short read-only connection: the host's look before it starts the backup-and-upgrade
 * sequence. Null when there is no file. Throws as `migrationPlan` does.
 */
export function readStoredPlan(path: string, folder?: BoundDir): { plan: MigrationPlan; projectUuid: string | null } | null {
  try { statSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  // Release item D, round 12: opened through the folder's binding (core/bound-fs.ts): the host's, when it gives one.
  const dir = folder ?? BoundDir.bind(dirname(resolve(path)), { pinned: true });
  const db = dir.openDatabase(basename(path), { kind: 'sqlite-read' });
  try { return { plan: migrationPlan(db), projectUuid: projectUuidOf(db) }; } finally { db.close(); }
}

/** {@link readStoredPlan}'s plan alone. */
export function storedMigrationPlan(path: string): MigrationPlan | null {
  return readStoredPlan(path)?.plan ?? null;
}

export function notUpgradedError(dbPath: string, step: MigrationStep): SAMSError {
  return new SAMSError('MIGRATION_NOT_BACKED_UP', `SAMS did not upgrade ${dbPath} from schema ${step.fromVersion} to `
    + `${step.toVersion}. SAMS upgrades a database only in the same step that backs it up, and this database was not `
    + 'upgraded by that step (it may have been put at this path while SAMS was starting). Nothing was changed. '
    + 'Restart OpenCode: SAMS backs it up, then upgrades it.');
}

/**
 * The gate for every writer except the backup-and-upgrade sequence. Call on the connection about to write `dbPath`,
 * before any write-affecting pragma or other change. Returns a `create` or `current` plan; throws the classifier's
 * refusals, or MIGRATION_NOT_BACKED_UP for a database below this build's schema. An in-memory database has no file
 * to protect and is let through to upgrade.
 */
export function assertNoUnbackedUpgrade(db: Database, dbPath: string): MigrationPlan {
  const plan = migrationPlan(db);
  if (plan.kind === 'current') {
    // Round 6 (review R5-S1): a file stamped at this build's schema must have its shape too, checked here, read-only,
    // before the caller's pragmas write (the runner repeats these checks after its run, as before).
    const shape = currentShapeProblem(db);
    if (shape) {
      throw new SAMSError('SAMS_SCHEMA_CONFLICT', `${dbPath || 'the database'} is stamped at this SAMS build's schema, `
        + `but ${shape}. Nothing was changed. Restore a backup SAMS made, or ask for help with this file.`);
    }
  }
  if (plan.kind !== 'upgrade') return plan;
  if (!dbPath || dbPath === ':memory:') return plan;
  throw notUpgradedError(dbPath, plan.step);
}

/**
 * Why a database stamped at this build's schema does not have that schema's enduring shape, or null: the runner's own
 * read-only post-version checks (CP-053 state_entries columns, CP-068 role constraint), as the cross-project opener
 * runs them before its pragmas. Rebuildable index tables are not required here (startup re-creates them).
 */
export function currentShapeProblem(db: Database): string | null {
  const tip = getMigrationManifest().at(-1)!.version;
  try {
    assertPostV10SchemaInvariants(db, tip);
    assertPostCp068RoleInvariant(db, tip);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
