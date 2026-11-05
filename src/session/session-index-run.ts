/**
 * CP-stm-086 D12 (stage A: steps 2, 5 and 6) — the session-index background run.
 *
 * One run per `sams.db` per process, guarded by the realm registry (D14). In order:
 *
 *   1b. Maintenance-triggered runs (and cleanup-only runs) first delete the index rows of
 *      sessions gone from OpenCode or now in another project, in sliced transactions
 *      (audit S4; formerly maintenance Task 6, awaited and unsliced).
 *   2. Batch catch-up: fetch one page of candidates (audit S1: the fetch costs one index seek
 *      per project session, so it is not repeated per slice) and work through it in
 *      time-bounded transactions (~20 ms) with a yield between (D6), re-reading each candidate
 *      and its session's project by primary key inside the transaction that indexes it (A6).
 *      The tie-safe cursor (recheck N4, audit C1) never skips a same-millisecond message.
 *   5. Pending drain on the BACKGROUND embedding provider: waits for the drain mutex, loops
 *      until nothing is pending or a pass makes no progress; writes are sliced (N3).
 *   6. Run summary to `project_meta.session_index_last_run` and, for a full run, also to
 *      `session_index_last_full_run` (B3) — with debug logging off, the run's only durable record.
 *
 * Steps 1, 3 and 4 of the v0.7.5 design (sweep, verifier) are not built on v1 (CP-stm-086 v0.8.1
 * section 8.1); a restore's table re-creation runs at plugin startup (B1, `ensureIndexTables`), and
 * CP-059 reconciliation is retired (B4).
 *
 * Every write takes the lock with a short busy wait (audit S2, `core/short-busy.ts`); a busy
 * lock sleeps on a growing back-off - the thread stays free - and after ~2 minutes of waiting
 * the run ends `deferred_busy`, to be resumed by the next start or maintenance.
 *
 * Nothing awaits a run: the startup timer and maintenance Task 5 call the starter, which
 * returns at once (D7). The starter is bound to the background provider in `plugin/index.ts`
 * so `lifecycle/maintenance.ts` stays class-agnostic (CP-063 §7.2c census).
 */

import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { tryAcquireSingleFlight, singleFlightDetail, onSingleFlightRelease, type SingleFlightLease } from '../core/single-flight-registry.js';
import { isSqliteBusy, withShortBusyWait } from '../core/short-busy.js';
import {
  createBusyBackoff,
  createSliceController,
  SliceAbortedError,
  type BusyBackoff,
  type SliceController,
  type SliceStats,
} from './background-slice.js';
import {
  cleanupOrphanedSessionIndexSliced,
  drainPendingSessionEmbeddings,
  fetchSessionBatchPage,
  indexSessionPageSync,
  type OrphanCleanupResult,
  type OversizedMessageRead,
  type PendingDrainResult,
  type SessionBatchPage,
} from './session-embeddings.js';
import { classifyIndexedSessionsSliced, type ClassificationResult } from './session-classification.js';
import { resumeEmbeddingDrains } from '../lifecycle/embedding-recovery.js';
import type { SessionOwnership } from './session-directory.js';

export const SESSION_INDEX_LAST_RUN_KEY = 'session_index_last_run';

/**
 * CP-stm-086 B3: the last FULL run's summary. Written only by full runs, in the same statement as
 * `session_index_last_run`, so a cleanup-only run - in this window or another - never replaces
 * it, and a full run's failure stays visible until a later full run records its own outcome.
 */
export const SESSION_INDEX_LAST_FULL_RUN_KEY = 'session_index_last_full_run';

/** Oversized reads listed individually in a run summary; all are counted (audit round). */
export const SESSION_INDEX_OVERSIZED_READS_LISTED = 200;

/**
 * Candidates fetched per page (audit S1). The fetch costs about the same at any LIMIT (one seek
 * per project session plus a sort), so a page is large and worked through across slices.
 */
export const SESSION_INDEX_RUN_PAGE_SIZE = 512;

export type SessionIndexRunTrigger = 'startup' | 'maintenance' | 'on_demand';

export type SessionIndexRunStart =
  | 'background_started'
  | 'background_running'
  | 'skipped_no_session_scope'
  | 'skipped_no_session_db'
  | 'skipped_v2_suspected'
  | 'skipped_disposed';

export type SessionIndexRunSteps = 'full' | 'cleanup_only' | 'pending_only';

