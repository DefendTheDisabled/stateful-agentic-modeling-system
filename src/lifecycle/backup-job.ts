/**
 * CP-stm-086 D8 - one backup job, as the backup Worker runs it.
 *
 * Inputs are immutable values (paths, a config snapshot, the session index, `force`, the job
 * id); no `Database` handle crosses threads. The job opens EXISTING files only
 * (`openExistingDatabase`: a vanished source is an error, never a newly created empty file)
 * with a bounded busy timeout, runs the shared step code in `backup.ts` on its own
 * connections - so the success metadata is written from the job's own source connection -
 * and closes every connection on every exit.
 *
 * The project part and the federation part are independent: a federation failure never
 * invalidates a good project copy, and a federation-only job is possible.
 *
 * Runs on any thread; `backup-worker.ts` is the Worker entry. Tests may call it in-thread.
 */

import type { Database } from 'bun:sqlite';
import { basename, dirname, resolve } from 'node:path';
import { BoundDir, samePath } from '../core/bound-fs.js';
import { BUSY_TIMEOUT } from '../constants.js';
import {
  openBound,
  performBackup,
  runFederationBackup,
  sourceProblem,
  type AdmittedBackupDestination,
  type SourceLocation,
  type BackupConfig,
  type BackupStep,
  type PremigrationStep,
} from './backup.js';
import { upgradeWithBackup, type UpgradeOutcome } from './premigration-upgrade.js';

export interface BackupJobProjectInput {
  dbPath: string;
  sessionIndex: number;
  force: boolean;
  projectRoot: string;
  vecAvailable: boolean;
  /**
   * Set for the backup-and-upgrade sequence (premigration-upgrade.ts): the step the host expected. The sequence takes
   * the database's own step under its lock, backs it up and migrates it on one connection.
   */
  premigration?: PremigrationStep | null;
  /** The backup folder the host admitted (release item D, round 5); the job writes only there. */
  destination?: AdmittedBackupDestination | null;
  /** For the sequence: the project UUID to give a database that has none (the host named the admitted folder by it). */
  newProjectUuid?: string | null;
  /**
   * The project database as the launching thread admitted and opened it (round 10, review R9-01; backup.ts
   * SourceLocation). The job writes to, backs up and records only that file: the one it opens must be it. Without one
   * (null) the job writes nothing. Required, so every caller states it.
   */
  source: SourceLocation | null;
}

export interface BackupJobFederationInput {
  dbPath: string;
  root: string;
}

export interface BackupJobInput {
  jobId: string;
  config: BackupConfig;
  /** Other backup jobs known active in the launching process; their temps are kept. */
  protectedJobIds: string[];
  project?: BackupJobProjectInput | null;
  federation?: BackupJobFederationInput | null;
  /** Test seam (honored only in a test process): the Worker exits after this step. */
  testExitAfterStep?: BackupStep | null;
}

export interface BackupPartResult {
  status: 'created' | 'skipped' | 'failed';
  path?: string;
  sizeBytes?: number;
  error?: string;
  /** Round 13 (review R12-S3): created, but `path` no longer leads to it (its folder moved afterwards): why. */
  locationProblem?: string;
}

export interface BackupJobResult {
  jobId: string;
  /** False when any part failed. */
  ok: boolean;
  project?: BackupPartResult;
  federation?: BackupPartResult;
  error?: string;
  /** The backup-and-upgrade sequence's outcome, for a pre-migration job. */
  upgrade?: UpgradeOutcome;
}

