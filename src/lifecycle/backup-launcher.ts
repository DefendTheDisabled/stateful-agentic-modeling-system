/**
 * CP-stm-086 D8 - non-awaited backup launcher (main thread).
 *
 * `runStartupBackup` decides from cheap metadata reads which parts are due (project,
 * federation, or both) and calls `launchBackupJob`, which returns at once. For each due part
 * the launcher starts no job when:
 *  - a job for that database is already in flight in this process (D14 registry: kind
 *    'backup' keyed by the project database path, 'federation-backup' by the federation
 *    database path - federation work is serialized by its path);
 *  - for the project part, `claimBackupMarker` refuses: a `backup_started_at` marker younger
 *    than ~30 minutes (a job in flight in some process) or an attempt younger than ~30
 *    minutes with no success recorded since (failure back-off).
 * Otherwise it starts one Worker for the remaining parts. If the Worker cannot be created the
 * job is skipped with a logged error; there is no main-thread fallback.
 *
 * Terminal events (GPT recheck A2): the job settles EXACTLY ONCE, on the first of a result
 * message, `error`, or `close` (Bun's global Worker closes with `close`, not `exit`); a
 * `close` without a result is a failure. Settling releases only the registry entries this job
 * owns. Disposal (the instance's abort signal) terminates the Worker and settles the job.
 * `worker.unref()` keeps a running backup from holding the process open.
 */

import type { Database } from 'bun:sqlite';
import { samsDebug } from '../core/debug.js';
import { tryAcquireSingleFlight, type SingleFlightLease } from '../core/single-flight-registry.js';
import { admittedBackupDestination, claimBackupMarker, newBackupJobId, resolveBackupDir, type AdmittedBackupDestination,
  type BackupConfig, type BackupStep } from './backup.js';
import { admitDatabaseFrom } from '../core/remote-admission.js';
import type { BackupJobInput, BackupJobProjectInput, BackupJobFederationInput, BackupJobResult } from './backup-job.js';

/** The part of a Worker the launcher uses (Bun's global Worker satisfies it). */
export interface BackupWorkerLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message' | 'error' | 'close', listener: (event: any) => void): void;
  terminate(): void;
  unref?(): void;
}

export type BackupWorkerFactory = () => BackupWorkerLike;

/** Production factory: Bun's global Worker on `backup-worker.ts`. */
export const defaultBackupWorkerFactory: BackupWorkerFactory = () =>
  new Worker(new URL('./backup-worker.ts', import.meta.url).href) as unknown as BackupWorkerLike;

export interface BackupLaunchRequest {
  /**
   * Main connection: used only for the periodic project part's marker claim (one short write). A pre-migration
   * part claims no marker (the database is about to be migrated and the periodic schedule is not involved) and
   * needs no connection.
   */
  db?: Database | null;
  /** Owner token of the launching plugin instance (D14). */
  owner: string;
  /** The instance's disposal signal; abort terminates the Worker. */
  signal?: AbortSignal | null;
  config: BackupConfig;
  project?: (BackupJobProjectInput & { triggers?: readonly string[] }) | null;
  federation?: BackupJobFederationInput | null;
  workerFactory?: BackupWorkerFactory | null;
  now?: () => number;
  /** Test seam, forwarded to the Worker (honored only in a test process). */
  testExitAfterStep?: BackupStep | null;
  /** CP107 v2 only: join actual Worker closure before releasing exclusivity. */
  lifetime?: { run: import('../host/v2/activation.js').OwnedRun; waitForClose: true };
}

export type BackupPartLaunch = 'launched' | 'not_requested' | 'in_flight' | 'marker' | 'backoff' | 'busy' | 'marker_write_failed'
  | 'storage_refused';

export type BackupLaunchStatus =
  | 'started'
  | 'skipped_nothing_due'
  | 'skipped_in_flight'
  | 'skipped_marker'
  | 'skipped_backoff'
  /** The write lock was busy at the marker claim (audit S2); the next trigger retries. */
  | 'skipped_busy'
  | 'skipped_disposed'
  | 'skipped_marker_write_failed'
  /** The project's backup folder is outside the storage the host admits (release item D, round 5). */
  | 'skipped_storage'
  | 'worker_start_failed';

export interface BackupJobOutcome {
  jobId: string;
  status: 'succeeded' | 'failed';
  /** Failure reason: 'closed_without_result', 'worker_error: …', 'disposed', 'post_failed' or the job's errors. */
  reason?: string;
  result?: BackupJobResult;
}

