/** CP-stm-106: the opened project's recovery lifecycle, independent of the host adapter. */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import type { FileWatcher } from '../files/watcher.js';
import type { SessionIndexRunner } from '../session/session-index-contract.js';
import { EMBEDDING_BATCH_SIZE } from '../constants.js';
import { installProvenanceTriggers, missingProvenanceTriggers, provenanceTriggerDefinitions,
  INDEX_TABLES_RECREATED_KEY, VECTOR_PROVENANCE_MIGRATION_VERSION } from '../core/schema.js';
import { clearVectorFamilyProvenance, VECTOR_SOURCES } from '../embedding/vector-family.js';
import { installCoverageLogTriggers } from '../embedding/vector-coverage.js';
import { canStoreInto, QWEN3_8B_SPACE, vectorProvenanceAvailable } from '../embedding/vector-space.js';
import { spaceHealth, subscribeSpaceHealth } from '../embedding/space-health.js';
import { spaceRecoveryRetryAt } from '../embedding/space-query.js';
import { embedPendingChunks } from '../session/session-embeddings.js';
import { createSliceController } from '../session/background-slice.js';
import { samsDebug } from '../core/debug.js';
import { tryAcquireSingleFlight } from '../core/single-flight-registry.js';
import { GpuRecoveryPump, getEmbeddingAvailability, onEmbeddingAvailabilityChange, type GpuRecoveryPumpOptions } from '../core/embedding-health.js';
import { loadGpuRecoverySnapshot } from '../embedding/broker/failure-record.js';
import { auditVectorCurrency, runVectorCurrencyJob } from './vector-currency.js';
import { backfillStateEntryEmbeddings, reconcileStateEntryEmbeddingStatus } from './state-entry-backfill.js';
import { createEmbeddingDrainResumer, RESUME_NO_PROGRESS_LIMIT, type EmbeddingDrainResult } from './embedding-drains.js';
import { createFamilyWorkTracker, defaultSpaceProviderResolver, drainSpaceFamilies, FAMILY_BACKOFF_BASE_MS, maintainedFamilies, nextFamilyRetryAt,
  type SpaceProviderResolver } from './space-migration.js';
import { clearRebuiltSpaceFamilies, createSpaceSwitchSupervisor, sweepPieceSets, type SpaceSwitchEnvironment } from './space-switch.js';
import { spaceFamilySetForTable, VECTOR_CONSUMERS } from '../embedding/space-families.js';
import { bindEmbeddingRecovery, embeddingDrainWork, emptyEmbeddingWork, readParkedEmbeddingWork,
  writeParkedEmbeddingWork, type EmbeddingRecoveryRuntime, type EmbeddingResumeTrigger } from './embedding-recovery.js';

/** Definition check and withholding are one transaction; no concurrent reader sees repaired
 * triggers with unassessed meaning admitted. Persisted checking flags also survive disposal. */
export function prepareVectorRecoveryStartup(db: Database): void {
  db.transaction(() => {
    if (!vectorProvenanceAvailable(db)) return;
    const missing = missingProvenanceTriggers(db);
    const affected = new Set(missing.length ? installProvenanceTriggers(db) : []);
    installCoverageLogTriggers(db); // G-PERF: reuse of exact coverage only; not a currency event
    // CP106 never writes the old attribution table. After successful completion it
    // is empty; any later row is evidence of an older producer, including REPLACE.
    if (db.query("SELECT 1 FROM project_meta WHERE key='vector_job_completed_at'").get()) {
      for (const row of db.query<{ vec_table: string }, []>('SELECT DISTINCT vec_table FROM vector_attribution').all()) {
        if (Object.hasOwn(VECTOR_SOURCES, row.vec_table)) affected.add(row.vec_table);
      }
    }
    // An older B1 rebuild can reuse IDs without touching the new sidecars. Never
    // sample/admit stale permission for that rebuilt unit; queue its derived rows.
    const rebuild = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(INDEX_TABLES_RECREATED_KEY)?.value;
    const seen = db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='vector_reentry_rebuild_seen'").get()?.value;
    if (rebuild && rebuild !== seen) {
      let event: { at?: string; created?: string[]; dropped?: string[]; vector_tables_recreated?: string[] } | null = null;
      try { event = JSON.parse(rebuild); } catch { /* not a recorded rebuild */ }
      const migration = db.query<{ applied_at: string }, [number]>('SELECT applied_at FROM schema_migrations WHERE version=?')
        .get(VECTOR_PROVENANCE_MIGRATION_VERSION)?.applied_at;
      if (typeof event?.at === 'string' && migration
        && db.query<{ later: number }, [string, string]>('SELECT julianday(?) > julianday(?) AS later').get(event.at, migration)?.later) {
        const names = [...(Array.isArray(event.created) ? event.created : []), ...(Array.isArray(event.dropped) ? event.dropped : []),
          ...(Array.isArray(event.vector_tables_recreated) ? event.vector_tables_recreated : [])];
        for (const table of ['vec_project_files', 'vec_session_messages'] as const) {
          if (!names.includes(table) && !names.includes(VECTOR_SOURCES[table].table)) continue;
          clearVectorFamilyProvenance(db, table); affected.add(table);
        }
      }
      db.query(`INSERT INTO project_meta(key,value) VALUES ('vector_reentry_rebuild_seen',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`).run(rebuild);
    }
    // CP-stm-108 §2.5.1: the owning window clears per-space families whose source table was rebuilt (all roles).
    clearRebuiltSpaceFamilies(db);
    if (affected.size) db.query("DELETE FROM project_meta WHERE key='vector_job_completed_at'").run();
    for (const table of affected) {
      db.query(`INSERT INTO project_meta(key,value) VALUES (?,'true')
        ON CONFLICT(key) DO UPDATE SET value='true',modified_at=datetime('now')`).run(`vector_checking:${table}`);
    }
  })();
}