export interface SessionIndexRunStartOptions {
  /** Maintenance Task 6 when Task 5 deferred session work: only the orphan cleanup (audit S4). */
  cleanupOnly?: boolean;
  /** Recovery only: no classification, cleanup, catch-up or completed-row reindex. */
  pendingOnly?: boolean;
}

export interface SessionIndexRunSummary {
  stage: 'A';
  trigger: SessionIndexRunTrigger;
  steps: SessionIndexRunSteps;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  /** `deferred_busy`: the write lock stayed busy past the back-off (audit S2). */
  outcome: 'complete' | 'error' | 'deferred_busy';
  error?: string;
  /** Orphan cleanup (audit S4); runs on maintenance-triggered and cleanup-only runs. */
  cleanup: { ran: boolean; orphan_sessions: number; deleted_rows: number; deleted_sessions: number };
  /**
   * CP-stm-094 E3: classification of indexed sessions without a catalog row (and re-examination
   * of this store's withheld rows when the tenure evidence changed). Progress, not ownership.
   */
  classification: {
    ran: boolean; examined: number; admitted: number; withheld: number; source_absent: number;
    reexamined: number; pending_sessions: number | null; state: string | null;
  };
  batch: {
    /** Write transactions (slices) of the catch-up. */
    slices: number;
    /** Candidate fetches (pages), and their cost (audit S1). */
    fetches: number;
    fetch_ms_max: number;
    fetch_ms_total: number;
    fetched: number;
    consumed: number;
    processed: number;
    fts_rows_written: number;
    /** Candidates gone when re-read. */
    skipped: number;
    /** CP-stm-094 E: candidates whose session is not admitted here (directory/tenure/source). */
    withheld: number;
    /** CP-stm-094 E3.4: contradictory foreign content for an established own session, refused. */
    refused: number;
    /** Consumed messages whose role is neither user nor assistant (audit C4; D2's premise). */
    other_roles: number;
    /** Consumed candidates already indexed at their position, skipped unread (Fresh v0.6 V1). */
    already_indexed: number;
    /**
     * Message rows over 1 MiB whose role and marker were read (audit round): each read's
     * size and duration, up to SESSION_INDEX_OVERSIZED_READS_LISTED, then counted only.
     * The remaining stage-A cost; bounded only by row size until stage B's reader Worker.
     */
    oversized_reads: OversizedMessageRead[];
    oversized_count: number;
    oversized_ms_max: number;
    oversized_ms_total: number;
  };
  /** `claims_stranded`: claims left `in_progress` because releasing them failed (GPT audit 3). */
  drain: {
    ran: boolean; passes: number; embedded: number; pending_remaining: number | null; write_failed: boolean;
    claims_stranded: number;
  };
  /** Writes deferred on a busy write lock (audit S2). */
  busy: { deferrals: number; waited_ms: number };
  slices: { count: number; longest_ms: number; over_50ms: number; work_ms: number; rest_ms: number };
}

export interface SessionIndexRunDeps {
  samsDb: Database;
  sessionDb: Database | null;
  /** The project's `sams.db` path — the registry key. */
  dbPath: string;
  /**
   * CP-stm-094 E: this project's session ownership (start directory, actual store, recorded
   * tenure). Fail-closed when absent or when the store is unknown: no session indexing.
   */
  ownership: SessionOwnership | null;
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
  /** Candidates per page (default SESSION_INDEX_RUN_PAGE_SIZE). */
  batchSize?: number;
  busyBackoff?: { initialMs?: number; maxMs?: number; maxTotalMs?: number };
}

export interface SessionIndexRunner {
  /** Start a run unless one is running for this database. Never awaits the run. */
  start(trigger: SessionIndexRunTrigger, options?: SessionIndexRunStartOptions): SessionIndexRunStart;
  /** Await this runner's pending-only pass under the SAME project/process single-flight key. */
  resumePending(): Promise<number>;
  /** Resolves when this instance's current run (if any) has finished. For tests and shutdown diagnostics. */
  whenIdle(): Promise<void>;
}

export type SessionIndexRunStarter = (
  trigger: SessionIndexRunTrigger,
  options?: SessionIndexRunStartOptions,
) => SessionIndexRunStart;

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
  const json = JSON.stringify(summary);
  // Audit S2: a short wait for the lock; the caller retries on busy. B3: a full run writes both
  // keys in ONE statement, so they never disagree about it; a cleanup-only run writes only the first.
  withShortBusyWait(samsDb, () => (summary.steps === 'full'
    ? samsDb.query<void, [string, string, string, string]>(`
      INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now')), (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at
    `).run(SESSION_INDEX_LAST_RUN_KEY, json, SESSION_INDEX_LAST_FULL_RUN_KEY, json)
    : samsDb.query<void, [string, string]>(`
      INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at
    `).run(SESSION_INDEX_LAST_RUN_KEY, json)));
}

