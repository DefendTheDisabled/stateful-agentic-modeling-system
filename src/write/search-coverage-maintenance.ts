/**
 * CP-stm-087: word-coverage posting maintenance — current-write deltas (in the source write transaction)
 * and the bounded external drain's batch body. Never invoked by search, status, startup or any timer.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T17:25-05:00
 *
 * Invariant kept: for a row id NOT in search_cov_dirty, its postings equal documentTokens(current row).
 * A row is cleaned only by re-reading its persisted text in the same transaction, replacing its postings
 * and deleting its marker. Writers clean only the rows their own statement wrote; backlog belongs to the
 * external drain (foreground backlog cap: 0 rows / 0 ms).
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { samsDebug } from '../core/debug.js';
import { coverageStoreCondition, coverageTermKey } from '../core/search-coverage-schema.js';
import { documentTokens } from '../read/search-experiment.js';
import { SEARCH_RANKING_FAMILY } from '../constants.js';

type TextRow = { title: string | null; content: string; section: string | null; tags: string | null; triggers: string | null };

/** Replace one row's postings from its persisted text and clear its marker. Caller holds the write transaction and has fenced. */
export function maintainCoverageRow(db: Database, rowid: number): void {
  const row = db.query<TextRow, [number]>('SELECT title, content, section, tags, triggers FROM state_entries WHERE id = ?').get(rowid);
  const existing = new Set((db.query<[number], [number]>('SELECT term_id FROM search_cov_posting WHERE entry_rowid = ?').values(rowid) as unknown as [number][]).map(([id]) => id));
  if (row) {
    const wanted = new Set<number>();
    const find = db.query<{ term_id: number }, [Uint8Array]>('SELECT term_id FROM search_cov_term WHERE term_key = ?');
    const create = db.query<{ term_id: number }, [Uint8Array]>('INSERT INTO search_cov_term (term_key) VALUES (?) RETURNING term_id');
    for (const term of documentTokens(row)) {
      const key = coverageTermKey(term);
      wanted.add((find.get(key) ?? create.get(key)!).term_id);
    }
    const remove = db.query('DELETE FROM search_cov_posting WHERE term_id = ? AND entry_rowid = ?');
    for (const id of existing) if (!wanted.has(id)) remove.run(id, rowid);
    const add = db.query('INSERT INTO search_cov_posting (term_id, entry_rowid) VALUES (?, ?)');
    for (const id of wanted) if (!existing.has(id)) add.run(id, rowid);
  } else if (existing.size) {
    db.query('DELETE FROM search_cov_posting WHERE entry_rowid = ?').run(rowid);
  }
  db.query('DELETE FROM search_cov_dirty WHERE entry_rowid = ?').run(rowid);
}

/**
 * Current-write delta for the rows THIS statement wrote (S02 / S08 / S09 inserts; S04 only when its persisted
 * five-field text actually changed). Runs inside the caller's source transaction AFTER the source DML (so the
 * marker already exists) and after the caller captured its source ids. Derived work is isolated in a savepoint:
 * any failure rolls back only the derived work, leaving source + marker to commit. Returns what happened.
 */
export function maintainWrittenCoverage(db: Database, rowids: readonly number[]): 'maintained' | 'skipped' | 'failed' {
  if (SEARCH_RANKING_FAMILY !== 'b2c' || rowids.length === 0) return 'skipped';
  // Fence: only a compatible, enabled, hooked store is maintained. Anything else leaves markers alone.
  const condition = coverageStoreCondition(db);
  if (condition.state !== 'usable') return 'skipped';
  const name = `cp087_cov_${randomUUID().replaceAll('-', '')}`;
  try {
    db.exec(`SAVEPOINT ${name}`);
  } catch (error) {
    samsDebug.warn('write', 'CP087 coverage savepoint unavailable; row stays pending', { error: error instanceof Error ? error.message : String(error) });
    return 'failed';
  }
  try {
    for (const rowid of new Set(rowids)) maintainCoverageRow(db, rowid);
    db.exec(`RELEASE SAVEPOINT ${name}`);
    return 'maintained';
  } catch (error) {
    try { db.exec(`ROLLBACK TO SAVEPOINT ${name}`); db.exec(`RELEASE SAVEPOINT ${name}`); }
    catch { /* the source transaction's own error handling decides; markers were written by the source statement */ }
    samsDebug.warn('write', 'CP087 coverage maintenance failed; rows stay pending', { error: error instanceof Error ? error.message : String(error) });
    return 'failed';
  }
}

/** True when the persisted five-field text differs (NULL-safe), i.e. the S04 statement wrote current lexical work. */
export function lexicalTextChanged(before: TextRow, after: TextRow): boolean {
  return before.title !== after.title || before.content !== after.content || before.section !== after.section
    || before.tags !== after.tags || before.triggers !== after.triggers;
}

export interface DrainBatchResult { processed: number; remaining: number }

/**
 * One external-drain batch: caller has begun a write transaction and fenced. Cleans up to `limit` pending rows,
 * lowest rowid first. Never called on a server thread.
 */
export function drainCoverageBatch(db: Database, limit: number): DrainBatchResult {
  const ids = (db.query<[number], [number]>('SELECT entry_rowid FROM search_cov_dirty ORDER BY entry_rowid LIMIT ?').values(limit) as unknown as [number][]).map(([id]) => id);
  for (const id of ids) maintainCoverageRow(db, id);
  const remaining = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_cov_dirty').get()!.n;
  return { processed: ids.length, remaining };
}

export interface CoverageVerification {
  rows_checked: number; pending: number; mismatched_rows: number[]; orphan_posting_rows: number; mismatch_total: number;
}

/** Read-only full oracle: every non-pending physical row's postings must equal its fresh tokens. */
export function verifyCoverage(db: Database, sampleLimit = 50): CoverageVerification {
  const pending = new Set((db.query<[number], []>('SELECT entry_rowid FROM search_cov_dirty').values() as unknown as [number][]).map(([id]) => id));
  const terms = new Map<number, Uint8Array>((db.query<[number, Uint8Array], []>('SELECT term_id, term_key FROM search_cov_term').values() as unknown as [number, Uint8Array][]).map(([id, key]) => [id, key]));
  const keyHex = (key: Uint8Array) => Buffer.from(key).toString('hex');
  const postings = new Map<number, Set<string>>();
  for (const [termId, rowid] of db.query<[number, number], []>('SELECT term_id, entry_rowid FROM search_cov_posting').values() as unknown as [number, number][]) {
    const key = terms.get(termId);
    let set = postings.get(rowid);
    if (!set) { set = new Set(); postings.set(rowid, set); }
    set.add(key ? keyHex(key) : `missing-term:${termId}`);
  }
  const mismatched: number[] = [];
  let checked = 0, total = 0;
  const live = new Set<number>();
  for (const row of db.query<TextRow & { id: number }, []>('SELECT id, title, content, section, tags, triggers FROM state_entries').all()) {
    live.add(row.id);
    if (pending.has(row.id)) continue;
    checked++;
    const expected = new Set([...documentTokens(row)].map(term => keyHex(coverageTermKey(term))));
    const actual = postings.get(row.id) ?? new Set<string>();
    if (expected.size !== actual.size || [...expected].some(key => !actual.has(key))) {
      total++;
      if (mismatched.length < sampleLimit) mismatched.push(row.id);
    }
  }
  let orphans = 0;
  for (const rowid of postings.keys()) if (!live.has(rowid) && !pending.has(rowid)) orphans++;
  return { rows_checked: checked, pending: pending.size, mismatched_rows: mismatched, orphan_posting_rows: orphans, mismatch_total: total + orphans };
}
