/**
 * A verified backup before a migration changes an existing project database, taken in the same step that then
 * upgrades it (SAMS release item D; round 5).
 *
 * Where migrations run, and how each is protected:
 * - Activation (v2 host setup): before `initializePlugin`, the host awaits `backupAndUpgrade`, one job on the existing
 *   backup Worker (`backup-launcher.ts`, `backup-job.ts`), which runs the backup-and-upgrade sequence
 *   (`premigration-upgrade.ts`): one connection, under SQLite's exclusive lock, classifies the database, backs it up,
 *   checks the published backup and migrates it. OpenCode's thread only waits. If the backup cannot be made, nothing is
 *   migrated: SAMS stays off in that project, with the refusal (`premigrationRefusal`: cause, space needed, remedy)
 *   as its warning. `initializePlugin` then finds the database at this build's schema; one below it (put at the path
 *   after the sequence ran) is refused there, never upgraded.
 * - A cross-project write (`openTargetDb`) refuses a target below this build's schema instead of migrating it: that
 *   project backs itself up and upgrades the next time SAMS starts there (federation.ts).
 * - The operator CLI `scripts/apply-migrations.ts` runs the same sequence in its own process.
 *
 * - Only when a migration is due: the host reads the stamps once, after admission (the migration gate's
 *   `readStoredPlan`); no file, or one with no tables, holds nothing to protect, and one at this build's last
 *   migration needs nothing. A database with tables but no stamps is refused there, never backed up and upgraded.
 * - One sequence at a time in the process, across every activation and packet copy: after an update restart several
 *   projects activate together, and parallel copies of large databases would saturate the disk. Each waits its turn.
 *   Measured on a 3.3 GB project database (warm cache, Bun 1.4.2): about 19 s for the backup, to a 277 MB copy.
 * - The file is `sams-premigration-<UTC time>-v<from>-v<to>-<random>.db[.br]` in the project's backup folder, which
 *   the host admits under its storage policy first. The periodic rotation (prefix `sams-backup-`) never touches it.
 *   Nor does anything else in SAMS (round 7): one is made only when the schema is upgraded, one per upgrading release
 *   for each project; removing old ones, each with its approval, is the user's (INSTALL).
 * - The copy is the periodic backup's format (unique state; regenerable indexes dropped), restored with
 *   `scripts/restore-backup.ts`. It is a recovery point only with the approval the sequence writes beside it once it
 *   has re-read the published file (rounds 6 and 7); the script lists, verifies and installs only such files, and
 *   only when the bytes it reads have the approved digest.
 */

import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { samsDebug } from '../core/debug.js';
import { SAMSError } from '../errors.js';
import { backupSpaceNeededFor, describeSize, getDefaultBackupConfig,
  type AdmittedBackupDestination, type BackupConfig, type PremigrationStep, type SourceLocation } from './backup.js';
import { launchBackupJob, type BackupLaunchRequest } from './backup-launcher.js';
import type { UpgradeOutcome } from './premigration-upgrade.js';

/** The project's own backup folder setting, with the shipped defaults for the rest. */
export function premigrationBackupConfig(backupPath?: string | null): BackupConfig {
  return { ...getDefaultBackupConfig(), enabled: true, backupPath: backupPath ?? null };
}

/**
 * The folder to name in a message: the project's own backup folder, or a configured `backup_path` (under which the
 * backup job uses this project's own subfolder; resolveBackupDir). The job reports the exact path it wrote.
 */
export function premigrationBackupDir(config: BackupConfig, projectRoot: string): string {
  return config.backupPath ?? join(projectRoot, '.state', 'backups');
}

export interface PremigrationBackupRequest {
  dbPath: string;
  /**
   * The database as the host admitted it (round 10, review R9-01; backup.ts SourceLocation): the sequence upgrades
   * that file only, and refuses before any write if the Worker opens another.
   */
  source: SourceLocation;
  projectRoot: string;
  /** The step the host's plan read expects; the sequence takes the database's own under its lock. */
  step: PremigrationStep;
  config: BackupConfig;
  /** The backup folder the host admitted (release item D, round 5). */
  destination?: AdmittedBackupDestination | null;
  /**
   * The project UUID the sequence gives the database if it has none (round 9, review R8-02): the host chose it before
   * admitting the folder, whose name under a configured backup_path depends on it.
   */
  newProjectUuid?: string | null;
  owner: string;
  /** This caller's disposal: ends its wait only. The sequence itself, once started, runs to its end. */
  signal?: AbortSignal | null;
  lifetime?: BackupLaunchRequest['lifetime'];
  workerFactory?: BackupLaunchRequest['workerFactory'];
}