export interface BackupJobHooks {
  onStep?: (step: BackupStep) => void;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Open an existing database for the job; never creates one. Round 12: through `folder`, the database's folder as bound
 * (core/bound-fs.ts): for a project, the binding the launching thread carried with the database (`source.folder`);
 * for the federation, its folder as it is when the job starts.
 */
function openForJob(dbPath: string, vecAvailable: boolean, folder: BoundDir): Database {
  if (!samePath(dirname(resolve(dbPath)), folder.path)) {
    throw new Error(`backup source ${dbPath} is not in ${folder.path}, the folder bound with the database; no backup was made`);
  }
  if (folder.entry(basename(dbPath)) === null) throw new Error(`backup source not found: ${dbPath}`);
  const db = folder.openDatabase(basename(dbPath), { kind: 'existing' });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
    if (vecAvailable) {
      // VACUUM INTO reads vec0 virtual tables; load sqlite-vec as the main connection has it.
      try {
        const sqliteVec = require('sqlite-vec');
        db.loadExtension(sqliteVec.getLoadablePath());
      } catch { /* the copy step reports any real failure */ }
    }
    return db;
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

export async function runBackupJob(input: BackupJobInput, hooks: BackupJobHooks = {}): Promise<BackupJobResult> {
  const result: BackupJobResult = { jobId: input.jobId, ok: true };

  if (input.project?.premigration) {
    // Release item D (round 5): back up and upgrade on one connection under one lock (premigration-upgrade.ts).
    const p = input.project;
    const outcome: UpgradeOutcome = p.source ? await upgradeWithBackup({
      dbPath: p.dbPath, source: p.source, projectRoot: p.projectRoot, config: input.config,
      destination: p.destination ?? null, vecAvailable: p.vecAvailable, jobId: input.jobId,
      protectedJobIds: input.protectedJobIds, ...(p.newProjectUuid ? { newProjectUuid: p.newProjectUuid } : {}),
    }, { onStep: hooks.onStep }) : { status: 'refused', stage: 'source', code: 'SOURCE_MOVED',
      reason: `the host did not say which database at ${p.dbPath} it admitted; nothing was written to it` };
    result.upgrade = outcome;
    if (outcome.status === 'upgraded') {
      result.project = { status: 'created', path: outcome.backup.path, sizeBytes: outcome.backup.sizeBytes };
    } else if (outcome.status === 'upgraded_without_backup') {
      // Upgraded (the job's outcome), with no backup to offer (round 6): reported through `upgrade`, not a failure.
      result.project = { status: 'failed', error: outcome.reason };
    } else if (outcome.status === 'not_needed') {
      result.project = { status: 'skipped' };
    } else {
      result.project = { status: 'failed', error: outcome.reason };
      result.ok = false;
    }
  } else if (input.project) {
    const p = input.project;
    let db: Database | null = null;
    try {
      // Rounds 9 and 10 (reviews R8-03, R9-01): opened through openBound, and that file must be the one the launching
      // thread admitted and opened (p.source) before this job writes its success metadata into it, copies it into
      // this project's folder or records that folder in its .state. Otherwise nothing is written.
      if (!p.source) throw new Error(`the launching thread did not say which database at ${p.dbPath} it opened; no backup was made`);
      const folder = BoundDir.of(p.source.folder);
      const bound = openBound(p.dbPath, () => openForJob(p.dbPath, p.vecAvailable, folder));
      db = bound.opened;
      const different = sourceProblem(p.source, bound.source);
      if (different) throw new Error(`the database opened is not the one this project's SAMS opened: ${different}; no backup was made`);
      const created = await performBackup(db, p.sessionIndex, input.config, p.projectRoot, p.vecAvailable, p.force, {
        jobId: input.jobId,
        protectedJobIds: input.protectedJobIds,
        onStep: hooks.onStep,
        destination: p.destination ?? null,
        source: p.source,
      });
      result.project = created
        ? { status: 'created', path: created.path, sizeBytes: created.sizeBytes,
          ...(created.locationProblem ? { locationProblem: created.locationProblem } : {}) }
        : { status: 'skipped' };
    } catch (err) {
      result.project = { status: 'failed', error: message(err) };
      result.ok = false;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  if (input.federation) {
    const f = input.federation;
    let fedDb: Database | null = null;
    try {
      const folder = BoundDir.tryBind(dirname(resolve(f.dbPath)), { pinned: true });
      if (typeof folder === 'string') throw new Error(`backup source not found: ${f.dbPath} (${folder})`);
      fedDb = openForJob(f.dbPath, false, folder);
      const created = await runFederationBackup(fedDb, input.config, f.root, {
        jobId: input.jobId,
        protectedJobIds: input.protectedJobIds,
      });
      result.federation = created
        ? { status: 'created', path: created.path, sizeBytes: created.sizeBytes }
        : { status: 'skipped' };
    } catch (err) {
      result.federation = { status: 'failed', error: message(err) };
      result.ok = false;
    } finally {
      try { fedDb?.close(); } catch { /* ignore */ }
    }
  }

  return result;
}
