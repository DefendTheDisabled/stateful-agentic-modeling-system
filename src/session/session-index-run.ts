/**
 * CP-stm-086 D12 (stage A: steps 2, 5 and 6) — the session-index background run.
 *
 * One run per `sams.db` per process, guarded by the realm registry (D14). In order:
 *
 *   2. Batch catch-up: `indexSessionBatchSync` in time-bounded transactions (~20 ms), with a
 *      yield between (D6). The tie-safe cursor (recheck N4) never skips a same-millisecond
 *      message at a commit boundary.
 *   5. Pending drain on the BACKGROUND embedding provider: waits for the drain mutex, loops
 *      until nothing is pending or a pass makes no progress; writes are sliced (N3).
 *   6. Run summary to `project_meta.session_index_last_run` — with debug logging off, the
 *      run's only durable record.
 *
 * Stage B adds table re-creation, the sweep and the verifier (steps 1, 3, 4). Stage A does
 * not call reconciliation at all (D16).
 *
 * Nothing awaits a run: the startup timer and maintenance Task 5 call the starter, which
 * returns at once (D7). The starter is bound to the background provider in `plugin/index.ts`
 * so `lifecycle/maintenance.ts` stays class-agnostic (CP-063 §7.2c census).
 */

import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { tryAcquireSingleFlight, type SingleFlightLease } from '../core/single-flight-registry.js';
import { createSliceController, SliceAbortedError, type SliceController, type SliceStats } from './background-slice.js';
import {
  indexSessionBatchSync,
  drainPendingSessionEmbeddings,
  type PendingDrainResult,
} from './session-embeddings.js';

export const SESSION_INDEX_LAST_RUN_KEY = 'session_index_last_run';

/** Candidates fetched per batch slice; a slice's transaction ends earlier when its budget is spent. */
export const SESSION_INDEX_RUN_BATCH_SIZE = 32;

export type SessionIndexRunTrigger = 'startup' | 'maintenance' | 'on_demand';

export type SessionIndexRunStart =
  | 'background_started'
  | 'background_running'
  | 'skipped_no_project_id'
  | 'skipped_no_session_db'
  | 'skipped_v2_suspected'
  | 'skipped_disposed';

export interface SessionIndexRunSummary {
  stage: 'A';
  trigger: SessionIndexRunTrigger;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  outcome: 'complete' | 'error';
  error?: string;
  batch: { slices: number; fetched: number; consumed: number; processed: number; fts_rows_written: number };
  drain: { ran: boolean; passes: number; embedded: number; pending_remaining: number | null; write_failed: boolean };
  slices: { count: number; longest_ms: number; over_50ms: number; work_ms: number; rest_ms: number };
}

export interface SessionIndexRunDeps {
  samsDb: Database;
  sessionDb: Database | null;
  /** The project's `sams.db` path — the registry key. */
  dbPath: string;
  /** OpenCode project id (CP-040 fail-closed when absent). */
  projectId: string | null;
  vecAvailable: boolean;
  /** The BACKGROUND service class (CP-063 §7.2c). */
  embeddingProvider: EmbeddingProvider | null;
  /** By reference: the S3 liveness status is read at each start. */
  sessionPipeline?: { status: string } | null;
  /** The plugin instance's owner token (D14). */
  owner: string;
  /** The plugin instance's disposal signal. */
  signal: AbortSignal;
  /** Test seams. */
  sliceOptions?: { budgetMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> };
  batchSize?: number;
}

export interface SessionIndexRunner {
  /** Start a run unless one is running for this database. Never awaits the run. */
  start(trigger: SessionIndexRunTrigger): SessionIndexRunStart;
  /** Resolves when this instance's current run (if any) has finished. For tests and shutdown diagnostics. */
  whenIdle(): Promise<void>;
}

export type SessionIndexRunStarter = (trigger: SessionIndexRunTrigger) => SessionIndexRunStart;

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function summarizeSlices(stats: SliceStats): SessionIndexRunSummary['slices'] {
  return {
    count: stats.slices,
    longest_ms: round(stats.longestSliceMs),
    over_50ms: stats.slicesOver50Ms,
    work_ms: round(stats.workMs),
    rest_ms: round(stats.restMs),
  };
}

function writeSummary(samsDb: Database, summary: SessionIndexRunSummary): void {
  samsDb.query<void, [string, string]>(`
    INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at
  `).run(SESSION_INDEX_LAST_RUN_KEY, JSON.stringify(summary));
}

