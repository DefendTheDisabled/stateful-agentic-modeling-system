/**
 * A verified backup before a migration changes an existing project database (SAMS release item D).
 *
 * Where migrations run, and how each is protected:
 * - Activation (`initializePlugin`, from the v2 host's setup): the host first awaits `backupBeforeMigration`, one job
 *   on the existing backup Worker (`backup-launcher.ts`, `backup-job.ts`, `performBackup` with its `premigration`
 *   option). OpenCode's thread only waits: the free-space check, the copy and its read-back all run in the Worker.
 *   If the backup fails, setup refuses with `PremigrationBackupError` and nothing is migrated.
 * - A cross-project write (`openTargetDb`) refuses a target below this build's schema instead of migrating it: that
 *   project backs itself up and upgrades the next time SAMS starts there (federation.ts).
 * - The operator CLI `scripts/apply-migrations.ts` takes the same backup in its own process before it migrates.
 *
 * - Only when a migration is due: the host reads the stamps once, at admission (`admitStoredSchemas`); a missing or
 *   unstamped database holds nothing to protect, and one at this build's last migration needs nothing.
 * - One backup at a time in the process, across every activation and packet copy: after an update restart several
 *   projects activate together, and parallel copies of large databases would saturate the disk. Each waits its turn.
 * - The file is `sams-premigration-<UTC time>-v<from>-v<to>.db[.br]` in the project's backup folder. The periodic
 *   rotation (prefix `sams-backup-`) never touches it. `prunePremigrationBackups` keeps the newest few and runs only
 *   after the migration succeeded, so a failing multi-step upgrade never rotates away the copy from before it began.
 * - The copy is the periodic backup's format (unique state; regenerable indexes dropped), restored with
 *   `scripts/restore-backup.ts`, which lists these files.
 */

import { readdir, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getMigrationManifest } from '../core/migrations.js';
import { samsDebug } from '../core/debug.js';
import { SAMSError } from '../errors.js';
import { backupSpaceNeededFor, describeSize, getDefaultBackupConfig, PREMIGRATION_BACKUP_PREFIX, type BackupConfig,
  type PremigrationStep } from './backup.js';
import { launchBackupJob, type BackupLaunchRequest } from './backup-launcher.js';

/** Pre-migration backups kept in a folder after a successful migration: the latest few upgrades. */
export const PREMIGRATION_BACKUPS_KEPT = 3;

/**
 * The step a migration run would take from a database whose highest stamp is `version` (the runner applies every
 * manifest migration above it), or null: none is due, or the database holds nothing to protect (no stamp table,
 * or no stamp).
 */
export function migrationStepFrom(version: number | undefined): PremigrationStep | null {
  const tip = getMigrationManifest().at(-1)!.version;
  return version !== undefined && version > 0 && version < tip ? { fromVersion: version, toVersion: tip } : null;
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
  version: 1;
  tail: Promise<unknown>;
  waiting: Map<string, Promise<PremigrationBackupOutcome>>;
}
const REALM = Symbol.for('dtd.sams.premigration-backup.v1');
function realm(): PremigrationRealm {
  const slot = globalThis as unknown as Record<symbol, PremigrationRealm | undefined>;
  const existing = slot[REALM];
  if (existing?.version === 1 && existing.waiting instanceof Map) return existing;
  const created: PremigrationRealm = { version: 1, tail: Promise.resolve(), waiting: new Map() };
  slot[REALM] = created;
  return created;
}

function pathKey(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Take the pre-migration backup in the backup Worker and wait for it, after any earlier one in this process has
 * finished. A second request for a database already waiting or running joins that job. Never throws; a failure,
 * or a disposal while it waits, is the outcome.
 */
export function backupBeforeMigration(request: PremigrationBackupRequest): Promise<PremigrationBackupOutcome> {
  const shared = realm();
  const key = pathKey(request.dbPath);
  const joined = shared.waiting.get(key);
  if (joined) return joined;
  const job = shared.tail.then(() => request.signal?.aborted
    ? { ok: false as const, reason: 'SAMS was shutting down before the backup could start' }
    : runBackup(request));
  shared.tail = job.catch(() => undefined);
  const settled = job.finally(() => { if (shared.waiting.get(key) === settled) shared.waiting.delete(key); });
  shared.waiting.set(key, settled);
  return settled;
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
        : `the backup job did not start (${launch.status})` };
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
 * After a successful migration, keep the newest `keep` pre-migration backups in the folder and remove older ones.
 * Never call it before the migration has completed. Asynchronous file operations only. Resolves to the removed
 * names; a failed listing or removal is logged and the file kept.
 */
export async function prunePremigrationBackups(backupDir: string, keep: number = PREMIGRATION_BACKUPS_KEPT): Promise<string[]> {
  if (keep <= 0) return [];
  let names: string[];
  try { names = await readdir(backupDir); } catch { return []; }
  const backups = names
    .filter(name => name.startsWith(PREMIGRATION_BACKUP_PREFIX) && (name.endsWith('.db.br') || name.endsWith('.db')))
    .sort(); // the UTC time leads the name
  const removed: string[] = [];
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    try { await unlink(join(backupDir, name)); removed.push(name); } catch (err) {
      samsDebug.warn('backup', 'Old pre-migration backup could not be removed', {
        file: name, error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (removed.length) samsDebug.info('backup', 'Old pre-migration backups removed', { files: removed });
  return removed;
}

/** The migration was refused because its backup could not be taken; the database is unchanged. */
export class PremigrationBackupError extends SAMSError {
  constructor(readonly dbPath: string, readonly step: PremigrationStep, readonly backupDir: string, readonly reason: string,
    readonly neededBytes: number) {
    super('MIGRATION_BACKUP_FAILED', `SAMS did not upgrade ${dbPath} from schema ${step.fromVersion} to ${step.toVersion}. `
      + `SAMS backs a database up before it upgrades it, and that backup failed: ${reason}. Nothing was changed. While `
      + `it is made, the backup needs about ${describeSize(neededBytes)} free in ${backupDir} `
      + '(the finished file is smaller). Free that space, or set "backup_path" in sams.json to a folder on another '
      + 'drive, then restart OpenCode.');
    this.name = 'PremigrationBackupError';
  }
}

/** The refusal for a failed pre-migration backup, sized with asynchronous file reads (setup's thread only waits). */
export async function premigrationRefusal(dbPath: string, step: PremigrationStep, backupDir: string,
  reason: string): Promise<PremigrationBackupError> {
  let bytes = 0;
  for (const path of [dbPath, `${dbPath}-wal`]) { try { bytes += (await stat(path)).size; } catch { /* absent */ } }
  return new PremigrationBackupError(dbPath, step, backupDir, reason, backupSpaceNeededFor(bytes));
}
