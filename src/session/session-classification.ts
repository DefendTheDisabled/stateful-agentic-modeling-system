/**
 * CP-stm-094 E3 - classification of already-indexed sessions, and the one-time gone-legacy plan.
 *
 * Classification (a background-run step, before the batch catch-up): every indexed session id
 * without a `session_index_directories` row is classified once, in small transactions, paging
 * past unresolved ids:
 *   - present in this readable store and attributed to this project (directory + recorded
 *     tenure): the own certificate, tagged with this store;
 *   - present but not ours (another directory, another claimant's tenure, ambiguous evidence,
 *     unsupported directory): a withheld row tagged with this store - not searchable, never
 *     embedded, status-only;
 *   - absent from this readable store: a withheld row with no source (unresolved legacy source),
 *     left for the census-bound one-time plan below; absence from one store is not deletion proof.
 * A store read failure stops the pass and is recorded (never treated as an empty store). When the
 * tenure evidence changes, withheld rows of this store are re-examined: valid evidence can admit
 * them later. Progress is recorded in `project_meta.session_scope_classification`; it carries the
 * transient search wrapper's condition (E4) and never grants ownership.
 *
 * The one-time plan (E3.2) binds an explicit set of contributing stores: an untagged indexed
 * session absent from EVERY readable bound store is deleted; any unreadable store refuses the plan.
 *
 * Author: Partner-Opus 2026-10-20 (CP-stm-094 E).
 */

import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { BACKGROUND_BUSY_WAIT_MS, tryBeginImmediate } from '../core/short-busy.js';
import type { BusyBackoff, SliceController } from './background-slice.js';
import {
  certifySession,
  deleteCatalogRow,
  getOnce,
  recordWithheldSession,
  type SessionOwnership,
} from './session-directory.js';
import { deleteSessionIndexRow } from './session-embeddings.js';

export const SESSION_SCOPE_PROGRESS_KEY = 'session_scope_classification';

/** Sessions classified per write transaction. */
export const CLASSIFICATION_PAGE_SESSIONS = 64;

export interface SessionScopeProgress {
  as_of: string;
  /**
   * `pending`: unclassified indexed sessions remain while the store is readable (the transient
   * search wrapper applies). `complete`: none remain. `source_unreadable` / `source_unknown`: the
   * pass could not read / identify this store; `evidence_unavailable`: the expected tenure
   * evidence could not be read, so nothing was classified (audit M-E1). In those three states
   * the remaining stock is status-only, no wrapper.
   */
  state: 'pending' | 'complete' | 'source_unreadable' | 'source_unknown' | 'evidence_unavailable';
  pending_sessions: number;
  /** This pass's outcomes. */
  admitted: number;
  withheld: number;
  source_absent: number;
  reexamined: number;
  /**
   * The evidence digest whose pass FINISHED, re-examination of this store's withheld rows
   * included; null before any pass finished. Published only when that work is done, so an
   * interrupted pass is resumed, never mistaken for done (audit M-E2).
   */
  evidence_digest: string | null;
  /** The digest of a pass started and not yet finished (absent once it finishes). */
  attempt_digest?: string;
  federation: string;
  error?: string;
}

export interface ClassificationResult {
  examined: number;
  admitted: number;
  withheld: number;
  sourceAbsent: number;
  reexamined: number;
  busyGaveUp: boolean;
  progress: SessionScopeProgress | null;
}

interface HostFact { id: string; directory: string | null; time_created: number | null }

