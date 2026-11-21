/**
 * A verified backup before a migration changes an existing project database (SAMS release item D).
 *
 * Where migrations run, and how each is protected:
 * - Activation (`initializePlugin`, from the v2 host's setup): the host first awaits `backupBeforeMigration`, one job
 *   on the existing backup Worker (`backup-launcher.ts`, `backup-job.ts`, `performBackup` with its `premigration`
 *   option). OpenCode's thread only waits: the free-space checks, the copy, its stamp check and its read-back all run
 *   in the Worker. If the backup fails, nothing is migrated: SAMS stays off in that project, with the refusal
 *   (`premigrationRefusal`: cause, space needed, remedy) as its warning. A successful backup gives the host a receipt
 *   (`receiptFor`), which the migration gate (core/migration-gate.ts) checks on the connection that migrates.
 * - A cross-project write (`openTargetDb`) refuses a target below this build's schema instead of migrating it: that
 *   project backs itself up and upgrades the next time SAMS starts there (federation.ts).
 * - The operator CLI `scripts/apply-migrations.ts` takes the same backup in its own process before it migrates.
 *
 * - Only when a migration is due: the host reads the stamps once, after admission (the migration gate's
 *   `storedMigrationPlan`); no file, or one with no tables, holds nothing to protect, and one at this build's last
 *   migration needs nothing. A database with tables but no stamps is refused there, never backed up and upgraded
 *   (review round 3).
 * - One backup at a time in the process, across every activation and packet copy: after an update restart several
 *   projects activate together, and parallel copies of large databases would saturate the disk. Each waits its turn.
 *   Measured on a 3.3 GB project database (warm cache, Bun 1.4.2): about 19 s, to a 277 MB copy.
 * - The file is `sams-premigration-<UTC time>-v<from>-v<to>-<random>.db[.br]` in the project's backup folder. The periodic
 *   rotation (prefix `sams-backup-`) never touches it. `prunePremigrationBackups` keeps the newest few and runs only
 *   after the migration succeeded, so a failing multi-step upgrade never rotates away the copy from before it began.
 * - The copy is the periodic backup's format (unique state; regenerable indexes dropped), restored with
 *   `scripts/restore-backup.ts`, which lists these files.
 */

import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { databaseKey, outstandingBackups, type MigrationReceipt } from '../core/migration-gate.js';
import { samsDebug } from '../core/debug.js';
import { SAMSError } from '../errors.js';
import { backupSpaceNeededFor, describeSize, getDefaultBackupConfig, PREMIGRATION_BACKUP_PREFIX, sortBackupNames,
  type BackupConfig, type PremigrationStep } from './backup.js';
import { launchBackupJob, type BackupLaunchRequest } from './backup-launcher.js';

/** Pre-migration backups kept in a folder after a successful migration: the latest few upgrades. */
export const PREMIGRATION_BACKUPS_KEPT = 3;

/** The receipt a successful pre-migration backup gives the migration gate (core/migration-gate.ts). */
export function receiptFor(request: { dbPath: string; step: PremigrationStep },
  backup: { path: string; sizeBytes: number }): MigrationReceipt {
  return { dbPath: request.dbPath, ...request.step, backupPath: backup.path, sizeBytes: backup.sizeBytes };
}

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
  projectRoot: string;
  step: PremigrationStep;
  config: BackupConfig;
  owner: string;
  signal?: AbortSignal | null;
  lifetime?: BackupLaunchRequest['lifetime'];
  workerFactory?: BackupLaunchRequest['workerFactory'];
}

export type PremigrationBackupOutcome =
  | { ok: true; path: string; sizeBytes: number }
  | { ok: false; reason: string };

/**
 * Shared by every SAMS module copy in this process (a duplicate packet graph included), as the v2 outage router is:
 * the tail of the one-at-a-time queue, and the job each database is already waiting on.
 */
interface PremigrationRealm {
  version: 2;
  tail: Promise<unknown>;
  waiting: Map<string, QueuedBackup>;
}
/** One database's job, shared by every caller waiting on it; it is cancelled only when all of them have gone. */
interface QueuedBackup {
  job: Promise<PremigrationBackupOutcome>;
  controller: AbortController;
  waiters: number;
}
const REALM = Symbol.for('dtd.sams.premigration-backup.v2');
function realm(): PremigrationRealm {
  const slot = globalThis as unknown as Record<symbol, PremigrationRealm | undefined>;
  const existing = slot[REALM];
  if (existing?.version === 2 && existing.waiting instanceof Map) return existing;
  const created: PremigrationRealm = { version: 2, tail: Promise.resolve(), waiting: new Map() };
  slot[REALM] = created;
  return created;
}

/** A fresh object each time: each caller owns the outcome it receives. */
const shuttingDown = (): PremigrationBackupOutcome => ({ ok: false, reason: 'SAMS was shutting down before the backup finished' });

