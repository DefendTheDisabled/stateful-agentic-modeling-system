/**
 * The backup-and-upgrade sequence (release item D, round 5): the only code that upgrades an existing SAMS project
 * database. It runs in the backup Worker for the v2 host (premigration-backup.ts launches it) and in-process for the
 * operator CLI (scripts/apply-migrations.ts).
 *
 * One connection does everything, in this order, holding SQLite's exclusive lock from before its first read until it
 * closes after the last migration:
 * 1. open the existing file only (never created), with no write-affecting pragma;
 * 2. take the exclusive lock (`locking_mode = EXCLUSIVE`, then `BEGIN EXCLUSIVE; COMMIT`), waiting a bounded time
 *    for other connections to close; from here no other connection can read or write the file;
 * 3. classify the file against this build's manifest on that connection (core/migration-gate.ts); anything other
 *    than an older database with a sound stamp prefix ends the sequence unchanged;
 * 4. run the caller's preflight (the CLI's identity checks), still before any write;
 * 5. back it up (backup.ts performBackup, pre-migration mode): a VACUUM INTO copy through this connection, checked,
 *    published create-only into the admitted folder, its digest recorded;
 * 6. re-read the published backup through a descriptor this sequence then holds, and require its digest; just before
 *    the first migration, require that the published name still names that same file;
 * 7. set the connection's pragmas and run the migrations (core/project-migration.ts), the same routine activation
 *    runs;
 * 8. prune older pre-migration backups in the same admitted folder, while still holding the lock.
 *
 * What this makes true by construction: the backup is of the file that is then migrated (the same open connection, so
 * the same file whatever is put at its path meanwhile), at the stamps that are then migrated (nothing else can write
 * it between the copy and the migration), and is the exact image the migration starts from (no other writer: the
 * earlier same-file point-in-time cutoff no longer applies). Nothing has to be carried to another thread or checked
 * later against a path. The host's main thread never migrates an existing database (initializePlugin's gate refuses
 * one below this build's schema): one put at the path after this sequence ran is refused, not upgraded.
 *
 * Costs: the file is unavailable to every other connection for the copy and the migrations (the host's waiting
 * Location already answers 503 for that time); a database another program keeps open is not upgraded (the sequence
 * waits `lockWaitMs`, then refuses with that cause). The sequence never throws.
 */

import type { Database } from 'bun:sqlite';
import { closeSync, fstatSync, openSync, statSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BUSY_TIMEOUT } from '../constants.js';
import { applyConnectionPragmas, FinalizingDatabase } from '../core/database.js';
import { samsDebug } from '../core/debug.js';
import { migrationPlan, type MigrationStep } from '../core/migration-gate.js';
import { ProjectMigrationError, runProjectMigrations } from '../core/project-migration.js';
import { isSqliteBusy } from '../core/short-busy.js';
import { SAMSError } from '../errors.js';
import {
  assertBackupDestination, performBackup, PREMIGRATION_BACKUP_PREFIX, sha256OfDescriptor, sortBackupNames,
  type AdmittedBackupDestination, type BackupConfig, type BackupStep,
} from './backup.js';

/** How long the sequence waits for other connections to the database to close before it refuses. */
export const UPGRADE_LOCK_WAIT_MS = 30_000;

/** Pre-migration backups kept in a folder after a successful migration: the latest few upgrades. */
export const PREMIGRATION_BACKUPS_KEPT = 3;

/**
 * A pre-migration backup younger than this is never pruned. Every upgrade of a database in this folder completes
 * under its own lock long before that, so this keeps the backup of another file's sequence that shares the folder
 * (the operator CLI on a copy, say) while that sequence runs; a sequence suspended for longer is the bound.
 */
export const PREMIGRATION_PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export interface UpgradeRequest {
  dbPath: string;
  projectRoot: string;
  /** The backup folder setting (premigration-backup.ts premigrationBackupConfig). */
  config: BackupConfig;
  /** The folder the host admitted for the backup (backup.ts AdmittedBackupDestination); null for the operator CLI. */
  destination?: AdmittedBackupDestination | null;
  /** Load sqlite-vec on the connection (the backup drops vector tables; migrations may need vec0). */
  vecAvailable: boolean;
  /** Runs on the locked connection after classification and before any write; throw to refuse. */
  preflight?: (db: Database, plan: { kind: 'upgrade'; step: MigrationStep }) => void;
  lockWaitMs?: number;
  jobId?: string;
  protectedJobIds?: readonly string[];
}

export interface UpgradeHooks {
  /** Test seam: after each named step (backup.ts BackupStep). */
  onStep?: (step: BackupStep) => void;
}

export interface VerifiedBackup { path: string; sizeBytes: number; sha256: string }

