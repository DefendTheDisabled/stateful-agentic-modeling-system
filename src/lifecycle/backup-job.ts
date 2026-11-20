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
import { existsSync } from 'node:fs';
import { openExistingDatabase } from '../core/database.js';
import { BUSY_TIMEOUT } from '../constants.js';
import {
  performBackup,
  runFederationBackup,
  type BackupConfig,
  type BackupStep,
  type PremigrationStep,
} from './backup.js';

export interface BackupJobProjectInput {
  dbPath: string;
  sessionIndex: number;
  force: boolean;
  projectRoot: string;
  vecAvailable: boolean;
  /** Set for the backup taken before migrations (premigration-backup.ts); see BackupJobOptions.premigration. */
  premigration?: PremigrationStep | null;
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
}

export interface BackupJobResult {
  jobId: string;
  /** False when any part failed. */
  ok: boolean;
  project?: BackupPartResult;
  federation?: BackupPartResult;
  error?: string;
}

export interface BackupJobHooks {
  onStep?: (step: BackupStep) => void;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Open an existing database for the job; never creates one. */
function openForJob(dbPath: string, vecAvailable: boolean): Database {
  if (!existsSync(dbPath)) throw new Error(`backup source not found: ${dbPath}`);
  const db = openExistingDatabase(dbPath);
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

  if (input.project) {
    const p = input.project;
    let db: Database | null = null;
    try {
      db = openForJob(p.dbPath, p.vecAvailable);
      const created = await performBackup(db, p.sessionIndex, input.config, p.projectRoot, p.vecAvailable, p.force, {
        jobId: input.jobId,
        protectedJobIds: input.protectedJobIds,
        onStep: hooks.onStep,
        ...(p.premigration ? { premigration: p.premigration } : {}),
      });
      result.project = created
        ? { status: 'created', path: created.path, sizeBytes: created.sizeBytes }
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
      fedDb = openForJob(f.dbPath, false);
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
