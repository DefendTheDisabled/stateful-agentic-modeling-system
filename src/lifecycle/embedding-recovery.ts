/** CP-stm-106: home-DB runtime adapter; maintenance/status need no plugin import. */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { canStoreInto, spaceFromAttribution } from '../embedding/vector-space.js';
import { vectorCurrencyJobWork } from './vector-currency.js';
import type { EmbeddingDrainResult } from './embedding-drains.js';
import { claimablePendingFileCount } from '../core/file-layout-schema.js';

export const EMBEDDING_DRAINS_PARKED_KEY = 'embedding_drains_parked';
const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');
/** 'nudge': an inline producer's catch-up after a switched session message or state write (nudgeDrains). It counts and
 * drains only rows changed since the last full count (CP-086 owner C8, F1); every other trigger counts and sweeps fully. */
export type EmbeddingResumeTrigger = 'startup' | 'maintenance' | 'recovery' | 'due' | 'nudge';
export interface EmbeddingWorkCounts { entries: number; files: number; sessions: number; job: number; total: number }
export const emptyEmbeddingWork = (): EmbeddingWorkCounts => ({ entries: 0, files: 0, sessions: 0, job: 0, total: 0 });

/** Exactly the three claim predicates, with each table's pre-claim admission. No model loads. */
export function embeddingDrainWork(db: Database, provider: EmbeddingProvider | null): EmbeddingWorkCounts {
  const work = emptyEmbeddingWork();
  if (!provider) return work;
  const mode = provider.embeddingMode ?? 'gpu';
  const count = (sql: string) => db.query<{ n: number }, []>(sql).get()?.n ?? 0;
  if (canStoreInto(db, 'vec_state_entries', mode).allowed) work.entries = count(`SELECT count(*) AS n
    FROM state_entries WHERE embedding_status='pending' AND invalid_at IS NULL AND type IN (${ACTIVE_TYPES})`);
  // Release item L (K-02): the files claim predicate, not every pending row (hidden manifests are never claimed).
  if (canStoreInto(db, 'vec_project_files', mode).allowed) work.files = claimablePendingFileCount(db);
  if (canStoreInto(db, 'vec_session_messages', mode).allowed) work.sessions = count(`SELECT count(*) AS n
    FROM session_message_embeddings WHERE embedding_status='pending'
      AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL)`);
  // Observed attribution is only a space coordinate for cohort work, never READY/availability proof.
  const space = spaceFromAttribution(provider.lastProducedAttribution, provider.dimensions, provider.modelId);
  work.job = vectorCurrencyJobWork(db, mode, space?.spaceId).eligible;
  work.total = work.entries + work.files + work.sessions + work.job;
  return work;
}

export interface EmbeddingRecoveryRuntime {
  resume(trigger?: EmbeddingResumeTrigger): Promise<EmbeddingDrainResult>;
  /** Optional host-owned, post-commit write nudge; absent on the unchanged v1 timer path. */
  nudge?(): void;
  status(): { running: boolean; parked: EmbeddingWorkCounts; eligible: EmbeddingWorkCounts };
  dispose(): void;
  whenIdle(): Promise<void>;
}
const runtimes = new WeakMap<Database, EmbeddingRecoveryRuntime>();
/** Bind all local aliases (including the status read connection); never binds a foreign database. */
export function bindEmbeddingRecovery(db: Database, runtime: EmbeddingRecoveryRuntime): () => void {
  runtimes.set(db, runtime);
  return () => { if (runtimes.get(db) === runtime) runtimes.delete(db); };
}
export function getEmbeddingRecovery(db: Database): EmbeddingRecoveryRuntime | null { return runtimes.get(db) ?? null; }
export function resumeEmbeddingDrains(db: Database, trigger: EmbeddingResumeTrigger = 'maintenance'):
  Promise<EmbeddingDrainResult> | null { return getEmbeddingRecovery(db)?.resume(trigger) ?? null; }

export function readParkedEmbeddingWork(db: Database): EmbeddingWorkCounts {
  const raw = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?')
    .get(EMBEDDING_DRAINS_PARKED_KEY)?.value;
  try {
    const value = JSON.parse(raw ?? 'null') as EmbeddingWorkCounts | null;
    if (value && ['entries', 'files', 'sessions', 'job', 'total'].every(key =>
      Number.isSafeInteger(value[key as keyof EmbeddingWorkCounts]) && value[key as keyof EmbeddingWorkCounts] >= 0)) return value;
  } catch { /* unavailable/old malformed metadata is not a parked count */ }
  return emptyEmbeddingWork();
}
export function writeParkedEmbeddingWork(db: Database, work: EmbeddingWorkCounts): void {
  if (work.total === 0) db.query('DELETE FROM project_meta WHERE key=?').run(EMBEDDING_DRAINS_PARKED_KEY);
  else db.query(`INSERT INTO project_meta(key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`)
    .run(EMBEDDING_DRAINS_PARKED_KEY, JSON.stringify(work));
}