async function runSessionIndex(
  deps: SessionIndexRunDeps,
  sessionDb: Database,
  projectId: string,
  trigger: SessionIndexRunTrigger,
): Promise<void> {
  const startedAt = new Date();
  const t0 = performance.now();
  const slicer: SliceController = createSliceController({ signal: deps.signal, ...deps.sliceOptions });
  const batch = { slices: 0, fetched: 0, consumed: 0, processed: 0, fts_rows_written: 0 };
  let drain: PendingDrainResult | null = null;
  let error: string | undefined;

  try {
    // Start on a fresh slice: the caller's own synchronous work does not count against it.
    await slicer.yield();

    // ── Step 2: batch catch-up, one bounded transaction per slice ──
    for (;;) {
      const slice = indexSessionBatchSync({
        sessionDb,
        samsDb: deps.samsDb,
        // Rows are queued 'pending' only when a provider and vec0 are present.
        embeddingProvider: deps.embeddingProvider,
        vecAvailable: deps.vecAvailable,
        projectId,
        batchSize: deps.batchSize ?? SESSION_INDEX_RUN_BATCH_SIZE,
        slicer,
      });
      batch.slices++;
      batch.fetched += slice.fetched;
      batch.consumed += slice.consumed;
      batch.processed += slice.processed;
      batch.fts_rows_written += slice.ftsIndexed;
      if (slice.fetched === 0) break;
      await slicer.yield();
    }

    // ── Step 5: pending drain on the background provider ──
    if (deps.embeddingProvider && deps.vecAvailable) {
      drain = await drainPendingSessionEmbeddings({
        samsDb: deps.samsDb,
        embeddingProvider: deps.embeddingProvider,
        slicer,
      });
    }
  } catch (err) {
    if (err instanceof SliceAbortedError || deps.signal.aborted) {
      // Disposal: stop quietly. The database may already be closed; record nothing.
      samsDebug.debug('session-index-run', 'Background run aborted by disposal', { trigger });
      return;
    }
    error = err instanceof Error ? err.message : String(err);
    samsDebug.warn('session-index-run', 'Background run failed (non-fatal)', { trigger, error });
  }

  // ── Step 6: run summary ──
  const stats = slicer.finish();
  const summary: SessionIndexRunSummary = {
    stage: 'A',
    trigger,
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    duration_ms: round(performance.now() - t0),
    outcome: error ? 'error' : 'complete',
    ...(error ? { error } : {}),
    batch,
    drain: drain
      ? { ran: true, passes: drain.passes, embedded: drain.embedded, pending_remaining: drain.pendingRemaining, write_failed: drain.writeFailed }
      : { ran: false, passes: 0, embedded: 0, pending_remaining: null, write_failed: false },
    slices: summarizeSlices(stats),
  };
  try {
    writeSummary(deps.samsDb, summary);
  } catch (err) {
    samsDebug.warn('session-index-run', 'Run summary write failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  samsDebug.info('session-index-run', 'Background run finished', summary as unknown as Record<string, unknown>);
}

/**
 * Bind a run starter to one plugin instance. `plugin/index.ts` passes the BACKGROUND
 * provider; maintenance receives only the starter (D7).
 */
export function createSessionIndexRunner(deps: SessionIndexRunDeps): SessionIndexRunner {
  let current: Promise<void> | null = null;

  return {
    start(trigger) {
      if (deps.signal.aborted) return 'skipped_disposed';
      if (!deps.sessionDb) return 'skipped_no_session_db';
      // CP-040: fail closed — no project ID, no session indexing.
      if (!deps.projectId) return 'skipped_no_project_id';
      // S3: the V1/V2 pipeline has diverged; V1 reads are stale.
      if (deps.sessionPipeline?.status === 'v2-suspected') return 'skipped_v2_suspected';

      const lease: SingleFlightLease | null = tryAcquireSingleFlight('session-index-run', deps.dbPath, deps.owner);
      if (!lease) return 'background_running';

      const sessionDb = deps.sessionDb;
      const projectId = deps.projectId;
      const run = runSessionIndex(deps, sessionDb, projectId, trigger)
        .catch(err => {
          samsDebug.warn('session-index-run', 'Background run escaped its handler (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          lease.release();
          if (current === run) current = null;
        });
      current = run;
      return 'background_started';
    },
    async whenIdle() {
      while (current) await current;
    },
  };
}
