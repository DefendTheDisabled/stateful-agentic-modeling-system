/** CP-stm-125 S2: a scoped nearest-neighbour read that returns exactly what sqlite-vec's KNN returns, without its full scan.
 *
 * `SELECT rowid, distance FROM t WHERE c MATCH ? AND rowid IN (S) AND k = ? ORDER BY distance` on a vec0 table reads
 * every chunk's whole vector BLOB, whatever S admits: on a 100,000-chunk session index ~250-340 ms even when S is one
 * session's few chunks. When S is small this reads only S's vectors, one point lookup each, with sqlite-vec's own
 * distance function, and orders them as the KNN does.
 *
 * The KNN's order (sqlite-vec v0.1.9, vec0Filter_knn_chunks_iter): chunks are visited in `_chunks` table order (rowid,
 * that is chunk_id, ascending: no index or partition constraint); within a chunk min_idx takes, among equal distances,
 * the highest offset first (`<=` keeps the later index); merge_sorted_lists keeps an earlier chunk's row before a later
 * chunk's on equal distance (`a <= b` takes a). The k rows kept are therefore the first k under (distance ascending,
 * chunk_id ascending, chunk_offset descending). vec0 does not consume ORDER BY, so SQLite then sorts those rows by
 * distance; its sorter (no LIMIT: the VDBE sorter, which keeps input order on equal keys) leaves that order unchanged.
 * Distances come from vec_distance_l2(stored, query), the same distance_l2_sqr_float(stored, query) the KNN calls, so
 * they are bit-identical. The tie rule is this module's one assumption about sqlite-vec internals beyond the `_rowids`
 * layout; it is pinned to the version vector-coverage.ts already pins (VEC0_LAYOUT_VERSION), and tests compare it with
 * the KNN on tied rows within and across chunks.
 *
 * Null (the caller runs the KNN) when the table is not a plain `vec0(column float[n])` L2 table, the extension is another
 * version, or S is not small against the table: a point lookup costs ~15-20 times a scanned vector here.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { VEC0_LAYOUT_VERSION } from './vector-coverage.js';

/** Most admitted rows read by point lookups; beyond this the KNN's scan is used. */
export const SCOPED_NEAREST_MAX_ROWS = 4096;
/** The scan is used unless the table holds at least this many vectors per admitted row. */
export const SCOPED_NEAREST_MIN_RATIO = 32;

const IDENT = /^[a-z_][a-z0-9_]*$/;

export interface NearestRow { rowid: number; distance: number }

/** `admitted` is the KNN's own `rowid IN (...)` subquery; a caller may only tighten the row cap. */
export function scopedNearest(db: Database, table: string, column: string, admitted: { sql: string; params: readonly unknown[] },
  query: Float32Array, k: number, maxRows = SCOPED_NEAREST_MAX_ROWS): NearestRow[] | null {
  if (!IDENT.test(table) || !IDENT.test(column) || !(k > 0)) return null;
  try {
    if (db.query<{ v: string }, []>('SELECT vec_version() AS v').get()?.v !== VEC0_LAYOUT_VERSION) return null;
    const ddl = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ?? '';
    // One float vector column, default L2 metric; a chunk size changes the layout, not the order rule.
    const plain = new RegExp(`^CREATE VIRTUAL TABLE (?:IF NOT EXISTS )?"?${table}"? USING vec0\\(\\s*${column}\\s+float\\s*\\[\\s*(\\d+)\\s*\\]\\s*(?:,\\s*chunk_size\\s*=\\s*\\d+\\s*)?\\)$`, 'i');
    const dims = Number(plain.exec(ddl.trim())?.[1]);
    if (!(dims > 0) || query.length !== dims) return null;
    // Chunk visiting order is the _chunks table's rowid order only while no index offers another.
    if (db.query(`SELECT 1 FROM pragma_index_list('${table}_chunks') LIMIT 1`).get()) return null;
    // The cap comes first and bounds the admitted read (LIMIT cap + 1): a whole-index scope is declined after reading at
    // most cap + 1 of its rows, not all of them (~130-225 ms on a 100,000-chunk index before this bound).
    const physical = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${table}_rowids"`).get()!.n;
    const cap = Math.min(SCOPED_NEAREST_MAX_ROWS, maxRows, Math.floor(physical / SCOPED_NEAREST_MIN_RATIO));
    if (cap < 1) return null;
    const admittedRows = db.query<unknown, SQLQueryBindings[]>(`SELECT * FROM (${admitted.sql}) LIMIT ${cap + 1}`)
      .values(...admitted.params as SQLQueryBindings[]) as [unknown][];
    if (admittedRows.length > cap) return null;
    const ids = new Set<number>();
    for (const [id] of admittedRows) {
      if (typeof id === 'number' && Number.isInteger(id)) ids.add(id);
      else if (id !== null) return null;
    }
    return pointNearest(db, table, column, ids, query, k);
  } catch { return null; }
}

/** The read itself, for an already-checked plain table: the k nearest of `ids` that hold a vector, in the KNN's order.
 * Exported for tests; production reaches it only through scopedNearest's checks. */
export function pointNearest(db: Database, table: string, column: string, ids: Iterable<number>, query: Float32Array,
  k: number): NearestRow[] | null {
  const positions = db.query<{ rowid: number; chunk_id: number | null; chunk_offset: number | null }, [string]>(
    `SELECT rowid, chunk_id, chunk_offset FROM "${table}_rowids" WHERE rowid IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...ids]));
  const distance = db.prepare<{ d: number | null }, [Float32Array, number]>(`SELECT vec_distance_l2(${column}, ?) AS d FROM ${table} WHERE rowid = ?`);
  const rows: Array<NearestRow & { chunk: number; offset: number }> = [];
  try {
    for (const p of positions) {
      if (p.chunk_id === null || p.chunk_offset === null) return null; // not a stored vector's position
      const d = distance.get(query, p.rowid)?.d;
      if (typeof d !== 'number' || Number.isNaN(d)) return null;
      rows.push({ rowid: p.rowid, distance: d, chunk: p.chunk_id, offset: p.chunk_offset });
    }
  } finally { distance.finalize(); }
  rows.sort((a, b) => a.distance - b.distance || a.chunk - b.chunk || b.offset - a.offset);
  return rows.slice(0, k).map(({ rowid, distance: d }) => ({ rowid, distance: d }));
}