export interface EmbeddingRecoveryOptions {
  db: Database;
  /** Read-only/internal local aliases, for status and maintenance lookup only. */
  aliases?: Database[];
  dbPath: string;
  owner: string;
  provider: EmbeddingProvider | null;
  vecAvailable: boolean;
  signal: AbortSignal;
  watcher(): FileWatcher | null;
  sessionRunner: SessionIndexRunner;
  /** Clock-only seam: inference, schedule loading, eligibility and mirror stay real. */
  pumpClock?: Pick<GpuRecoveryPumpOptions, 'now' | 'random' | 'setTimer' | 'clearTimer'>;
  /** Optional awaited-host ownership; absent on the unchanged v1 lifecycle. */
  runOwned?: (kind: string, work: () => Promise<EmbeddingDrainResult>) => Promise<EmbeddingDrainResult>;
  schedule?: import('../host/v2/activation.js').Activation['schedule'];
  claim?: import('../host/v2/settlement.js').ClaimTracker;
  /** CP-stm-108: reconciliation, checks and commit run before and after each drain run. Absent: no switch work. */
  spaceSwitch?: SpaceSwitchEnvironment;
  /** Test seam: stream A's per-space providers. */
  spaceResolver?: SpaceProviderResolver;
  /** Test seam: target-fill calls per pass (default TARGET_FILL_CALLS_PER_PASS). */
  targetCallsPerPass?: number;
}
/** CP-stm-108 (owner P1b): target-fill embedding calls per recovery pass, shared by the consumers' target fills in order.
 * Measured on the real 8B (stream F G-REHEARSE), 64 calls of 32 texts took 4.5–4.8 min of state-model's piece-heavy
 * state fill and 2.9–3.9 min of another project's files and sessions fills, so a read family's catch-up (a retained
 * nomic row an edit changed, a new long entry's 8B pieces) waits at most about one such window behind a long target
 * fill, at a pass boundary's overhead each window. */
export const TARGET_FILL_CALLS_PER_PASS = 64;
export interface StartedEmbeddingRecovery extends EmbeddingRecoveryRuntime { start(): void }
const emptyResult = (interrupted = false): EmbeddingDrainResult => ({ progress: 0, passes: 0, parked: 0, interrupted });

