/**
 * CP-stm-100: findReplacements (one pass over many rows' replacement chains) gives each row exactly what the original
 * single-row findReplacement gave, in any order, on chains, merges, cycles, inactive successors and valid starts.
 * The reference below is the pre-CP-100 findReplacement, copied verbatim.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { findReplacement, findReplacements, type Replacement } from '../../src/core/replacement.js';
import { isActiveEntryType } from '../../src/types.js';

interface ReplacementRow { id: number; entry_id: string; type: string; invalid_at: string | null; metadata: string | null }
function referenceFindReplacement(db: Database, rowId: number): Replacement {
  const lookup = db.query<ReplacementRow, [number]>('SELECT id, entry_id, type, invalid_at, metadata FROM state_entries WHERE id = ?');
  const children = db.query<ReplacementRow, [number]>('SELECT id, entry_id, type, invalid_at, metadata FROM state_entries WHERE supersedes_id = ? ORDER BY id DESC');
  const merges = db.query<ReplacementRow, [number]>(`
    SELECT se.id, se.entry_id, se.type, se.invalid_at, se.metadata
    FROM state_lineage sl JOIN state_entries se ON se.id = sl.synthesized_state_entry_id
    WHERE sl.source_state_entry_id = ? ORDER BY se.id DESC
  `);
  function next(row: ReplacementRow): { row: ReplacementRow; via: 'supersede' | 'merge' } | null {
    const child = children.all(row.id).find(candidate => isActiveEntryType(candidate.type));
    if (child) return { row: child, via: 'supersede' };
    for (const candidate of merges.all(row.id)) {
      if (!isActiveEntryType(candidate.type)) continue;
      try {
        const sources = JSON.parse(candidate.metadata ?? '{}').merge_sources;
        if (Array.isArray(sources) && sources.includes(row.entry_id)) return { row: candidate, via: 'merge' };
      } catch { /* not a merge */ }
    }
    return null;
  }
  const original = lookup.get(rowId);
  if (!original || !isActiveEntryType(original.type)) return { immediate: null, current: null };
  const first = next(original);
  const immediate = first ? { id: first.row.id, entry_id: first.row.entry_id, via: first.via } : null;
  const visited = new Set([rowId]);
  let step = first;
  while (step) {
    const row = step.row;
    if (visited.has(row.id)) break;
    visited.add(row.id);
    if (row.invalid_at === null) return { immediate, current: row.entry_id };
    step = next(row);
  }
  return { immediate, current: null };
}

let db: Database;
/** Inactive physical type fixture: a replacement walk must skip a row of this retired type. */
const INACTIVE_TYPE = 'context_consolidated';
beforeEach(() => { db = createTestDb().db; seedProjectMeta(db, 'p'); });
afterEach(() => cleanupDb(db));

let seq = 0;
function add(o: { invalid?: boolean; type?: string } = {}): number {
  seq++;
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,title,content,epistemic_status,injection_priority,created_at,modified_at,invalid_at,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,'agent')`).run(`p:${seq}`, o.type ?? 'observation', `T${seq}`, `B${seq}`, o.invalid ? 'superseded' : 'asserted',
    'SEARCH_AVAILABLE', '2026-10-01 00:00:00', '2026-10-01 00:00:00', o.invalid ? '2026-10-02 00:00:00' : null).lastInsertRowid);
}
const supersededBy = (child: number, parent: number) => db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE id = ?').run(parent, child);
function merged(target: number, sources: number[], witness = true): void {
  const ids = sources.map(s => (db.query('SELECT entry_id FROM state_entries WHERE id = ?').get(s) as { entry_id: string }).entry_id);
  if (witness) db.prepare('UPDATE state_entries SET metadata = ? WHERE id = ?').run(JSON.stringify({ merge_sources: ids }), target);
  for (const s of sources) db.prepare('INSERT INTO state_lineage(source_state_entry_id, synthesized_state_entry_id) VALUES (?, ?)').run(s, target);
}
function agree(ids: number[]): void {
  const reference = new Map(ids.map(id => [id, referenceFindReplacement(db, id)]));
  for (const order of [ids, [...ids].reverse(), [...ids].sort((a, b) => ((a * 7919) % 101) - ((b * 7919) % 101))]) {
    const batch = findReplacements(db, order);
    for (const id of ids) expect(batch.get(id)).toEqual(reference.get(id)!);
  }
  for (const id of ids) expect(findReplacement(db, id)).toEqual(reference.get(id)!);
}

describe('CP-stm-100 findReplacements', () => {
  test('a fifty-hop chain, a retired end, a merge, a merge without its witness, an inactive successor', () => {
    const chain = [add({ invalid: true })];
    for (let i = 0; i < 50; i++) { const n = add({ invalid: i < 49 }); supersededBy(n, chain.at(-1)!); chain.push(n); }
    const r1 = add({ invalid: true }); const r2 = add({ invalid: true }); supersededBy(r2, r1);
    const m1 = add({ invalid: true }); const m2 = add({ invalid: true }); const mt = add(); merged(mt, [m1, m2]);
    const w1 = add({ invalid: true }); const wt = add(); merged(wt, [w1], false);
    const x1 = add({ invalid: true }); const xs = add({ type: INACTIVE_TYPE }); supersededBy(xs, x1);
    agree([...chain, r1, r2, m1, m2, mt, w1, wt, x1, xs, 99999]);
  });

  test('cycles: among invalid rows, entered from outside, and through a valid start', () => {
    const a = add({ invalid: true }), b = add({ invalid: true }), c = add({ invalid: true });
    supersededBy(b, a); supersededBy(c, b); supersededBy(a, c);
    const d = add({ invalid: true }); const e = add({ invalid: true }); supersededBy(e, d); supersededBy(a, e);
    const v = add(); const p = add({ invalid: true }); const q = add({ invalid: true }); supersededBy(p, v); supersededBy(q, p); supersededBy(v, q);
    const z = add({ invalid: true }); supersededBy(p, z);
    agree([a, b, c, d, e, v, p, q, z]);
    agree([v, p, q, z, a, b, c, d, e]);
  });

  test('random graphs (fixed seeds): every row agrees with the reference in three orders', () => {
    for (let s = 1; s <= 25; s++) {
      db.exec('DELETE FROM state_lineage'); db.exec('DELETE FROM state_entries');
      let x = s * 2654435761 % 4294967296;
      const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
      const ids = Array.from({ length: 60 }, () => add({ invalid: rnd() < 0.7, type: rnd() < 0.05 ? INACTIVE_TYPE : 'observation' }));
      for (const id of ids) if (rnd() < 0.7) supersededBy(id, ids[Math.floor(rnd() * ids.length)]);
      for (let k = 0; k < 8; k++) { const t = ids[Math.floor(rnd() * ids.length)]; merged(t, [ids[Math.floor(rnd() * ids.length)], ids[Math.floor(rnd() * ids.length)]], rnd() < 0.8); }
      agree(ids);
    }
  });
});