function readHostFacts(sessionDb: Database, ids: readonly string[]): Map<string, HostFact> {
  const rows = sessionDb.query<HostFact, [string]>(
    `SELECT id, directory, time_created FROM session WHERE id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(ids));
  return new Map(rows.map(r => [r.id, r] as const));
}

/** A stable digest of the attribution inputs: a change re-examines withheld rows. */
export function evidenceDigest(ownership: SessionOwnership): string {
  const evidence = ownership.evidence();
  const occupancy = [...evidence.occupancy.values()]
    .map(o => ({ key: o.key, incomplete: o.incomplete, incompleteBy: [...o.incompleteBy].sort(), uncertain: [...o.uncertain].sort((a, b) => a.start - b.start || a.uuid.localeCompare(b.uuid)), intervals: [...o.intervals].sort((a, b) => a.start - b.start || a.uuid.localeCompare(b.uuid)) }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return createHash('sha256').update(JSON.stringify({
    uuid: evidence.projectUuid, current: evidence.currentKey, own: [...evidence.ownKeys].sort(), occupancy,
    source: ownership.sourceKey,
  })).digest('hex').slice(0, 16);
}

export function readScopeProgress(samsDb: Database): SessionScopeProgress | null {
  const row = getOnce<{ value: string }>(samsDb, 'SELECT value FROM project_meta WHERE key = ?', SESSION_SCOPE_PROGRESS_KEY);
  if (!row) return null;
  return JSON.parse(row.value) as SessionScopeProgress;
}

function writeScopeProgress(samsDb: Database, progress: SessionScopeProgress): void {
  samsDb.query<void, [string, string]>(`
    INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at
  `).run(SESSION_SCOPE_PROGRESS_KEY, JSON.stringify(progress));
}

/** Indexed sessions with no catalog row: the classification backlog. */
export function countUnclassifiedSessions(samsDb: Database): number {
  return getOnce<{ c: number }>(samsDb, `
    SELECT COUNT(*) AS c FROM (
      SELECT DISTINCT e.session_id FROM session_message_embeddings e
      WHERE NOT EXISTS (SELECT 1 FROM session_index_directories d WHERE d.session_id = e.session_id)
    )`)?.c ?? 0;
}

async function inTransaction(
  samsDb: Database,
  backoff: BusyBackoff,
  body: () => void,
): Promise<boolean> {
  for (;;) {
    if (!tryBeginImmediate(samsDb)) {
      if (!(await backoff.wait())) return false;
      continue;
    }
    backoff.succeeded();
    try {
      body();
      samsDb.exec('COMMIT');
      return true;
    } catch (err) {
      try { samsDb.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
  }
}

/**
 * E3.1: classify the indexed sessions that have no catalog row (and, when the tenure evidence
 * changed, re-examine this store's withheld rows), in sliced transactions.
 */
export async function classifyIndexedSessionsSliced(options: {
  samsDb: Database;
  sessionDb: Database;
  ownership: SessionOwnership;
  slicer: SliceController;
  backoff: BusyBackoff;
  pageSize?: number;
  now?: () => Date;
}): Promise<ClassificationResult> {
  const { samsDb, sessionDb, ownership, slicer, backoff } = options;
  const pageSize = Math.max(1, options.pageSize ?? CLASSIFICATION_PAGE_SESSIONS);
  const result: ClassificationResult = {
    examined: 0, admitted: 0, withheld: 0, sourceAbsent: 0, reexamined: 0, busyGaveUp: false, progress: null,
  };
  const evidence = ownership.refresh();
  const digest = evidenceDigest(ownership);
  const asOf = () => (options.now?.() ?? new Date()).toISOString();
  const sourceKey = ownership.sourceKey;
  const previous = (() => { try { return readScopeProgress(samsDb); } catch { return null; } })();
  // Audit M-E2: the digest whose pass finished. Only a finished pass publishes a new one.
  const settled = previous?.evidence_digest ?? null;
  const base = (
    state: SessionScopeProgress['state'], pending: number, finished: boolean, error?: string,
  ): SessionScopeProgress => ({
    as_of: asOf(), state, pending_sessions: pending, admitted: result.admitted, withheld: result.withheld,
    source_absent: result.sourceAbsent, reexamined: result.reexamined,
    evidence_digest: finished ? digest : settled, ...(!finished && settled !== digest ? { attempt_digest: digest } : {}),
    federation: evidence.federation, ...(error ? { error } : {}),
  });
  const record = async (progress: SessionScopeProgress): Promise<void> => {
    result.progress = progress;
    if (!(await inTransaction(samsDb, backoff, () => writeScopeProgress(samsDb, progress)))) result.busyGaveUp = true;
  };

  if (!sourceKey) {
    await record(base('source_unknown', countUnclassifiedSessions(samsDb), false));
    return result;
  }
  // Audit M-E1: expected tenure evidence that could not be read decides nothing: no row is
  // classified, withheld or certified from it; the pass waits for readable evidence.
  if (evidence.federation === 'error') {
    await record(base('evidence_unavailable', countUnclassifiedSessions(samsDb), false,
      'tenure evidence is expected (a federation is selected) but could not be read'));
    return result;
  }
  const initial = countUnclassifiedSessions(samsDb);
  if (initial > 0) await record(base('pending', initial, false));
  if (result.busyGaveUp) return result;
  await slicer.maybeYield();

  const classify = (ids: readonly string[], facts: Map<string, HostFact>, reexamine: boolean): void => {
    for (const id of ids) {
      const row = samsDb.query<{ directory_key: string | null; source_key: string | null }, [string]>(
        'SELECT directory_key, source_key FROM session_index_directories WHERE session_id = ?',
      ).get(id);
      if (reexamine ? (row === null || row.directory_key !== null || row.source_key !== sourceKey) : row !== null) continue; // raced
      const fact = facts.get(id);
      if (!fact) {
        if (!reexamine) {
          recordWithheldSession(samsDb, id, null);
          result.sourceAbsent++;
        }
        continue;
      }
      const attribution = ownership.attribute(fact.directory, fact.time_created);
      if (attribution.kind === 'own') {
        certifySession(samsDb, id, attribution.key, sourceKey);
        result.admitted++;
      } else if (!reexamine) {
        recordWithheldSession(samsDb, id, sourceKey);
        result.withheld++;
      }
    }
  };

  const passes: Array<{ reexamine: boolean; sql: string }> = [
    {
      reexamine: false,
      sql: `SELECT DISTINCT e.session_id AS id FROM session_message_embeddings e
            WHERE e.session_id > ?
              AND NOT EXISTS (SELECT 1 FROM session_index_directories d WHERE d.session_id = e.session_id)
            ORDER BY e.session_id LIMIT ?`,
    },
  ];
  // Re-examine unless a FINISHED pass already used this evidence (an interrupted one did not).
  if (settled !== digest) {
    passes.push({
      reexamine: true,
      sql: `SELECT session_id AS id FROM session_index_directories
            WHERE session_id > ? AND directory_key IS NULL AND source_key = ?
            ORDER BY session_id LIMIT ?`,
    });
  }

  // Rows classified by this run's first pass already used the current evidence.
  const classifiedNow = new Set<string>();
  for (const pass of passes) {
    let after = '';
    for (;;) {
      const page = (pass.reexamine
        ? samsDb.query<{ id: string }, [string, string, number]>(pass.sql).all(after, sourceKey, pageSize)
        : samsDb.query<{ id: string }, [string, number]>(pass.sql).all(after, pageSize)).map(r => r.id);
      if (page.length === 0) break;
      after = page[page.length - 1];
      const ids = pass.reexamine ? page.filter(id => !classifiedNow.has(id)) : page;
      if (!pass.reexamine) for (const id of ids) classifiedNow.add(id);
      if (ids.length === 0) continue;
      let facts: Map<string, HostFact>;
      try {
        facts = readHostFacts(sessionDb, ids);
      } catch (err) {
        await record(base('source_unreadable', countUnclassifiedSessions(samsDb), false, err instanceof Error ? err.message : String(err)));
        return result;
      }
      if (pass.reexamine) result.reexamined += ids.length;
      else result.examined += ids.length;
      if (!(await inTransaction(samsDb, backoff, () => classify(ids, facts, pass.reexamine)))) {
        result.busyGaveUp = true;
        return result;
      }
      await slicer.yield();
    }
  }

  // Both passes finished with this evidence: only now is its digest published as settled.
  const remaining = countUnclassifiedSessions(samsDb);
  await record(base(remaining > 0 ? 'pending' : 'complete', remaining, true));
  return result;
}

// ─── One-time gone-legacy plan (E3.2) ──────────────────────────

export interface GoneLegacyStore { sourceKey: string; db: Database }

export interface GoneLegacyPlan {
  /** The bound contributing stores, by address. */
  stores: string[];
  /** Untagged indexed sessions absent from every bound store. */
  sessions: string[];
  rows: number;
  /** Stores that could not be read: the plan is refused (no deletion). */
  unreadable: Array<{ store: string; error: string }>;
}

/** Indexed sessions with no source tag: no catalog row, or a withheld row with null source. */
function untaggedIndexedSessions(samsDb: Database): string[] {
  return samsDb.query<{ id: string }, []>(`
    SELECT DISTINCT e.session_id AS id FROM session_message_embeddings e
    LEFT JOIN session_index_directories d ON d.session_id = e.session_id
    WHERE d.session_id IS NULL OR (d.directory_key IS NULL AND d.source_key IS NULL)
    ORDER BY e.session_id`).all().map(r => r.id);
}

function presentInAny(stores: readonly GoneLegacyStore[], ids: readonly string[]): Set<string> {
  const present = new Set<string>();
  for (const store of stores) {
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      for (const r of store.db.query<{ id: string }, [string]>(
        'SELECT id FROM session WHERE id IN (SELECT value FROM json_each(?))',
      ).all(JSON.stringify(batch))) present.add(r.id);
    }
  }
  return present;
}

/** Report-only: bind the stores and derive the exact gone-legacy set and its row count. */
export function planGoneLegacyCleanup(samsDb: Database, stores: readonly GoneLegacyStore[]): GoneLegacyPlan {
  const plan: GoneLegacyPlan = { stores: stores.map(s => s.sourceKey), sessions: [], rows: 0, unreadable: [] };
  for (const store of stores) {
    try {
      store.db.query('SELECT 1 FROM session LIMIT 1').get();
    } catch (err) {
      plan.unreadable.push({ store: store.sourceKey, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (plan.unreadable.length > 0 || stores.length === 0) return plan;
  const untagged = untaggedIndexedSessions(samsDb);
  const present = presentInAny(stores, untagged);
  plan.sessions = untagged.filter(id => !present.has(id));
  for (const id of plan.sessions) {
    plan.rows += samsDb.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM session_message_embeddings WHERE session_id = ?').get(id)?.c ?? 0;
  }
  return plan;
}

export interface GoneLegacyApplyResult {
  deletedSessions: number;
  deletedRows: number;
  /** Planned sessions found tagged or present again inside their transaction: kept. */
  keptChanged: number;
  /** The write lock stayed busy past the retries: the rest waits for another run. */
  deferredBusy: boolean;
  transactions: number;
}

/** Busy retries of one transaction before an apply defers (about two minutes of pauses). */
export const GONE_LEGACY_MAX_BUSY_RETRIES = 60;

/**
 * Apply a bound plan: per session, in transactions of at most `maxRows` rows, re-test that it is
 * still untagged and absent from every bound store, then delete its rows and finally its record.
 * Each transaction is taken with a short busy wait (`tryBeginImmediate`), so SAMS windows may stay
 * open; a lock that stays busy defers the rest (run again). Idempotent: a later plan finds nothing.
 */
export async function applyGoneLegacyCleanup(
  samsDb: Database,
  plan: GoneLegacyPlan,
  stores: readonly GoneLegacyStore[],
  vecAvailable: boolean,
  options: { maxRows?: number; maxBusyRetries?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<GoneLegacyApplyResult> {
  const maxRows = Math.max(1, options.maxRows ?? 64);
  const maxBusyRetries = options.maxBusyRetries ?? GONE_LEGACY_MAX_BUSY_RETRIES;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const out: GoneLegacyApplyResult = { deletedSessions: 0, deletedRows: 0, keptChanged: 0, deferredBusy: false, transactions: 0 };
  if (plan.unreadable.length > 0) throw new Error('gone-legacy plan has unreadable stores: refused');
  const bound = new Set(plan.stores);
  if (stores.length !== bound.size || stores.some(s => !bound.has(s.sourceKey))) {
    throw new Error('gone-legacy apply must use exactly the stores the plan bound');
  }
  for (const sessionId of plan.sessions) {
    let done = false;
    while (!done) {
      let retries = 0;
      while (!tryBeginImmediate(samsDb, BACKGROUND_BUSY_WAIT_MS)) {
        if (retries >= maxBusyRetries) {
          out.deferredBusy = true;
          return out;
        }
        retries++;
        await sleep(Math.min(2_000, 100 * 2 ** Math.min(retries - 1, 4)));
      }
      try {
        const row = samsDb.query<{ directory_key: string | null; source_key: string | null }, [string]>(
          'SELECT directory_key, source_key FROM session_index_directories WHERE session_id = ?',
        ).get(sessionId);
        const untagged = row === null || (row.directory_key === null && row.source_key === null);
        if (!untagged || presentInAny(stores, [sessionId]).size > 0) {
          samsDb.exec('ROLLBACK');
          out.keptChanged++;
          break;
        }
        const ids = samsDb.query<{ id: number }, [string, number]>(
          'SELECT id FROM session_message_embeddings WHERE session_id = ? LIMIT ?',
        ).all(sessionId, maxRows);
        for (const r of ids) deleteSessionIndexRow(samsDb, r.id, vecAvailable);
        out.deletedRows += ids.length;
        if (ids.length < maxRows) {
          deleteCatalogRow(samsDb, sessionId);
          out.deletedSessions++;
          done = true;
        }
        samsDb.exec('COMMIT');
        out.transactions++;
      } catch (err) {
        try { samsDb.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw err;
      }
    }
  }
  return out;
}