export type PremigrationBackupOutcome =
  | { ok: true; upgraded: true; path: string; sizeBytes: number; sha256: string; step: PremigrationStep; applied: number[]; version: number }
  /** Upgraded, but its backup changed during the migrations and was withdrawn (round 6): no rollback is offered. */
  | { ok: true; upgraded: true; withdrawn: string; step: PremigrationStep; applied: number[]; version: number }
  /** Under the sequence's lock there was nothing to upgrade (another start upgraded it, or it is new). */
  | { ok: true; upgraded: false }
  | { ok: false; kind: 'refused' | 'backup_failed' | 'migration_failed' | 'not_started'; reason: string; code?: string;
    backupPath?: string; step?: PremigrationStep }
  /**
   * The database was moved or replaced at its path during the sequence (item D Linux follow-up): `applied` says what
   * reached the file the sequence held, wherever it now is; the file now at the path was not written.
   */
  | { ok: false; kind: 'moved'; code: 'SOURCE_MOVED'; reason: string; step: PremigrationStep; applied: number[];
    version: number; backupPath?: string };

/**
 * Shared by every SAMS module copy in this process (a duplicate packet graph included), as the v2 outage router is:
 * the tail of the one-at-a-time queue, and the job each database is already waiting on.
 */
interface PremigrationRealm {
  version: 3;
  tail: Promise<unknown>;
  waiting: Map<string, QueuedBackup>;
}
/** One database's job, shared by every caller waiting on it; it is not started once all of them have gone. */
interface QueuedBackup {
  job: Promise<PremigrationBackupOutcome>;
  controller: AbortController;
  waiters: number;
}
const REALM = Symbol.for('dtd.sams.premigration-backup.v3');
function realm(): PremigrationRealm {
  const slot = globalThis as unknown as Record<symbol, PremigrationRealm | undefined>;
  const existing = slot[REALM];
  if (existing?.version === 3 && existing.waiting instanceof Map) return existing;
  const created: PremigrationRealm = { version: 3, tail: Promise.resolve(), waiting: new Map() };
  slot[REALM] = created;
  return created;
}

/** A fresh object each time: each caller owns the outcome it receives. */
const shuttingDown = (): PremigrationBackupOutcome => ({ ok: false, kind: 'not_started', reason: 'SAMS was shutting down before the backup finished' });

/** One spelling per file: resolved, one separator, case-folded on Windows. */
function databaseKey(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** One job per file and expected step: a request for another step of the same file queues its own. */
function jobKey(request: PremigrationBackupRequest): string {
  return `${databaseKey(request.dbPath)}|${request.step.fromVersion}-${request.step.toVersion}`;
}

/**
 * Back the database up and upgrade it in the backup Worker (the backup-and-upgrade sequence) and wait for it, after
 * any earlier one in this process has finished. A second request for the same database and step, already waiting or
 * running, joins that job. Each caller's own disposal ends only its own wait (with a shutting-down outcome); a job
 * whose callers have all gone before it starts is not started. A job that has started runs to its end, its Worker
 * not terminated mid-migration: an interrupted upgrade is SQLite's committed prefix, which the next start backs up
 * and continues. Never throws.
 */
export function backupAndUpgrade(request: PremigrationBackupRequest): Promise<PremigrationBackupOutcome> {
  const shared = realm();
  const key = jobKey(request);
  let entry = shared.waiting.get(key);
  // A job whose callers have all gone is cancelled: a new caller queues its own behind it (review R2-08).
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const queued: QueuedBackup = { controller, waiters: 0, job: undefined as unknown as Promise<PremigrationBackupOutcome> };
    const job = shared.tail.then(() => controller.signal.aborted ? shuttingDown() : runSequence(request));
    shared.tail = job.catch(() => undefined);
    queued.job = job.finally(() => { if (shared.waiting.get(key) === queued) shared.waiting.delete(key); });
    shared.waiting.set(key, queued);
    entry = queued;
  }
  return waitFor(entry, request.signal ?? null);
}