export interface BackupLaunch {
  status: BackupLaunchStatus;
  jobId: string | null;
  parts: { project: BackupPartLaunch; federation: BackupPartLaunch };
  /** Resolves when the job settles (null when none started). Nothing in the plugin awaits it. */
  done: Promise<BackupJobOutcome | null>;
  /** Why the Worker could not start (`worker_start_failed`). */
  error?: string;
}

/** Job ids of backup jobs running in this module copy (their temps are never swept). */
const activeJobIds = new Set<string>();

/** Test seam: job ids currently active in this process. */
export function activeBackupJobIds(): string[] {
  return [...activeJobIds];
}

function skippedStatus(parts: BackupLaunch['parts']): BackupLaunchStatus {
  const reasons = [parts.project, parts.federation];
  if (reasons.includes('in_flight')) return 'skipped_in_flight';
  if (reasons.includes('marker')) return 'skipped_marker';
  if (reasons.includes('backoff')) return 'skipped_backoff';
  if (reasons.includes('busy')) return 'skipped_busy';
  if (reasons.includes('marker_write_failed')) return 'skipped_marker_write_failed';
  if (reasons.includes('storage_refused')) return 'skipped_storage';
  return 'skipped_nothing_due';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class StorageRefused extends Error {}

/** This project's periodic backup folder, admitted by the storage policy bound to its connection (if any). */
function periodicDestination(db: Database, config: BackupConfig, projectRoot: string): AdmittedBackupDestination {
  let uuid: string | null = null;
  try {
    const statement = db.prepare("SELECT value FROM project_meta WHERE key = 'project_uuid'");
    try { uuid = (statement.get() as { value?: string } | null)?.value ?? null; } finally { statement.finalize(); }
  } catch { /* no project_meta: the root-path digest names the folder */ }
  const dir = resolveBackupDir(config, projectRoot, uuid);
  admitDatabaseFrom(db, dir);
  return admittedBackupDestination(dir);
}

/** Start a backup job for the due parts and return at once. Never throws. */
export function launchBackupJob(request: BackupLaunchRequest): BackupLaunch {
  const parts: BackupLaunch['parts'] = { project: 'not_requested', federation: 'not_requested' };
  const none = (status: BackupLaunchStatus): BackupLaunch =>
    ({ status, jobId: null, parts, done: Promise.resolve(null) });

  if (request.signal?.aborted) return none('skipped_disposed');
  const now = request.now?.() ?? Date.now();
  const jobId = newBackupJobId();
  let projectLease: SingleFlightLease | null = null;
  let federationLease: SingleFlightLease | null = null;

  let projectDestination: AdmittedBackupDestination | null = request.project?.destination ?? null;
  try {
    if (request.project) {
      projectLease = tryAcquireSingleFlight('backup', request.project.dbPath, request.owner);
      if (!projectLease) {
        parts.project = 'in_flight';
      } else {
        let admission: string;
        try {
          // Release item D (round 5, review R4-04): a periodic backup's actual folder (under a configured backup_path,
          // this project's own subfolder) passes the storage policy the host bound to this connection (release item M)
          // before any marker or file is written; the Worker then writes only while it still resolves there.
          if (!request.project.premigration && !projectDestination && request.db) {
            try { projectDestination = periodicDestination(request.db, request.config, request.project.projectRoot); }
            catch (err) {
              samsDebug.warn('backup', 'Backup folder outside the admitted storage — project backup not started', { error: errorText(err) });
              throw new StorageRefused();
            }
          }
          if (request.project.premigration) admission = 'admitted';
          else if (!request.db) throw new Error('no connection for the periodic backup marker');
          else admission = claimBackupMarker(request.db, jobId, now);
        } catch (err) {
          if (err instanceof StorageRefused) admission = 'storage_refused';
          else {
            samsDebug.warn('backup', 'Backup marker write failed — project backup not started', { error: errorText(err) });
            admission = 'marker_write_failed';
          }
        }
        if (admission === 'admitted') {
          parts.project = 'launched';
        } else {
          projectLease.release();
          projectLease = null;
          parts.project = admission === 'in_flight' ? 'marker'
            : admission === 'backoff' ? 'backoff'
              : admission === 'busy' ? 'busy'
                : admission === 'storage_refused' ? 'storage_refused'
                  : 'marker_write_failed';
        }
      }
    }

    if (request.federation) {
      federationLease = tryAcquireSingleFlight('federation-backup', request.federation.dbPath, request.owner);
      parts.federation = federationLease ? 'launched' : 'in_flight';
    }
  } catch (err) {
    projectLease?.release();
    federationLease?.release();
    samsDebug.warn('backup', 'Backup launch failed (non-fatal)', { error: errorText(err) });
    return none('skipped_nothing_due');
  }

  if (!projectLease && !federationLease) return none(skippedStatus(parts));

  const input: BackupJobInput = {
    jobId,
    config: { ...request.config },
    protectedJobIds: [...activeJobIds],
    project: projectLease && request.project ? {
      dbPath: request.project.dbPath,
      sessionIndex: request.project.sessionIndex,
      force: request.project.force,
      projectRoot: request.project.projectRoot,
      vecAvailable: request.project.vecAvailable,
      ...(request.project.premigration ? { premigration: request.project.premigration } : {}),
      ...(projectDestination ? { destination: projectDestination } : {}),
      ...(request.project.newProjectUuid ? { newProjectUuid: request.project.newProjectUuid } : {}),
      // Round 10 (review R9-01): the database as this thread admitted and opened it; the job writes to that file only.
      source: request.project.source ?? null,
    } : null,
    federation: federationLease ? request.federation ?? null : null,
    testExitAfterStep: request.testExitAfterStep ?? null,
  };

  let worker: BackupWorkerLike;
  try {
    worker = (request.workerFactory ?? defaultBackupWorkerFactory)();
  } catch (err) {
    // No main-thread fallback (it would re-freeze the window). The project marker written
    // above stays: a Worker that never started counts as a failed attempt (30 min back-off).
    projectLease?.release();
    federationLease?.release();
    samsDebug.error('backup', 'Backup Worker could not start — backup skipped', { jobId, error: errorText(err) });
    return { status: 'worker_start_failed', jobId, parts, done: Promise.resolve(null), error: errorText(err) };
  }

  activeJobIds.add(jobId);
  let settled = false;
  let resolveDone!: (outcome: BackupJobOutcome) => void;
  const done = new Promise<BackupJobOutcome>((resolve) => { resolveDone = resolve; });
  let pendingOutcome: BackupJobOutcome | undefined;
  let workerClosed = false;
  if (request.lifetime) {
    void request.lifetime.run('backup-worker', () => done,
      [projectLease?.key, federationLease?.key].filter((key): key is string => Boolean(key)))
      .catch(error => samsDebug.warn('backup', 'Backup lifetime tracking failed', { error: String(error) }));
  }

  const onAbort = (): void => settle({ jobId, status: 'failed', reason: 'disposed' });

  function settle(outcome: BackupJobOutcome): void {
    if (settled) return;
    if (request.lifetime?.waitForClose && !workerClosed) {
      pendingOutcome ??= outcome;
      // A terminate request is not a close witness. Keep the DB-path lease until the
      // real Worker closes, including when cancellation is ignored past the drain bound.
      try { worker.terminate(); } catch { /* retained for inspection, not assumed dead */ }
      return;
    }
    settled = true;
    activeJobIds.delete(jobId);
    projectLease?.release();
    federationLease?.release();
    request.signal?.removeEventListener('abort', onAbort);
    try { worker.terminate(); } catch { /* already gone */ }
    if (outcome.status === 'succeeded') {
      samsDebug.info('backup', 'Backup job finished', {
        jobId, project: outcome.result?.project, federation: outcome.result?.federation,
      });
    } else {
      samsDebug.warn('backup', 'Backup job did not complete', {
        jobId, reason: outcome.reason, project: outcome.result?.project, federation: outcome.result?.federation,
      });
    }
    resolveDone(outcome);
  }

  worker.addEventListener('message', (event: { data?: unknown }) => {
    const result = event?.data as BackupJobResult | undefined;
    if (!result || typeof result !== 'object' || result.jobId !== jobId) {
      settle({ jobId, status: 'failed', reason: 'malformed_result' });
      return;
    }
    settle(result.ok
      ? { jobId, status: 'succeeded', result }
      : { jobId, status: 'failed', reason: result.error ?? 'job_failed', result });
  });
  worker.addEventListener('error', (event: { message?: string; error?: unknown }) => {
    settle({ jobId, status: 'failed', reason: `worker_error: ${event?.message ?? errorText(event?.error)}` });
  });
  worker.addEventListener('close', () => {
    workerClosed = true;
    settle(pendingOutcome ?? { jobId, status: 'failed', reason: 'closed_without_result' });
  });
  request.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    worker.unref?.();
    worker.postMessage(input);
  } catch (err) {
    settle({ jobId, status: 'failed', reason: `post_failed: ${errorText(err)}` });
  }

  samsDebug.info('backup', 'Backup job started', {
    jobId, project: parts.project, federation: parts.federation, triggers: request.project?.triggers,
  });
  return { status: 'started', jobId, parts, done };
}
