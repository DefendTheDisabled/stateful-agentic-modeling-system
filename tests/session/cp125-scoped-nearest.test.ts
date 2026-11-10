/** CP-stm-125 S2: scopedNearest returns exactly the KNN's rows, distances and order, ties included.
 * The tables use chunk_size=8, so equal distances fall within one chunk and across chunks, with holes left by deletes and
 * rows re-inserted into later chunks. Every check compares with the production KNN statement itself; a negative control
 * shows that another tie rule is caught by the same comparison. */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { loadExtensions } from '../../src/core/database.js';
import { pointNearest, scopedNearest, SCOPED_NEAREST_MIN_RATIO } from '../../src/embedding/vec0-nearest.js';

const DIMS = 16, GROUPS = 80;
function rng(seed: number) {
  let a = seed | 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** ~1,600 vectors drawn from 5 distinct ones (every query meets many equal distances), in 80 scopes of ~17 rows. */
function fixture(seed: number) {
  const db = new Database(':memory:');
  expect(loadExtensions(db).vecLoaded).toBe(true);
  db.exec(`CREATE VIRTUAL TABLE vt USING vec0(e float[${DIMS}], chunk_size=8)`);
  db.exec('CREATE TABLE scope (id INTEGER PRIMARY KEY, grp INTEGER NOT NULL)');
  const r = rng(seed);
  const base = Array.from({ length: 5 }, () => Float32Array.from({ length: DIMS }, () => Math.round((r() - 0.5) * 8) / 4));
  const ins = db.prepare('INSERT INTO vt(rowid, e) VALUES (?, ?)'), grp = db.prepare('INSERT INTO scope(id, grp) VALUES (?, ?)');
  const ids = new Set<number>();
  while (ids.size < 1600) {
    const id = 1 + Math.floor(r() * 1_000_000);
    if (ids.has(id)) continue;
    ins.run(id, base[Math.floor(r() * base.length)]!); grp.run(id, Math.floor(r() * GROUPS)); ids.add(id);
  }
  const list = [...ids];
  // Holes, then re-inserts at later positions (a re-embedding deletes and inserts).
  for (const id of list.filter((_, i) => i % 7 === 3)) db.prepare('DELETE FROM vt WHERE rowid = ?').run(id);
  for (const id of list.filter((_, i) => i % 11 === 5)) { db.prepare('DELETE FROM vt WHERE rowid = ?').run(id); ins.run(id, base[0]!); }
  return { db, base, r };
}
const knn = (db: Database, sql: string, params: unknown[], q: Float32Array, k: number) =>
  db.query<{ rowid: number; distance: number }, any[]>(`SELECT rowid, distance FROM vt WHERE e MATCH ? AND rowid IN (${sql}) AND k = ? ORDER BY distance`).all(q, ...params, k);

describe('CP-stm-125 S2 scopedNearest', () => {
  test('equals the KNN for every scope, k and query; ties within and across chunks included', () => {
    let compared = 0, tied = 0, crossChunkTies = 0;
    for (const seed of [1, 2, 3]) {
      const { db, base, r } = fixture(seed);
      const chunkOf = new Map((db.query('SELECT rowid, chunk_id FROM vt_rowids').all() as { rowid: number; chunk_id: number }[]).map(x => [x.rowid, x.chunk_id]));
      expect(new Set(chunkOf.values()).size).toBeGreaterThan(60);
      const queries = [...base, Float32Array.from({ length: DIMS }, () => r() - 0.5)];
      for (let g = 0; g < GROUPS; g += 6) for (const k of [1, 3, 5, 8, 13, 40]) for (const q of queries) {
        const scope = { sql: 'SELECT id FROM scope WHERE grp = ?', params: [g] };
        const want = knn(db, scope.sql, scope.params, q, k);
        expect(scopedNearest(db, 'vt', 'e', scope, q, k)).toEqual(want); // the production path, size checks included
        compared++;
        for (let i = 1; i < want.length; i++) if (want[i]!.distance === want[i - 1]!.distance) {
          tied++; if (chunkOf.get(want[i]!.rowid) !== chunkOf.get(want[i - 1]!.rowid)) crossChunkTies++;
        }
      }
      db.close();
    }
    expect(compared).toBe(3 * 14 * 6 * 6);
    expect(tied).toBeGreaterThan(1000);
    expect(crossChunkTies).toBeGreaterThan(100);
  });

  test('negative control: offset-ascending ties (or no tie rule) differ from the KNN under the same comparison', () => {
    const { db, base } = fixture(2);
    let ascending = 0, rowidOrder = 0;
    for (let g = 0; g < GROUPS; g += 10) for (const k of [3, 5, 8]) for (const q of base) {
      const want = knn(db, 'SELECT id FROM scope WHERE grp = ?', [g], q, k);
      const rows = (db.query('SELECT r.rowid, r.chunk_id, r.chunk_offset FROM vt_rowids r JOIN scope s ON s.id = r.rowid WHERE s.grp = ?').all(g) as
        { rowid: number; chunk_id: number; chunk_offset: number }[])
        .map(p => ({ ...p, d: (db.query('SELECT vec_distance_l2(e, ?) AS d FROM vt WHERE rowid = ?').get(q, p.rowid) as { d: number }).d }));
      const top = (cmp: (a: typeof rows[number], b: typeof rows[number]) => number) => [...rows].sort(cmp).slice(0, k).map(x => ({ rowid: x.rowid, distance: x.d }));
      if (JSON.stringify(top((a, b) => a.d - b.d || a.chunk_id - b.chunk_id || a.chunk_offset - b.chunk_offset)) !== JSON.stringify(want)) ascending++;
      if (JSON.stringify(top((a, b) => a.d - b.d || a.rowid - b.rowid)) !== JSON.stringify(want)) rowidOrder++;
    }
    expect(ascending).toBeGreaterThan(0);
    expect(rowidOrder).toBeGreaterThan(0);
    db.close();
  });

  test('pointNearest skips admitted rowids without a vector, as the KNN does', () => {
    const { db, base } = fixture(3);
    const deleted = (db.query('SELECT id FROM scope WHERE id NOT IN (SELECT rowid FROM vt_rowids) LIMIT 5').all() as { id: number }[]).map(x => x.id);
    expect(deleted.length).toBe(5);
    const some = (db.query('SELECT id FROM scope WHERE grp = 4').all() as { id: number }[]).map(x => x.id);
    const ids = [...deleted, ...some];
    const want = knn(db, 'SELECT value FROM json_each(?)', [JSON.stringify(ids)], base[1]!, 50);
    expect(pointNearest(db, 'vt', 'e', ids, base[1]!, 50)).toEqual(want);
    db.close();
  });

  test('declines (null, the caller runs the KNN): cosine metric, another column, wrong dimensions, a scope too large', () => {
    const db = new Database(':memory:');
    loadExtensions(db);
    db.exec(`CREATE VIRTUAL TABLE vc USING vec0(e float[${DIMS}] distance_metric=cosine)`);
    db.exec(`CREATE VIRTUAL TABLE vt USING vec0(e float[${DIMS}])`);
    const q = new Float32Array(DIMS).fill(0.1);
    for (let i = 1; i <= 64; i++) { db.prepare('INSERT INTO vt(rowid, e) VALUES (?, ?)').run(i, q); db.prepare('INSERT INTO vc(rowid, e) VALUES (?, ?)').run(i, q); }
    const one = { sql: 'SELECT 1', params: [] };
    expect(scopedNearest(db, 'vt', 'e', one, q, 5)).toEqual([{ rowid: 1, distance: 0 }]); // 1 × 32 ≤ 64: admitted
    expect(scopedNearest(db, 'vc', 'e', one, q, 5)).toBeNull();
    expect(scopedNearest(db, 'vt', 'x', one, q, 5)).toBeNull();
    expect(scopedNearest(db, 'vt', 'e', one, new Float32Array(DIMS + 1), 5)).toBeNull();
    const three = { sql: 'SELECT value FROM json_each(?)', params: [JSON.stringify([1, 2, 3])] };
    expect(3 * SCOPED_NEAREST_MIN_RATIO).toBeGreaterThan(64);
    expect(scopedNearest(db, 'vt', 'e', three, q, 5)).toBeNull();
    db.close();
  });
});