/**
 * Resolves once no backup-and-upgrade job for `dbPath` is queued or running in this process (at once when none is).
 * The host waits on it before it reads the database at all: a running sequence holds the file's exclusive lock, so an
 * activation of the same project starting meanwhile waits for it, then finds the database upgraded. Never rejects.
 */
export async function upgradeSettled(dbPath: string): Promise<void> {
  const prefix = `${databaseKey(dbPath)}|`;
  for (;;) {
    const pending = [...realm().waiting.entries()].filter(([key]) => key.startsWith(prefix)).map(([, entry]) => entry.job);
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

function waitFor(entry: QueuedBackup, signal: AbortSignal | null): Promise<PremigrationBackupOutcome> {
  const leave = () => { if (--entry.waiters === 0) entry.controller.abort(); };
  entry.waiters++;
  if (!signal) return entry.job;
  if (signal.aborted) { leave(); return Promise.resolve(shuttingDown()); }
  return new Promise(resolve => {
    const onAbort = () => { leave(); resolve(shuttingDown()); };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry.job.then(outcome => { signal.removeEventListener('abort', onAbort); resolve(outcome); });
  });
}

function fromUpgrade(outcome: UpgradeOutcome): PremigrationBackupOutcome {
  switch (outcome.status) {
    case 'upgraded':
      return { ok: true, upgraded: true, path: outcome.backup.path, sizeBytes: outcome.backup.sizeBytes,
        sha256: outcome.backup.sha256, step: outcome.step, applied: outcome.applied, version: outcome.version };
    case 'upgraded_without_backup':
      return { ok: true, upgraded: true, withdrawn: outcome.reason, step: outcome.step, applied: outcome.applied,
        version: outcome.version };
    case 'not_needed':
      return { ok: true, upgraded: false };
    case 'refused':
      return { ok: false, kind: 'refused', reason: outcome.reason, ...(outcome.code ? { code: outcome.code } : {}) };
    case 'backup_failed':
      return { ok: false, kind: 'backup_failed', reason: outcome.reason, step: outcome.step };
    case 'migration_failed':
      return { ok: false, kind: 'migration_failed', step: outcome.step,
        reason: outcome.reason + (outcome.backupProblem ? `; its backup was changed too: ${outcome.backupProblem}` : ''),
        ...(outcome.backup ? { backupPath: outcome.backup.path } : {}) };
    case 'moved':
      return { ok: false, kind: 'moved', code: 'SOURCE_MOVED', reason: outcome.reason, step: outcome.step,
        applied: outcome.applied, version: outcome.version, ...(outcome.backup ? { backupPath: outcome.backup.path } : {}) };
  }
}

async function runSequence(request: PremigrationBackupRequest): Promise<PremigrationBackupOutcome> {
  try {
    samsDebug.info('backup', 'Backup and upgrade starting', {
      dbPath: request.dbPath, fromVersion: request.step.fromVersion, toVersion: request.step.toVersion,
    });
    const launch = launchBackupJob({
      owner: request.owner,
      // No disposal signal: a started sequence is never terminated mid-migration (see backupAndUpgrade).
      signal: null,
      lifetime: request.lifetime,
      config: { ...request.config, enabled: true },
      project: {
        dbPath: request.dbPath, sessionIndex: 0, force: true, projectRoot: request.projectRoot,
        // The job loads sqlite-vec where it can, to drop vector tables from the copy; without it they are kept.
        vecAvailable: true, premigration: request.step, destination: request.destination ?? null,
        newProjectUuid: request.newProjectUuid ?? null, source: request.source,
      },
      workerFactory: request.workerFactory ?? null,
    });
    if (launch.status !== 'started') {
      return { ok: false, kind: 'not_started', reason: launch.status === 'skipped_in_flight'
        ? 'another backup of this database is running in this process; start SAMS again once it has finished'
        : `the backup job did not start (${launch.status}${launch.error ? `: ${launch.error}` : ''})` };
    }
    const outcome = await launch.done;
    if (outcome?.result?.upgrade) return fromUpgrade(outcome.result.upgrade);
    return { ok: false, kind: 'backup_failed', reason: outcome?.result?.project?.error ?? outcome?.reason ?? 'the backup job ended without a result' };
  } catch (err) {
    return { ok: false, kind: 'backup_failed', reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Where to set "backup_path" for this project, named exactly (review R2-10): with SAMS limited to project roots only
 * the home's own sams.json counts, and the folder must be inside a root; otherwise the project's sams.json does.
 */
export interface BackupPathSetting { file: string; insideRoots: boolean }

/** The migration was refused because its backup could not be taken; the database is unchanged. */
export class PremigrationBackupError extends SAMSError {
  constructor(readonly dbPath: string, readonly step: PremigrationStep, readonly backupDir: string, readonly reason: string,
    readonly neededBytes: number, readonly setting: BackupPathSetting) {
    super('MIGRATION_BACKUP_FAILED', `SAMS did not upgrade ${dbPath} from schema ${step.fromVersion} to ${step.toVersion}. `
      + `SAMS backs a database up before it upgrades it, and that backup failed: ${reason}. The database was not `
      + `upgraded. To start, the backup needs about ${describeSize(neededBytes)} free in ${backupDir} `
      + `(the finished file is smaller). Free that space, or set "backup_path" in ${setting.file} to a folder with `
      + `room${setting.insideRoots ? ' inside one of the project roots SAMS is limited to' : ''}, then restart OpenCode.`);
    this.name = 'PremigrationBackupError';
  }
}

/** The refusal for a failed pre-migration backup, sized with asynchronous file reads (setup's thread only waits). */
export async function premigrationRefusal(dbPath: string, step: PremigrationStep, backupDir: string,
  reason: string, setting: BackupPathSetting): Promise<PremigrationBackupError> {
  let bytes = 0;
  for (const path of [dbPath, `${dbPath}-wal`]) { try { bytes += (await stat(path)).size; } catch { /* absent */ } }
  return new PremigrationBackupError(dbPath, step, backupDir, reason, backupSpaceNeededFor(bytes), setting);
}

/** The refusal for an upgrade whose backup was made and whose migrations then failed. */
export function upgradeFailedRefusal(dbPath: string, step: PremigrationStep, backupPath: string | null, reason: string): SAMSError {
  // Round 6: with no approved backup (it was found changed during the upgrade), none is offered.
  return new SAMSError('MIGRATION_FAILED', `SAMS backed up ${dbPath}${backupPath ? ` (to ${backupPath})` : ''} and began `
    + `upgrading it from schema ${step.fromVersion} to ${step.toVersion}, but the upgrade failed: ${reason}. The `
    + 'migrations that finished stay; the next start backs the database up again and continues. '
    + (backupPath ? `To go back to the state before this upgrade, restore ${backupPath} with scripts/restore-backup.ts.`
      : 'That backup is not offered for restore; an earlier approved backup, if any, is listed by scripts/restore-backup.ts --list.'));
}

/**
 * The refusal for a database moved or replaced at its path during the sequence (item D Linux follow-up). SAMS stays off
 * in the project: the file now at the path is not the one it backed up and, if `applied` is not empty, upgraded.
 */
export function upgradeMovedRefusal(dbPath: string, step: PremigrationStep, reason: string): SAMSError {
  return new SAMSError('SOURCE_MOVED', `SAMS stopped its upgrade of ${dbPath} (schema ${step.fromVersion} to `
    + `${step.toVersion}): ${reason}. SAMS stays off in this project until OpenCode restarts. If the database now in .state `
    + 'is not the project\'s own, put the project\'s own back there first (with its -wal and -shm files, if any).');
}

/** The refusal for a database the sequence would not open, lock or upgrade; the database is unchanged. */
export function upgradeRefusedRefusal(dbPath: string, step: PremigrationStep, reason: string): SAMSError {
  return new SAMSError('MIGRATION_NOT_STARTED', `SAMS did not upgrade ${dbPath} from schema ${step.fromVersion} to `
    + `${step.toVersion}: ${reason}. Nothing was changed.`);
}
