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
 *    published create-only into the admitted folder, its digests taken;
 * 6. open the published file and hold that descriptor; just before the first migration, require that the published
 *    name still names that file and re-read all of it through the descriptor for the digest (round 6, review R5-01);
 * 7. only then approve it (a `.approval.json` beside it, create-only, backup.ts writePremigrationApproval) and write
 *    `last_premigration_backup` into the database: before this, the file is no recovery point;
 * 8. set the connection's pragmas and run the migrations (core/project-migration.ts), the same routine activation
 *    runs;
 * 9. re-read the backup through the same descriptor once more: if it no longer has its digest, withdraw its approval
 *    and record and report the upgrade as having no backup;
 * 10. prune older approved pre-migration backups in the same admitted folder, while still holding the lock.
 *
 * A recovery point is therefore a file this sequence published, whose bytes it found unchanged both before the first
 * migration and after the last; the restore script then installs it only if the bytes it stages have the approved
 * digest (scripts/restore-backup.ts). The remaining window: a change to the file after the last re-read is not seen
 * here, and that restore check refuses it then (the backup is lost, never wrongly installed).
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
import { closeSync, fstatSync, lstatSync, openSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { BUSY_TIMEOUT } from '../constants.js';
import { applyConnectionPragmas, FinalizingDatabase } from '../core/database.js';
import { samsDebug } from '../core/debug.js';
import { migrationPlan, PREMIGRATION_RECORD_KEY, type MigrationStep } from '../core/migration-gate.js';
import { ProjectMigrationError, runProjectMigrations } from '../core/project-migration.js';
import { isSqliteBusy } from '../core/short-busy.js';
import { SAMSError } from '../errors.js';
import {
  assertBackupDestination, performBackup, PREMIGRATION_APPROVAL_SUFFIX, PREMIGRATION_BACKUP_PREFIX,
  premigrationApprovalPath, sha256OfDescriptor, sortBackupNames, withdrawPremigrationApproval,
  writePremigrationApproval,
  type AdmittedBackupDestination, type BackupConfig, type BackupStep, type FileIdentity,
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

/** An approved pre-migration backup: published by this sequence, its bytes confirmed, its approval written. */
export interface VerifiedBackup { path: string; sizeBytes: number; sha256: string; contentSha256: string }

export type UpgradeOutcome =
  | { status: 'upgraded'; step: MigrationStep; backup: VerifiedBackup; applied: number[]; version: number;
    foreignKeys: boolean; pruned: string[] }
  /**
   * Upgraded, but the backup changed during the migrations (round 6, review R5-01): its approval and record were
   * withdrawn, so it is not offered for restore, and nothing was pruned.
   */
  | { status: 'upgraded_without_backup'; step: MigrationStep; reason: string; applied: number[]; version: number;
    foreignKeys: boolean }
  /** Nothing to upgrade under the lock: a new database, or one already at this build's schema. */
  | { status: 'not_needed'; plan: 'create' | 'current' }
  /** Refused before any write: the file could not be opened or locked, or the classifier or preflight refused it. */
  | { status: 'refused'; stage: 'open' | 'lock' | 'classify' | 'preflight'; reason: string; code?: string }
  /** No backup was made (or its check failed); nothing was migrated. */
  | { status: 'backup_failed'; step: MigrationStep; reason: string }
  /**
   * The backup was made; the migrations then failed (committed ones stay committed, one transaction each). `backup` is
   * null when it, too, was found changed afterwards and withdrawn (`backupProblem` says how).
   */
  | { status: 'migration_failed'; step: MigrationStep; backup: VerifiedBackup | null; backupProblem?: string;
    reason: string; applied: number[]; version: number };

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

/** The published file, held open by the sequence from just after publication until it closes. */
interface HeldBackup {
  fd: number;
  /**
   * Throws unless the published name still names the held file (a file renamed over it, or put in its place, fails)
   * and all of that file, re-read through the descriptor, has the digest and size that were checked (round 6, review
   * R5-01: an in-place rewrite keeping size and times fails too; identity and times are no evidence of bytes).
   */
  confirm(when: string): void;
}

function holdPublished(backup: VerifiedBackup, identity: FileIdentity): HeldBackup {
  const fd = openSync(backup.path, 'r');
  try {
    const held = fstatSync(fd, { bigint: true });
    if (held.dev !== identity.dev || held.ino !== identity.ino) {
      throw new Error(`${backup.path} is not the file this backup published`);
    }
    return {
      fd,
      confirm(when: string): void {
        let named;
        try { named = lstatSync(backup.path, { bigint: true }); } catch {
          throw new Error(`the backup ${backup.path} was removed or renamed ${when}`);
        }
        if (named.dev !== held.dev || named.ino !== held.ino) throw new Error(`the backup ${backup.path} was replaced ${when}`);
        const { sha256, bytes } = sha256OfDescriptor(fd);
        if (sha256 !== backup.sha256 || bytes !== backup.sizeBytes) {
          throw new Error(`the backup ${backup.path} does not hold the bytes that were checked ${when}`);
        }
      },
    };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** An approval this sequence wrote, and how to take it back. */
interface Approved { identity: FileIdentity; destination: AdmittedBackupDestination }

/** Withdraw this sequence's approval and its record; returns what could not be withdrawn, if anything. */
function withdraw(db: Database, backup: VerifiedBackup, approved: Approved): string | null {
  const left = withdrawPremigrationApproval(backup.path, approved.identity, approved.destination);
  let record: string | null = null;
  try {
    const q = db.prepare(`DELETE FROM project_meta WHERE key = ? AND json_extract(value, '$.path') = ?`);
    try { q.run(PREMIGRATION_RECORD_KEY, backup.path); } finally { q.finalize(); }
  } catch (err) { record = `its record in the database could not be removed (${message(err)})`; }
  return [left, record].filter(Boolean).join('; ') || null;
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
  let held: HeldBackup | null = null;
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
    let backup!: VerifiedBackup;
    let approved: Approved | null = null;
    try {
      const made = await performBackup(db, 0, request.config, request.projectRoot, vecLoaded, true, {
        premigration: step, destination: request.destination ?? null, jobId: request.jobId,
        protectedJobIds: request.protectedJobIds, onStep: hooks.onStep,
      });
      if (!made?.sha256 || !made.contentSha256 || !made.identity || !made.destination) {
        throw new Error('the backup step returned no verified file');
      }
      backup = { path: made.path, sizeBytes: made.sizeBytes, sha256: made.sha256, contentSha256: made.contentSha256 };
      held = holdPublished(backup, made.identity);
      hooks.onStep?.('after_backup_verified');
      // The last point before the first change: the published name still names the held file, and its bytes are the
      // checked ones. A file that fails here was never approved or recorded, so nothing offers it for a restore; it
      // is left where it is (it may no longer be this sequence's bytes to remove).
      held.confirm('before the upgrade began');
      let projectUuid: string | null = null;
      try {
        const q = db.prepare("SELECT value FROM project_meta WHERE key = 'project_uuid'");
        try { projectUuid = (q.get() as { value?: string } | null)?.value ?? null; } finally { q.finalize(); }
      } catch { /* the approval says null */ }
      const approvedAt = new Date().toISOString();
      approved = {
        identity: writePremigrationApproval(backup.path, {
          kind: 'sams-premigration-approval', format: 1, file: basename(backup.path), size_bytes: backup.sizeBytes,
          sha256: backup.sha256, content_sha256: backup.contentSha256, from_version: step.fromVersion,
          to_version: step.toVersion, project_uuid: projectUuid, approved_at: approvedAt,
        }, made.destination),
        destination: made.destination,
      };
      // Inside the database too, so the backup can be found without a debug log. It binds nothing: the sequence
      // backs up and migrates the same open file under one lock. A database that cannot take this write could not
      // take the migration either, so a failed write fails the job (and withdraws the approval).
      const q = db.prepare(`INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`);
      try {
        q.run(PREMIGRATION_RECORD_KEY, JSON.stringify({
          path: backup.path, from_version: step.fromVersion, to_version: step.toVersion, created_at: approvedAt,
          size_bytes: backup.sizeBytes, sha256: backup.sha256, content_sha256: backup.contentSha256,
          approval: premigrationApprovalPath(backup.path),
        }));
      } finally { q.finalize(); }
    } catch (err) {
      const left = approved ? withdraw(db, backup, approved) : null;
      return { status: 'backup_failed', step, reason: message(err) + (left ? `; ${left}` : '') };
    }

    let applied: number[];
    let version: number;
    let failure: unknown = null;
    try {
      applyConnectionPragmas(db);
      const { migrationResult } = runProjectMigrations(db, { vecLoaded, dbPath: request.dbPath });
      applied = migrationResult.applied;
      version = migrationResult.current_version;
    } catch (err) {
      failure = err;
      const result = err instanceof ProjectMigrationError ? err.migrationResult : null;
      applied = result?.applied ?? [];
      version = result?.current_version ?? step.fromVersion;
    }
    hooks.onStep?.('after_migrations');
    // Round 6 (review R5-01): the backup is a valid rollback only if it still has its checked bytes now, after the
    // last migration committed (or failed). If not, its approval and record are withdrawn and it is not reported.
    let changed: string | null = null;
    try { held!.confirm('during the upgrade'); } catch (err) { changed = message(err); }
    if (changed !== null) {
      const left = withdraw(db, backup, approved!);
      changed = `${changed}; it is not offered for restore${left ? ` (${left})` : ''}`;
      samsDebug.warn('backup', 'Pre-migration backup changed during the upgrade; approval withdrawn', {
        dbPath: request.dbPath, backup: backup.path, reason: changed });
    }
    if (failure !== null) {
      return { status: 'migration_failed', step, backup: changed === null ? backup : null,
        ...(changed === null ? {} : { backupProblem: changed }), reason: message(failure), applied, version };
    }
    // From here the database is upgraded: nothing below changes that outcome.
    let foreignKeys = false;
    try {
      const fk = db.prepare('PRAGMA foreign_keys');
      try { foreignKeys = (fk.get() as { foreign_keys?: number } | null)?.foreign_keys === 1; } finally { fk.finalize(); }
    } catch (err) {
      samsDebug.warn('backup', 'Foreign-key setting not read after the upgrade', { error: message(err) });
    }
    if (changed !== null) {
      return { status: 'upgraded_without_backup', step, reason: changed, applied, version, foreignKeys };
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
 * Keep the newest `keep` approved pre-migration backups in the folder and remove older approved ones, each with its
 * approval, after a successful migration. Asynchronous file operations only. Resolves to the removed names; a failed
 * listing or removal is logged and the file kept. Never removed: the backup this sequence took (`protect`), a name
 * this build cannot date, any written in the last day ({@link PREMIGRATION_PRUNE_MIN_AGE_MS}), and any without an
 * approval (round 6): such a file is no recovery point and does not count toward `keep`, so failed attempts never
 * crowd out real ones; it is left for the user to inspect and remove. With an admitted destination, nothing is
 * removed unless the folder still resolves where it did when it was admitted.
 */
export async function prunePremigrationBackups(backupDir: string, keep: number = PREMIGRATION_BACKUPS_KEPT,
  protect?: string, now: number = Date.now(), destination: AdmittedBackupDestination | null = null): Promise<string[]> {
  if (keep <= 0) return [];
  if (destination) assertBackupDestination(destination, backupDir, 'removed');
  let names: string[];
  try { names = await readdir(backupDir); } catch { return []; }
  // Oldest first by the time in the name; a name this build cannot date is never removed (review D-10), nor the
  // backup this sequence just took, whatever its name dates it to (a clock set back; review R2-05).
  const present = new Set(names);
  const backups = sortBackupNames(names.filter(name => name.startsWith(PREMIGRATION_BACKUP_PREFIX)
    && !name.endsWith(PREMIGRATION_APPROVAL_SUFFIX) && present.has(name + PREMIGRATION_APPROVAL_SUFFIX)));
  const removed: string[] = [];
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    const path = join(backupDir, name);
    if (protect && samePath(resolve(path), resolve(protect))) continue;
    try {
      const s = await stat(path);
      if (!s.isFile() || now - s.mtimeMs < PREMIGRATION_PRUNE_MIN_AGE_MS) continue;
    } catch { continue; }
    try {
      if (destination) assertBackupDestination(destination, backupDir, 'removed');
      // The approval first: a backup is never left offered without its file, only (briefly) its file without one.
      await unlink(premigrationApprovalPath(path));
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