export type UpgradeOutcome =
  | { status: 'upgraded'; step: MigrationStep; backup: VerifiedBackup; applied: number[]; version: number;
    foreignKeys: boolean; pruned: string[] }
  /** Nothing to upgrade under the lock: a new database, or one already at this build's schema. */
  | { status: 'not_needed'; plan: 'create' | 'current' }
  /** Refused before any write: the file could not be opened or locked, or the classifier or preflight refused it. */
  | { status: 'refused'; stage: 'open' | 'lock' | 'classify' | 'preflight'; reason: string; code?: string }
  /** No backup was made (or its check failed); nothing was migrated. */
  | { status: 'backup_failed'; step: MigrationStep; reason: string }
  /** The backup was made; the migrations then failed (committed ones stay committed, one transaction each). */
  | { status: 'migration_failed'; step: MigrationStep; backup: VerifiedBackup; reason: string; applied: number[]; version: number };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Take and keep the file's exclusive lock, waiting for other connections to close until the deadline. */
function lockExclusively(db: Database, waitMs: number): void {
  db.exec('PRAGMA locking_mode = EXCLUSIVE');
  const deadline = Date.now() + waitMs;
  for (let delay = 25; ; delay = Math.min(delay * 2, 500)) {
    try {
      db.exec('BEGIN EXCLUSIVE');
      db.exec('COMMIT');
      return;
    } catch (err) {
      if (!isSqliteBusy(err) || Date.now() >= deadline) throw err;
      Bun.sleepSync(delay);
    }
  }
}

function loadVec(db: Database): boolean {
  try {
    const sqliteVec = require('sqlite-vec');
    db.loadExtension(sqliteVec.getLoadablePath());
    return true;
  } catch { return false; }
}

/**
 * Hold the published backup and check it holds the bytes that were checked (review R4-01). Returns the descriptor,
 * which the caller closes; `stillNamed` says whether the published name still names this same file.
 */