/** The run's back-off is spent: stop and leave the rest to the next trigger. */
class BusyGaveUp extends Error {
  constructor() {
    super('write lock busy: deferred to the next run');
    this.name = 'BusyGaveUp';
  }
}

async function runSessionIndex(
  deps: SessionIndexRunDeps,
  sessionDb: Database | null,
  ownership: SessionOwnership | null,
  trigger: SessionIndexRunTrigger,
  steps: SessionIndexRunSteps,
): Promise<number> {
  const startedAt = new Date();
  const t0 = performance.now();
  const slicer: SliceController = createSliceController({ signal: deps.signal, ...deps.sliceOptions });
  const backoff: BusyBackoff = createBusyBackoff(slicer, deps.busyBackoff);
  const batch: SessionIndexRunSummary['batch'] = {
    slices: 0, fetches: 0, fetch_ms_max: 0, fetch_ms_total: 0, fetched: 0, consumed: 0,
    processed: 0, fts_rows_written: 0, skipped: 0, withheld: 0, refused: 0, other_roles: 0, already_indexed: 0,
    oversized_reads: [], oversized_count: 0, oversized_ms_max: 0, oversized_ms_total: 0,
  };
  const onOversizedRead = (read: OversizedMessageRead): void => {
    batch.oversized_count++;
    batch.oversized_ms_max = Math.max(batch.oversized_ms_max, read.ms);
    batch.oversized_ms_total = round(batch.oversized_ms_total + read.ms);
    if (batch.oversized_reads.length < SESSION_INDEX_OVERSIZED_READS_LISTED) batch.oversized_reads.push(read);
  };
  let cleanup: OrphanCleanupResult | null = null;
  let classification: ClassificationResult | null = null;
  let drain: PendingDrainResult | null = null;
  let error: string | undefined;
  let deferredBusy = false;

  try {
    // Start on a fresh slice: the caller's own synchronous work does not count against it.
    await slicer.yield();

    // ── Step 1b (audit S4): orphan cleanup, on maintenance and cleanup-only runs ──
    if (steps === 'cleanup_only' || steps === 'full' && trigger === 'maintenance') {
      if (!sessionDb || !ownership) throw new Error('session cleanup requires its producing store and ownership');
      cleanup = await cleanupOrphanedSessionIndexSliced({
        sessionDb,
        samsDb: deps.samsDb,
        vecAvailable: deps.vecAvailable,
        // CP-stm-094 E5: absence counts only for sessions this store produced.
        sourceKey: ownership.sourceKey,
        slicer,
        backoff,
      });
      if (cleanup.busyGaveUp) throw new BusyGaveUp();
      await slicer.maybeYield();
    }

    if (steps === 'full') {
      if (!sessionDb || !ownership) throw new Error('session catch-up requires its producing store and ownership');
      // ── Step 1c (CP-stm-094 E3): classify indexed sessions before the catch-up ──
      classification = await classifyIndexedSessionsSliced({ samsDb: deps.samsDb, sessionDb, ownership, slicer, backoff });
      if (classification.busyGaveUp) throw new BusyGaveUp();
      await slicer.maybeYield();

      // ── Step 2: batch catch-up, one page fetched and worked through across slices ──
      // Audit M-E1: with expected tenure evidence unreadable, nothing new can be decided; the
      // catch-up waits (cursor unchanged) and the run reports it rather than completing.
      const evidenceUnavailable = 'session tenure evidence unavailable: the catch-up is deferred and its cursor unchanged';
      let page: SessionBatchPage | null = null;
      for (;;) {
        if (ownership.evidence().federation === 'error') { error = evidenceUnavailable; break; }
        if (!page || page.next >= page.candidates.length) {
          page = fetchSessionBatchPage({
            sessionDb,
            samsDb: deps.samsDb,
            ownership,
            limit: deps.batchSize ?? SESSION_INDEX_RUN_PAGE_SIZE,
          });
          batch.fetches++;
          batch.fetched += page.candidates.length;
          batch.fetch_ms_total = round(batch.fetch_ms_total + page.fetchMs);
          batch.fetch_ms_max = Math.max(batch.fetch_ms_max, round(page.fetchMs));
          if (page.candidates.length === 0) break;
          // The fetch is its own slice when it spent the budget.
          await slicer.maybeYield();
        }
        const slice = indexSessionPageSync({
          sessionDb,
          samsDb: deps.samsDb,
          // Rows are queued 'pending' only when a provider and vec0 are present.
          embeddingProvider: deps.embeddingProvider,
          vecAvailable: deps.vecAvailable,
          ownership,
          page,
          slicer,
          shortBusyWait: true,
          onOversizedRead,
        });
        if (slice.busy) {
          if (!(await backoff.wait())) throw new BusyGaveUp();
          continue;
        }
        backoff.succeeded();
        if (slice.evidenceUnavailable && slice.consumed === 0) { error = evidenceUnavailable; break; }
        batch.slices++;
        batch.consumed += slice.consumed;
        batch.processed += slice.processed;
        batch.fts_rows_written += slice.ftsIndexed;
        batch.skipped += slice.skipped;
        batch.withheld += slice.withheld;
        batch.refused += slice.refused;
        batch.other_roles += slice.otherRoles;
        batch.already_indexed += slice.alreadyIndexed;
        await slicer.yield();
      }

    }
    // ── Step 5: pending drain on the background provider ──
    if (steps !== 'cleanup_only' && deps.embeddingProvider && deps.vecAvailable) {
      drain = await drainPendingSessionEmbeddings({
        samsDb: deps.samsDb,
        embeddingProvider: deps.embeddingProvider,
        slicer,
        backoff,
      });
      if (drain.busyGaveUp) deferredBusy = true;
    }
  } catch (err) {
    if (err instanceof SliceAbortedError || deps.signal.aborted) {
      // Disposal: stop quietly. The database may already be closed; record nothing.
      samsDebug.debug('session-index-run', 'Background run aborted by disposal', { trigger });
      return 0;
    }
    if (err instanceof BusyGaveUp) {
      deferredBusy = true;
    } else {
      error = err instanceof Error ? err.message : String(err);
      samsDebug.warn('session-index-run', 'Background run failed (non-fatal)', { trigger, error });
    }
  }

  // GPT audit (2): a run disposed on a path that did not throw (e.g. an embedding call that
  // came back after disposal) still records nothing: the database may be closing.
  if (deps.signal.aborted) {
    samsDebug.debug('session-index-run', 'Background run ended after disposal; no summary', { trigger });
    return 0;
  }

  // ── Step 6: run summary ──
  const stats = slicer.finish();
  const summary: SessionIndexRunSummary = {
    stage: 'A',
    trigger,
    steps,
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    duration_ms: round(performance.now() - t0),
    outcome: error ? 'error' : deferredBusy ? 'deferred_busy' : 'complete',
    ...(error ? { error } : {}),
    cleanup: cleanup
      ? { ran: true, orphan_sessions: cleanup.orphanSessions, deleted_rows: cleanup.deletedRows, deleted_sessions: cleanup.deletedSessions }
      : { ran: false, orphan_sessions: 0, deleted_rows: 0, deleted_sessions: 0 },
    classification: classification
      ? {
        ran: true, examined: classification.examined, admitted: classification.admitted,
        withheld: classification.withheld, source_absent: classification.sourceAbsent,
        reexamined: classification.reexamined,
        pending_sessions: classification.progress?.pending_sessions ?? null,
        state: classification.progress?.state ?? null,
      }
      : { ran: false, examined: 0, admitted: 0, withheld: 0, source_absent: 0, reexamined: 0, pending_sessions: null, state: null },
    batch,
    drain: drain
      ? {
        ran: true, passes: drain.passes, embedded: drain.embedded, pending_remaining: drain.pendingRemaining,
        write_failed: drain.writeFailed, claims_stranded: drain.claimsStranded,
      }
      : { ran: false, passes: 0, embedded: 0, pending_remaining: null, write_failed: false, claims_stranded: 0 },
    busy: { deferrals: backoff.deferrals, waited_ms: round(backoff.waitedMs) },
    slices: summarizeSlices(stats),
  };
  // The summary write defers on a busy lock too: a few short retries, then give up.
  const sleep = deps.sliceOptions?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    // GPT audit (2): a gate after every await - here, the retry sleep.
    if (deps.signal.aborted) return 0;
    try {
      writeSummary(deps.samsDb, summary);
      break;
    } catch (err) {
      if (isSqliteBusy(err) && attempt < 4 && !deps.signal.aborted) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      samsDebug.warn('session-index-run', 'Run summary write failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }
  samsDebug.info('session-index-run', 'Background run finished', summary as unknown as Record<string, unknown>);
  // CP-086 owner C8, F1: an admission makes existing rows part of the per-space session families without any change to
  // the rows themselves, so no nudge sees it; the recovery runtime counts and sweeps fully instead.
  if ((classification?.admitted ?? 0) > 0) {
    try { void resumeEmbeddingDrains(deps.samsDb, 'maintenance')?.catch(() => { /* the runtime logs */ }); } catch { /* none bound */ }
  }
  return drain?.embedded ?? 0;
}

/**
 * Bind a run starter to one plugin instance. `plugin/index.ts` passes the BACKGROUND
 * provider; maintenance receives only the starter (D7).
 */
export function createSessionIndexRunner(deps: SessionIndexRunDeps): SessionIndexRunner {
  let current: Promise<number> | null = null;
  /** Clears this instance's waiting startup demand (M1), when one is recorded. */
  let startupDemand: (() => void) | null = null;

  /**
   * CP-stm-106 G1 M1: a window's startup run owes classification, offline catch-up and cleanup. When the
   * project's key is held by a run that is not a full run (for example any instance's pending-only recovery
   * drain, which does none of that), record the demand and start the startup run once the key is released.
   * A full run already in flight does that work, so it records nothing (no duplicate). A holder that declared
   * nothing is treated as not full. Single flight is kept: the retry acquires the key normally and records the
   * demand again if another non-full run took it first. Disposal drops the demand.
   */
  function recordStartupDemand(): void {
    if (startupDemand) return;
    const holder = singleFlightDetail('session-index-run', deps.dbPath);
    if (holder === null || holder === 'full') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      clear();
      if (timer) clearTimeout(timer);
    };
    const unsubscribe = onSingleFlightRelease('session-index-run', deps.dbPath, () => {
      clear();
      // Not inside the releasing run's own completion: start on the next turn, if this instance is still live.
      timer = setTimeout(() => {
        timer = null;
        deps.signal.removeEventListener('abort', onAbort);
        if (deps.signal.aborted) return;
        const started = start('startup');
        samsDebug.info('session-index-run', 'Deferred startup run', { started });
      }, 0);
    });
    function clear(): void {
      unsubscribe();
      if (startupDemand === clear) startupDemand = null;
    }
    deps.signal.addEventListener('abort', onAbort, { once: true });
    startupDemand = clear;
    samsDebug.info('session-index-run', 'Startup run waits for the key held by a non-full run', { holder: holder ?? 'undeclared' });
  }

  function start(trigger: SessionIndexRunTrigger, options?: SessionIndexRunStartOptions): SessionIndexRunStart {
      if (deps.signal.aborted) return 'skipped_disposed';
      // Pending-only uses already-saved text and the claim's own directory certificate, not
      // the producing store. Full indexing/cleanup retain their existing scope/liveness gates.
      if (!options?.pendingOnly) {
        if (!deps.sessionDb) return 'skipped_no_session_db';
        if (!deps.ownership?.currentKey || !deps.ownership.sourceKey) return 'skipped_no_session_scope';
        if (deps.sessionPipeline?.status === 'v2-suspected') return 'skipped_v2_suspected';
      }

      const steps: SessionIndexRunSteps = options?.pendingOnly ? 'pending_only' : options?.cleanupOnly ? 'cleanup_only' : 'full';
      const lease: SingleFlightLease | null = tryAcquireSingleFlight('session-index-run', deps.dbPath, deps.owner, steps);
      if (!lease) {
        if (trigger === 'startup' && steps === 'full') recordStartupDemand();
        return 'background_running';
      }

      const sessionDb = deps.sessionDb;
      const ownership = deps.ownership;
      const run = runSessionIndex(deps, sessionDb, ownership, trigger, steps)
        .catch(err => {
          samsDebug.warn('session-index-run', 'Background run escaped its handler (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
          return 0;
        })
        .finally(() => {
          lease.release();
          if (current === run) current = null;
        });
      current = run;
      return 'background_started';
  }
  return {
    start,
    async resumePending() {
      const started = start('on_demand', { pendingOnly: true });
      // A competing startup/maintenance run owns the project key. Report no progress, never
      // initiate a second classify/catch-up or bypass the registry with a direct drain call.
      return started === 'background_started' && current ? await current : 0;
    },
    async whenIdle() {
      while (current) await current;
    },
  };
}
