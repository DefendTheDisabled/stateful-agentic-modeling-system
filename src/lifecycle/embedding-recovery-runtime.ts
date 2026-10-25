/** CP-stm-106: the opened project's recovery lifecycle, independent of the host adapter. */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import type { FileWatcher } from '../files/watcher.js';
import type { SessionIndexRunner } from '../session/session-index-run.js';
import { EMBEDDING_BATCH_SIZE } from '../constants.js';
import { installProvenanceTriggers, missingProvenanceTriggers, provenanceTriggerDefinitions } from '../core/schema.js';
import { samsDebug } from '../core/debug.js';
import { tryAcquireSingleFlight } from '../core/single-flight-registry.js';
import { GpuRecoveryPump, getEmbeddingAvailability, onEmbeddingAvailabilityChange, type GpuRecoveryPumpOptions } from '../core/embedding-health.js';
import { loadGpuRecoverySnapshot } from '../embedding/broker/failure-record.js';
import { auditVectorCurrency, runVectorCurrencyJob } from './vector-currency.js';
import { backfillStateEntryEmbeddings, reconcileStateEntryEmbeddingStatus } from './state-entry-backfill.js';
import { createEmbeddingDrainResumer, RESUME_NO_PROGRESS_LIMIT, type EmbeddingDrainResult } from './embedding-drains.js';
import { bindEmbeddingRecovery, embeddingDrainWork, emptyEmbeddingWork, readParkedEmbeddingWork,
  writeParkedEmbeddingWork, type EmbeddingRecoveryRuntime, type EmbeddingResumeTrigger } from './embedding-recovery.js';

/** Definition check and withholding are one transaction; no concurrent reader sees repaired
 * triggers with unassessed meaning admitted. Persisted checking flags also survive disposal. */
export function prepareVectorRecoveryStartup(db: Database): void {
  db.transaction(() => {
    const missing = missingProvenanceTriggers(db);
    if (!missing.length) return;
    const affected = installProvenanceTriggers(db);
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
}
export interface StartedEmbeddingRecovery extends EmbeddingRecoveryRuntime { start(): void }
const emptyResult = (interrupted = false): EmbeddingDrainResult => ({ progress: 0, passes: 0, parked: 0, interrupted });

export function createEmbeddingRecoveryRuntime(options: EmbeddingRecoveryOptions): StartedEmbeddingRecovery {
  const { db, provider } = options;
  const abort = new AbortController();
  const signal = abort.signal;
  let disposed = false;
  let running: Promise<EmbeddingDrainResult> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pump: GpuRecoveryPump | null = null;
  let started = false;
  let reconciled = false;
  let parked = options.signal.aborted ? emptyEmbeddingWork() : readParkedEmbeddingWork(db);
  const live = () => !disposed && !signal.aborted && !options.signal.aborted;
  const work = () => live() && options.vecAvailable ? embeddingDrainWork(db, provider) : emptyEmbeddingWork();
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
      await auditVectorCurrency(db, table, { signal });
      if (!live()) return;
    }
  }
  /** The old startup state progress loop, now shared by startup, availability and due work. */
  async function states(): Promise<number> {
    if (!provider || !live()) return 0;
    let total = 0;
    for (let batch = 0; batch < 200 && live(); batch++) {
      const embedded = await backfillStateEntryEmbeddings(db, provider, EMBEDDING_BATCH_SIZE, { signal });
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
    signal, available, eligibleWork: () => work().total,
    state: states,
    files: async () => live() ? await (options.watcher()?.resumePendingEmbeddings() ?? Promise.resolve(0)) : 0,
    sessions: async () => live() ? await options.sessionRunner.resumePending() : 0,
    job, yieldTurn, onError: logError,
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
    resume(_trigger: EmbeddingResumeTrigger = 'maintenance') {
      if (!live()) return Promise.resolve(emptyResult(true));
      if (running) return running;
      const active = Promise.resolve().then(async () => {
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
          const result = await resumer.resume();
          if (!live()) return { ...result, interrupted: true };
          // An empty fresh project still owes the one-time audit/completion, without model load.
          if (result.passes === 0 && provider && options.vecAvailable) await job();
          if (!live()) return { ...result, interrupted: true };
          return result;
        } finally { lease.release(); }
      }).catch(error => {
        if (live()) logError(error);
        return emptyResult(!live());
      }).finally(() => {
        if (running === active) running = null;
        refreshPump();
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
      pump?.dispose();
      unsubscribe();
      options.signal.removeEventListener('abort', onAbort);
      for (const unbind of unbinds) unbind();
    },
    async whenIdle() { while (running) await running; await pump?.whenIdle(); },
  };
  const unsubscribe = onEmbeddingAvailabilityChange(() => {
    if (!live()) return;
    refreshPump();
    if (available()) void runtime.resume('recovery').catch(logError);
  });
  const unbinds = [db, ...(options.aliases ?? [])].map(alias => bindEmbeddingRecovery(alias, runtime));
  const onAbort = () => runtime.dispose();
  if (options.signal.aborted) runtime.dispose();
  else options.signal.addEventListener('abort', onAbort, { once: true });
  return runtime;
}