function holdVerified(backup: VerifiedBackup): { fd: number; stillNamed(): boolean } {
  const fd = openSync(backup.path, 'r');
  try {
    const { sha256, bytes } = sha256OfDescriptor(fd);
    if (sha256 !== backup.sha256 || bytes !== backup.sizeBytes) {
      throw new Error(`the published backup ${backup.path} does not hold the bytes that were checked`);
    }
    const held = fstatSync(fd, { bigint: true });
    return {
      fd,
      stillNamed(): boolean {
        let named;
        try { named = statSync(backup.path, { bigint: true }); } catch { return false; }
        return named.dev === held.dev && named.ino === held.ino && named.size === held.size
          && named.mtimeNs === held.mtimeNs;
      },
    };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** Run the sequence for the database at `request.dbPath`. Never throws. */
export async function upgradeWithBackup(request: UpgradeRequest, hooks: UpgradeHooks = {}): Promise<UpgradeOutcome> {
  let db: Database;
  try {
    // Existing only, no pragmas. A connection that finalizes every statement prepared on it when it closes, the
    // migrations' own included: an unfinalized statement would keep the closed connection, and in exclusive locking
    // mode the whole file, held until garbage collection (the CLI and tests run the sequence in their own thread).
    db = new FinalizingDatabase(request.dbPath, { create: false, readwrite: true });
  } catch (err) {
    return { status: 'refused', stage: 'open', reason: `${request.dbPath} could not be opened (${message(err)})` };
  }
  let held: { fd: number; stillNamed(): boolean } | null = null;
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.min(BUSY_TIMEOUT, 250)}`);
      lockExclusively(db, request.lockWaitMs ?? UPGRADE_LOCK_WAIT_MS);
    } catch (err) {
      return { status: 'refused', stage: 'lock', reason: isSqliteBusy(err)
        ? `another program kept ${request.dbPath} open for ${Math.round((request.lockWaitMs ?? UPGRADE_LOCK_WAIT_MS) / 1000)} s, `
          + 'so it could not be backed up and upgraded alone; close other programs using it (another OpenCode, a '
          + 'database browser), then restart OpenCode'
        : `${request.dbPath} could not be locked for its upgrade (${message(err)})` };
    }

    // From here no other connection reads or writes the file. Classified on this connection, before any write.
    let plan;
    try { plan = migrationPlan(db); } catch (err) {
      return { status: 'refused', stage: 'classify', reason: message(err), code: err instanceof SAMSError ? err.code : undefined };
    }
    if (plan.kind !== 'upgrade') return { status: 'not_needed', plan: plan.kind };
    const step = plan.step;
    try { request.preflight?.(db, plan); } catch (err) {
      return { status: 'refused', stage: 'preflight', reason: message(err) };
    }

    const vecLoaded = request.vecAvailable ? loadVec(db) : false;
    let backup: VerifiedBackup;
    try {
      const made = await performBackup(db, 0, request.config, request.projectRoot, vecLoaded, true, {
        premigration: step, destination: request.destination ?? null, jobId: request.jobId,
        protectedJobIds: request.protectedJobIds, onStep: hooks.onStep,
      });
      if (!made?.sha256) throw new Error('the backup step returned no verified file');
      backup = { path: made.path, sizeBytes: made.sizeBytes, sha256: made.sha256 };
      held = holdVerified(backup);
      hooks.onStep?.('after_backup_verified');
      // The last point before the first change: the name the backup was published under still names the file whose
      // bytes were just checked (a file renamed over it, or put in its place, is refused).
      if (!held.stillNamed()) throw new Error(`the backup ${backup.path} was replaced after it was checked`);
    } catch (err) {
      return { status: 'backup_failed', step, reason: message(err) };
    }

    let applied: number[];
    let version: number;
    try {
      applyConnectionPragmas(db);
      const { migrationResult } = runProjectMigrations(db, { vecLoaded, dbPath: request.dbPath });
      applied = migrationResult.applied;
      version = migrationResult.current_version;
    } catch (err) {
      const result = err instanceof ProjectMigrationError ? err.migrationResult : null;
      return { status: 'migration_failed', step, backup, reason: message(err),
        applied: result?.applied ?? [], version: result?.current_version ?? step.fromVersion };
    }
    // From here the database is upgraded: nothing below changes that outcome.
    let foreignKeys = false;
    try {
      const fk = db.prepare('PRAGMA foreign_keys');
      try { foreignKeys = (fk.get() as { foreign_keys?: number } | null)?.foreign_keys === 1; } finally { fk.finalize(); }
    } catch (err) {
      samsDebug.warn('backup', 'Foreign-key setting not read after the upgrade', { error: message(err) });
    }

    let pruned: string[] = [];
    try {
      pruned = await prunePremigrationBackups(dirname(backup.path), PREMIGRATION_BACKUPS_KEPT, backup.path, Date.now(),
        request.destination ?? null);
    } catch (err) {
      samsDebug.warn('backup', 'Old pre-migration backups not pruned', { error: message(err) });
    }
    samsDebug.info('backup', 'Database backed up and upgraded', {
      dbPath: request.dbPath, ...step, backup: backup.path, applied, version,
    });
    return { status: 'upgraded', step, backup, applied, version, foreignKeys, pruned };
  } catch (err) {
    return { status: 'refused', stage: 'open', reason: message(err) };
  } finally {
    if (held) { try { closeSync(held.fd); } catch { /* the outcome stands */ } }
    try { db.close(); } catch { /* the outcome stands */ }
  }
}

/**
 * Keep the newest `keep` pre-migration backups in the folder and remove older ones, after a successful migration.
 * Asynchronous file operations only. Resolves to the removed names; a failed listing or removal is logged and the
 * file kept. Never removed: the backup this sequence took (`protect`), a name this build cannot date, and any written
 * in the last day ({@link PREMIGRATION_PRUNE_MIN_AGE_MS}). With an admitted destination, nothing is removed unless the
 * folder still resolves where it did when it was admitted.
 */
export async function prunePremigrationBackups(backupDir: string, keep: number = PREMIGRATION_BACKUPS_KEPT,
  protect?: string, now: number = Date.now(), destination: AdmittedBackupDestination | null = null): Promise<string[]> {
  if (keep <= 0) return [];
  if (destination) assertBackupDestination(destination, backupDir, 'removed');
  let names: string[];
  try { names = await readdir(backupDir); } catch { return []; }
  // Oldest first by the time in the name; a name this build cannot date is never removed (review D-10), nor the
  // backup this sequence just took, whatever its name dates it to (a clock set back; review R2-05).
  const backups = sortBackupNames(names.filter(name => name.startsWith(PREMIGRATION_BACKUP_PREFIX)));
  const removed: string[] = [];
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    const path = join(backupDir, name);
    if (protect && samePath(resolve(path), resolve(protect))) continue;
    try { if (now - (await stat(path)).mtimeMs < PREMIGRATION_PRUNE_MIN_AGE_MS) continue; } catch { continue; }
    try {
      if (destination) assertBackupDestination(destination, backupDir, 'removed');
      await unlink(path);
      removed.push(name);
    } catch (err) {
      samsDebug.warn('backup', 'Old pre-migration backup could not be removed', { file: name, error: message(err) });
    }
  }
  if (removed.length) samsDebug.info('backup', 'Old pre-migration backups removed', { files: removed });
  return removed;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}