export function createEmbeddingRecoveryRuntime(options: EmbeddingRecoveryOptions): StartedEmbeddingRecovery {
  const { db, provider } = options;
  const abort = new AbortController();
  const signal = abort.signal;
  let disposed = false;
  let running: Promise<EmbeddingDrainResult> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: unknown = null;
  let retryThrough = -1;
  let retryFiredAt: number | null = null;
  let retryNotBefore = 0;
  let outageDemand = false;
  let spaceBlocked = false;
  let pump: GpuRecoveryPump | null = null;
  let started = false;
  let reconciled = false;
  let parked = options.signal.aborted ? emptyEmbeddingWork() : readParkedEmbeddingWork(db);
  const live = () => !disposed && !signal.aborted && !options.signal.aborted;
  const work = () => live() && options.vecAvailable ? embeddingDrainWork(db, provider) : emptyEmbeddingWork();
  // CP-stm-108 §12.2: non-nomic families, counted only while their realm serves (providerForSpace). Nomic's parked
  // record and its recovery pump keep counting nomic's own work.
  const resolveSpace = options.spaceResolver ?? defaultSpaceProviderResolver(provider);
  const resolver: SpaceProviderResolver = spaceId => {
    const result = resolveSpace(spaceId);
    if (spaceId === QWEN3_8B_SPACE.spaceId) {
      outageDemand = !result.provider && (result.reason === 'gpu_recovering' || result.reason === 'gpu_needs_attention');
      spaceBlocked = !result.provider && !outageDemand;
    }
    return result;
  };
  const switcher = options.spaceSwitch && options.vecAvailable ? createSpaceSwitchSupervisor(db, options.spaceSwitch, resolver) : null;
  // A nudge-only run's advance (GPT audit F4): a target still filling or deferred, or an active family still catching up,
  // is recounted only once that could have changed (the supervisor's PendingSince), not on every message. A run whose
  // count turned full (signature changed, a family serving again) advances as a full run.
  const advanceSwitch = async () => { if (switcher && live()) {
    try { await switcher.advance(signal, { nudge: runTrigger === 'nudge' && !fullRun && served === requests }); } catch (error) { logError(error); }
  } };
  // CP-086 owner C8, F1: a nudge-triggered run counts and drains only rows changed since the last full count; any other
  // trigger, a runtime that has not counted fully yet, or a mark that no longer holds makes the run count and sweep
  // fully, and a run that counted fully stays full. A full request that coalesces into a run after its last count is
  // owed to a follow-up run (requests counts them; served is the count a full count began at).
  const tracker = createFamilyWorkTracker(db, resolver);
  let requests = 1, served = 0, fullRun = false, counted = false;
  let runTrigger: EmbeddingResumeTrigger = 'startup';
  const familyWork = () => {
    if (!live() || !options.vecAvailable) return 0;
    if (!fullRun && served === requests) { const n = tracker.incremental(); if (n !== null) { counted = true; return n; } }
    fullRun = true; served = requests;
    const n = tracker.full();
    if (tracker.hasFullCount()) counted = true;
    return n;
  };
  /** The rows a nudge-triggered pass drains for `consumer` (undefined: a full run sweeps). */
  const familyRows = (consumer: (typeof VECTOR_CONSUMERS)[number], roles: readonly ('active' | 'target' | 'retained')[]) =>
    fullRun ? undefined : tracker.rows(consumer, roles);
  // C8 F1 terms 1-2: on a nudge, nomic's work is the pending rows the tracker found in the log (state entries a switched
  // write re-queued, a message's session rows), counted by primary key with embeddingDrainWork's predicates and gates,
  // not by embeddingDrainWork's whole-table counts. They drain through the existing forms: the state backfill (its
  // pending claim; there is no by-id state form) and embedPendingChunks by row id (the legacy real-time session form).
  const nomicNudge = (consumer: 'state' | 'sessions'): readonly number[] => {
    const rows = tracker.nomic()?.[consumer] ?? [];
    if (!rows.length || !provider || !live() || !options.vecAvailable) return [];
    return canStoreInto(db, consumer === 'state' ? 'vec_state_entries' : 'vec_session_messages', provider.embeddingMode ?? 'gpu').allowed ? rows : [];
  };
  const eligibleWork = () => {
    const families = familyWork(); // decides the run's mode first
    return (fullRun ? work().total : nomicNudge('state').length + nomicNudge('sessions').length) + families;
  };
  const available = () => getEmbeddingAvailability().available;
  const logError = (error: unknown) => samsDebug.warn('embedding-recovery', 'Embedding continuation deferred', {
    error: error instanceof Error ? error.message : String(error),
  });
  const yieldTurn = () => new Promise<void>(resolve => setTimeout(resolve, 50));
  function recordParked(): void {
    // Lock contention must not prevent the drains themselves from making progress. A failed
    // persistence is logged; local status still reports this process's assessed parked count.
    try { writeParkedEmbeddingWork(db, parked); } catch (error) { logError(error); }
  }

  async function auditCheckingTables(): Promise<void> {
    // Definitions, rather than the original three-table tuple, also cover a compiled enrolled
    // BLOB family's invalidation. Absent source families are never flagged by the installer.
    for (const table of new Set(provenanceTriggerDefinitions().map(trigger => trigger.table))) {
      if (!live()) return;
      if (db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?')
        .get(`vector_checking:${table}`)?.value !== 'true') continue;
      // CP-stm-108: a withheld state family's piece sets are checked against current content before its leads.
      const set = spaceFamilySetForTable(table);
      if (set?.pieces && set.lead === table) sweepPieceSets(db, set);
      await auditVectorCurrency(db, table, { signal });
      if (!live()) return;
    }
  }
  /** The old startup state progress loop, now shared by startup, availability and due work. */
  async function states(): Promise<number> {
    if (!provider || !live()) return 0;
    let total = 0;
    for (let batch = 0; batch < 200 && live(); batch++) {
      const embedded = await backfillStateEntryEmbeddings(db, provider, EMBEDDING_BATCH_SIZE, {
        signal, ...(options.claim ? { claim: options.claim } : {}),
      });
      if (!live()) return total;
      total += embedded;
      if (embedded === 0) break;
      await yieldTurn();
    }
    return total;
  }
  async function job(): Promise<number> {
    if (!provider || !live()) return 0;
    const result = await runVectorCurrencyJob(db, provider, { signal });
    if (!live()) return 0;
    return result.refreshed + result.checkedCohorts;
  }
  const resumer = createEmbeddingDrainResumer({
    signal, available, eligibleWork,
    state: async () => fullRun || nomicNudge('state').length ? await states() : 0,
    // CP-stm-108: the non-nomic families searches read (active, retained) catch up after nomic's drains and before any
    // target fills. A consumer's error is logged and the next consumer still runs.
    families: async () => {
      if (!live() || !provider || !options.vecAvailable) return 0;
      let embedded = 0, resolved = 0;
      for (const consumer of VECTOR_CONSUMERS) {
        const rowIds = familyRows(consumer, ['active', 'retained']);
        if (rowIds && !rowIds.length) continue;
        try {
          const out = await drainSpaceFamilies(db, provider, { owner: options.owner, signal, resolver, consumers: [consumer],
            roles: ['active', 'retained'], ...(rowIds ? { rowIds } : {}) });
          embedded += out.embedded; resolved += out.refused;
        } catch (error) { if (live()) logError(error); }
        if (!live()) break;
      }
      return { embedded, resolved };
    },
    // CP-stm-108 §2.5.3/§2.5.4: target fills last, one consumer at a time in the fill order, each followed by the check
    // and commit, so a completed target switches without waiting for another consumer's fill (ISC 14143). The pass's
    // target calls share one budget: when it is spent the pass ends and the next starts at once, read families first, so
    // a long fill (state-model's files, hours) no longer holds their catch-up until it completes (owner P1b).
    targets: async () => {
      if (!live() || !provider || !options.vecAvailable) return 0;
      const budget = options.targetCallsPerPass ?? TARGET_FILL_CALLS_PER_PASS;
      let embedded = 0, resolved = 0, calls = 0;
      for (const consumer of VECTOR_CONSUMERS) {
        const rowIds = familyRows(consumer, ['target']);
        try {
          if (!rowIds || rowIds.length) {
            const out = await drainSpaceFamilies(db, provider, { owner: options.owner, signal, resolver, consumers: [consumer],
              roles: ['target'], maxCalls: budget - calls, ...(rowIds ? { rowIds } : {}) });
            embedded += out.embedded; resolved += out.refused; calls += out.calls;
          }
        } catch (error) { if (live()) logError(error); }
        if (!live()) break;
        await advanceSwitch();
        if (!live() || calls >= budget) break;
      }
      return { embedded, resolved };
    },
    // C8 F1 term 2: a nudge pass skips nomic's files step and the currency job. A session message or state write
    // creates no nomic file work. Its new vectors create no currency-job work; a replaced message can re-arm a parked
    // legacy cohort, the fifth accepted gap in space-migration.ts's nudge section. The file watcher's pump, open,
    // recovery and maintenance still run both steps fully (any non-nudge trigger, and any run a full count upgraded).
    files: async () => live() && fullRun ? await (options.watcher()?.resumePendingEmbeddings() ?? Promise.resolve(0)) : 0,
    sessions: async () => {
      if (!live()) return 0;
      if (fullRun) return await options.sessionRunner.resumePending();
      const rowIds = nomicNudge('sessions');
      // The runtime's cancellation, as the runner's drain carries it: the slice controller stops the drain after a mutex
      // wait and after inference, and the gate before each pass, so a disposal during either reaches no database.
      return rowIds.length && provider ? await embedPendingChunks(db, provider, rowIds.length, createSliceController({ signal }),
        { rowIds: [...rowIds], eligible: live }) : 0;
    },
    job: async () => fullRun ? await job() : 0,
    yieldTurn, onError: logError,
    onRevisit: () => { if (live()) { parked = emptyEmbeddingWork(); recordParked(); } },
    onParked: () => { if (live()) { parked = work(); recordParked(); } },
  });

  function refreshPump(): void {
    if (!started || !live()) return;
    if (pump) { pump.refresh(); return; }
    // Linux R qualification can defer construction of the real facade until an ordinary
    // call. Bind when that call/event reveals its directory too, not only at plugin start.
    const directory = provider?.brokerRuntimeDirectory;
    if (!directory || (provider?.embeddingMode ?? 'gpu') !== 'gpu') return;
    pump = new GpuRecoveryPump({ ...options.pumpClock, mode: 'gpu',
      readSchedule: () => loadGpuRecoverySnapshot(directory),
      eligibleWork: () => work().total,
      registerIncident: () => provider?.registerGpuRecoveryEpisode?.(),
      resumeEmbeddingDrains: () => runtime.resume('due'),
    });
    pump.start();
  }

  const retryNow = () => (options.pumpClock?.now ?? Date.now)();
  function cancelRetry(): void {
    if (retryTimer === null) return;
    (options.pumpClock?.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>)))(retryTimer);
    retryTimer = null;
  }
  /** One deadline for 8B row backoff and an 8B-only outage. No polling or new drain path. A due request that cannot
   * admit an unchanged old row/deadline is counted once; a run that cannot count keeps its deadline, with the existing
   * 30-second backoff between failed wakes rather than a zero-delay loop. No retry while nothing is due. */
  function refreshRetry(): void {
    cancelRetry();
    if (!live() || running || !provider || !options.vecAvailable) return;
    try {
      // No pass is running here, and resume cancels the timer before taking claims: an expiry cannot wake this
      // runtime's own live drain. It revisits claims left by another window or an interrupted earlier pass.
      const families = maintainedFamilies(db).filter(f => f.set.space.spaceId === QWEN3_8B_SPACE.spaceId);
      if (!families.length || spaceBlocked || spaceHealth(QWEN3_8B_SPACE.spaceId).state === 'unservable') return;
      const tables = families.flatMap(f => f.set.pieces ? [f.set.lead, f.set.pieces] : [f.set.lead]);
      const rowAt = nextFamilyRetryAt(db, tables, retryThrough);
      const outageAt = spaceRecoveryRetryAt(provider, QWEN3_8B_SPACE.spaceId, retryNow());
      // An outage with unreadable records does not authorize row retries before its recovery gate admits them.
      if (outageDemand && outageAt === null) return;
      const at = rowAt === null ? (outageDemand ? outageAt : null) : Math.max(rowAt, outageAt ?? 0);
      if (at === null || at <= retryThrough) return;
      const set = options.pumpClock?.setTimer ?? ((cb: () => void, delay: number) => setTimeout(cb, delay));
      retryTimer = set(() => {
        retryTimer = null;
        if (!live()) return;
        retryFiredAt = retryNow();
        void runtime.resume('due').catch(logError);
      }, Math.max(0, at - retryNow(), retryNotBefore - retryNow()));
      (retryTimer as { unref?: () => void }).unref?.();
    } catch (error) { logError(error); }
  }

  const runtime: StartedEmbeddingRecovery = {
    start() {
      if (started || !live()) return;
      started = true;
      // Broker-only: the in-process rollback provider's terminal state remains absorbing.
      refreshPump();
      timer = setTimeout(() => {
        timer = null;
        if (live()) void runtime.resume('startup').catch(logError);
      }, 200);
      timer.unref?.();
    },
    resume(trigger: EmbeddingResumeTrigger = 'maintenance') {
      if (!live()) return Promise.resolve(emptyResult(true));
      cancelRetry();
      if (trigger !== 'nudge') requests++;
      if (running) return running;
      fullRun = false; counted = false; runTrigger = trigger;
      const drain = async () => {
        if (!live()) return emptyResult(true);
        // Existing process registry, one additional work kind. No cross-process job lease.
        let lease = tryAcquireSingleFlight('embedding-drains', options.dbPath, options.owner);
        let busyPasses = 0;
        while (!lease && live() && busyPasses < RESUME_NO_PROGRESS_LIMIT) {
          busyPasses++;
          if (busyPasses === RESUME_NO_PROGRESS_LIMIT) break;
          await new Promise<void>(resolve => setTimeout(resolve, 250));
          if (live()) lease = tryAcquireSingleFlight('embedding-drains', options.dbPath, options.owner);
        }
        if (!live()) { lease?.release(); return emptyResult(true); }
        if (!lease) {
          // Five busy/no-progress passes are honestly parked, not silently treated as completion.
          parked = work(); recordParked();
          return { progress: 0, passes: busyPasses, parked: parked.total, interrupted: false };
        }
        try {
          if (!reconciled && provider && options.vecAvailable) {
            reconcileStateEntryEmbeddingStatus(db, 'startup'); reconciled = true;
          }
          await auditCheckingTables();
          if (!live()) return emptyResult(true);
          await advanceSwitch(); // reconcile at every open and resume: purge, retarget, park
          const result = await resumer.resume();
          if (!live()) return { ...result, interrupted: true };
          await advanceSwitch(); // a target whose coverage completed is checked and committed
          if (!live()) return { ...result, interrupted: true };
          // An empty fresh project still owes the one-time audit/completion, without model load (full runs only, term 2).
          if (result.passes === 0 && fullRun && provider && options.vecAvailable) await job();
          if (!live()) return { ...result, interrupted: true };
          return result;
        } finally { lease.release(); }
      };
      const active = (options.runOwned ? options.runOwned('embedding-recovery', drain) : Promise.resolve().then(drain)).catch(error => {
        if (live()) logError(error);
        return emptyResult(!live());
      }).finally(() => {
        if (running === active) running = null;
        if (retryFiredAt !== null) {
          if (counted) {
            retryThrough = Math.max(retryThrough, retryFiredAt);
            retryFiredAt = null; retryNotBefore = 0;
          } else retryNotBefore = retryNow() + FAMILY_BACKOFF_BASE_MS;
        }
        refreshPump();
        refreshRetry();
        // A full request that arrived after this run's last count: run again (only a run that reached its counts, so a
        // run that could not take the lease or failed earlier does not loop; the next resume of any kind serves it).
        if (counted && served < requests && live()) {
          const task = () => { if (live()) void runtime.resume('maintenance').catch(logError); };
          const follow = options.schedule ? options.schedule('embedding-recovery-follow', 0, task) : setTimeout(task, 0);
          (follow as { unref?: () => void }).unref?.();
        }
      });
      running = active;
      return active;
    },
    status() {
      return { running: running !== null, eligible: work(),
        parked: live() ? { ...parked } : emptyEmbeddingWork() };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      abort.abort();
      if (timer !== null) { clearTimeout(timer); timer = null; }
      cancelRetry();
      pump?.dispose();
      unsubscribe();
      unsubscribeSpace();
      options.signal.removeEventListener('abort', onAbort);
      for (const unbind of unbinds) unbind();
    },
    async whenIdle() { while (running) await running; await pump?.whenIdle(); },
  };
  if (options.schedule) runtime.nudge = () => {
    if (!live()) return;
    const timer = options.schedule!('embedding-write-nudge', 0, () => {
      if (live()) void runtime.resume('nudge').catch(logError);
    });
    (timer as { unref?: () => void }).unref?.();
  };
  const unsubscribe = onEmbeddingAvailabilityChange(() => {
    if (!live()) return;
    refreshPump();
    if (available()) void runtime.resume('recovery').catch(logError);
  });
  const unsubscribeSpace = subscribeSpaceHealth(QWEN3_8B_SPACE.spaceId, () => {
    if (!live()) return;
    if (spaceHealth(QWEN3_8B_SPACE.spaceId).state === 'ready' && outageDemand) void runtime.resume('recovery').catch(logError);
    else refreshRetry();
  });
  const unbinds = [db, ...(options.aliases ?? [])].map(alias => bindEmbeddingRecovery(alias, runtime));
  const onAbort = () => runtime.dispose();
  if (options.signal.aborted) runtime.dispose();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  return runtime;
}