/** One job per file and step: a request for another step of the same file queues its own (review round 3). */
function jobKey(request: PremigrationBackupRequest): string {
  return `${databaseKey(request.dbPath)}|${request.step.fromVersion}-${request.step.toVersion}`;
}

/**
 * Take the pre-migration backup in the backup Worker and wait for it, after any earlier one in this process has
 * finished. A second request for the same database and step, already waiting or running, joins that job. Each
 * caller's own disposal ends only its own wait (with a shutting-down outcome); the job is cancelled once every caller
 * waiting on it has gone (review D-09). Never throws. The caller grants the migration its receipt (`receiptFor`,
 * `grantMigration`); the gate checks it on the connection that migrates.
 */
export function backupBeforeMigration(request: PremigrationBackupRequest): Promise<PremigrationBackupOutcome> {
  const shared = realm();
  const key = jobKey(request);
  let entry = shared.waiting.get(key);
  // A job whose callers have all gone is cancelled: a new caller queues its own behind it (review R2-08).
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const queued: QueuedBackup = { controller, waiters: 0, job: undefined as unknown as Promise<PremigrationBackupOutcome> };
    const job = shared.tail.then(() => controller.signal.aborted ? shuttingDown()
      : runBackup({ ...request, signal: controller.signal }));
    shared.tail = job.catch(() => undefined);
    queued.job = job.finally(() => { if (shared.waiting.get(key) === queued) shared.waiting.delete(key); });
    shared.waiting.set(key, queued);
    entry = queued;
  }
  return waitFor(entry, request.signal ?? null);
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

async function runBackup(request: PremigrationBackupRequest): Promise<PremigrationBackupOutcome> {
  try {
    samsDebug.info('backup', 'Pre-migration backup starting', {
      dbPath: request.dbPath, fromVersion: request.step.fromVersion, toVersion: request.step.toVersion,
    });
    const launch = launchBackupJob({
      owner: request.owner,
      signal: request.signal ?? null,
      lifetime: request.lifetime,
      config: { ...request.config, enabled: true },
      project: {
        dbPath: request.dbPath, sessionIndex: 0, force: true, projectRoot: request.projectRoot,
        // The job loads sqlite-vec where it can, to drop vector tables from the copy; without it they are kept.
        vecAvailable: true, premigration: request.step,
      },
      workerFactory: request.workerFactory ?? null,
    });
    if (launch.status !== 'started') {
      return { ok: false, reason: launch.status === 'skipped_in_flight'
        ? 'another backup of this database is running in this process; start SAMS again once it has finished'
        : `the backup job did not start (${launch.status}${launch.error ? `: ${launch.error}` : ''})` };
    }
    const outcome = await launch.done;
    const project = outcome?.result?.project;
    if (outcome?.status === 'succeeded' && project?.status === 'created' && project.path) {
      return { ok: true, path: project.path, sizeBytes: project.sizeBytes ?? 0 };
    }
    return { ok: false, reason: project?.error ?? outcome?.reason ?? 'the backup job ended without a backup' };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A pre-migration backup younger than this is never pruned: it may be the copy an upgrade in another process (another
 * OpenCode service, the operator CLI) is about to rely on, which this process's receipts cannot see.
 */
export const PREMIGRATION_PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * After a successful migration, keep the newest `keep` pre-migration backups in the folder and remove older ones.
 * Never call it before the migration has completed. Asynchronous file operations only. Resolves to the removed
 * names; a failed listing or removal is logged and the file kept. Never removed (review round 3): the backup this
 * start took (`protect`), any backup an outstanding receipt in this process names (a migration not yet run relies on
 * it), and any written in the last day (one another process may rely on).
 */
export async function prunePremigrationBackups(backupDir: string, keep: number = PREMIGRATION_BACKUPS_KEPT,
  protect?: string, now: number = Date.now()): Promise<string[]> {
  if (keep <= 0) return [];
  let names: string[];
  try { names = await readdir(backupDir); } catch { return []; }
  // Oldest first by the time in the name; a name this build cannot date is never removed (review D-10), nor the
  // backup this start just took, whatever its name dates it to (a clock set back; review R2-05).
  const kept = new Set([...(protect ? [protect] : []), ...outstandingBackups()].map(path => databaseKey(path)));
  const backups = sortBackupNames(names.filter(name => name.startsWith(PREMIGRATION_BACKUP_PREFIX)));
  const removed: string[] = [];
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    const path = join(backupDir, name);
    if (kept.has(databaseKey(path))) continue;
    try { if (now - (await stat(path)).mtimeMs < PREMIGRATION_PRUNE_MIN_AGE_MS) continue; } catch { continue; }
    try { await unlink(path); removed.push(name); } catch (err) {
      samsDebug.warn('backup', 'Old pre-migration backup could not be removed', {
        file: name, error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (removed.length) samsDebug.info('backup', 'Old pre-migration backups removed', { files: removed });
  return removed;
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
