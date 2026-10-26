/** CP-stm-106 G-PERF follow-up: exact meaning coverage without a population count on every call.
 *
 * Coverage is a sum over physical vectors r of g(r) = (sourced(r), eligible(r)): total counts physical vectors with a
 * source row, eligible those whose provenance is in an eligible space with an admitted binding and whose source row is
 * current, and the ineligible set I = sourced and not eligible. 9f1a61e recounted the whole population twice per call.
 *
 * Here each connection (for a file database, this process; see memoStore) keeps g's inputs per physical rowid and
 * refreshes only rowids that may have changed:
 * - source rows and provenance change only through writes that fire vector_coverage_log triggers (any writer, any
 *   connection, including REPLACE, whose insert half fires); the log is read in the caller's snapshot;
 * - physical vectors cannot carry triggers (vec0 shadow tables refuse them), so every call re-reads the vec0 chunk
 *   records and diffs them against the previous read: a changed chunk's rowids are re-checked;
 * - the eligibility key (spaces, bindings) is read fresh by the caller on every call; a new key re-sums the inputs.
 * A memo is trusted only if the log entry it last applied still exists with the same random tag. A rollback (the
 * connection's own or a savepoint's) removes entries after it and lets their sequence numbers be reused with new tags,
 * and pruning removes old entries; either way the memo is rebuilt. Unsupported databases (no log or triggers, another
 * sqlite-vec layout, unusual rowids) use 9f1a61e's two-pass computation unchanged.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { physicalVectorRowidsSql, sourcedVectorRowidsSql, vectorFamily, VECTOR_SOURCES } from './vector-family.js';

export interface CoverageCounts { total: number; eligible: number }
export interface Coverage extends CoverageCounts {
  /** Sourced physical rowids that are not eligible, ascending; null when unknown or above INELIGIBLE_LIST_LIMIT. */
  ineligible: number[] | null;
}

/** eligibleRowidsSql's result when no space is eligible: selects nothing and has no provenance alias. */
export const NO_ELIGIBLE_ROWIDS_SQL = 'SELECT NULL WHERE 0';
/** Beyond this many ineligible sourced vectors a cut keeps the provenance join (a long exclusion list costs more). */
export const INELIGIBLE_LIST_LIMIT = 4096;
/** sqlite-vec release whose vec0 chunk record (validity bitmap; little-endian int64 rowids) the decoder reads. */
export const VEC0_LAYOUT_VERSION = 'v0.1.9';
/** Rowids above this use the reference computation rather than per-rowid arrays. */
const MAX_TRACKED_ROWID = 50_000_000;
/** More logged or physically moved rowids than this rebuild rather than replay (a rebuild then costs less). */
const REPLAY_LIMIT = 20_000;

const normalized = (sql: string) => sql.replace(/\bIF\s+NOT\s+EXISTS\s+/i, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();

/** Triggers that write a rowid to vector_coverage_log whenever a coverage input other than the vec0 rows changes. */
export function coverageLogTriggerDefinitions(): ReadonlyArray<{ name: string; sourceTable: string; sql: string }> {
  const log = (table: string, row: string) => `INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES (${table},${row});`;
  const defs = [
    { name: 'vcl_provenance_insert', sourceTable: 'vector_provenance',
      sql: `CREATE TRIGGER vcl_provenance_insert AFTER INSERT ON vector_provenance BEGIN ${log('NEW.vec_table', 'NEW.vec_rowid')} END` },
    { name: 'vcl_provenance_delete', sourceTable: 'vector_provenance',
      sql: `CREATE TRIGGER vcl_provenance_delete AFTER DELETE ON vector_provenance BEGIN ${log('OLD.vec_table', 'OLD.vec_rowid')} END` },
    { name: 'vcl_provenance_update', sourceTable: 'vector_provenance',
      sql: `CREATE TRIGGER vcl_provenance_update AFTER UPDATE ON vector_provenance BEGIN ${log('OLD.vec_table', 'OLD.vec_rowid')} ${log('NEW.vec_table', 'NEW.vec_rowid')} END` },
  ];
  for (const [id, source] of Object.entries(VECTOR_SOURCES)) {
    const name = `vcl_${source.trigger}`, table = `'${id}'`;
    defs.push(
      { name: `${name}_insert`, sourceTable: source.table,
        sql: `CREATE TRIGGER ${name}_insert AFTER INSERT ON ${source.table} BEGIN ${log(table, 'NEW.id')} END` },
      { name: `${name}_delete`, sourceTable: source.table,
        sql: `CREATE TRIGGER ${name}_delete AFTER DELETE ON ${source.table} BEGIN ${log(table, 'OLD.id')} END` },
      { name: `${name}_update`, sourceTable: source.table,
        sql: `CREATE TRIGGER ${name}_update AFTER UPDATE OF embedding_status,id ON ${source.table}
          WHEN OLD.embedding_status IS NOT NEW.embedding_status OR OLD.id IS NOT NEW.id
          BEGIN ${log(table, 'OLD.id')} ${log(table, 'NEW.id')} END` });
  }
  return defs;
}
/** Missing or changed definitions. The log table's own prune trigger is part of its DDL and checked with it. */
export function missingCoverageLogTriggers(db: Database): ReturnType<typeof coverageLogTriggerDefinitions> {
  const stored = new Map(db.query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'vcl_%'").all().map(row => [row.name, row.sql]));
  return coverageLogTriggerDefinitions().filter(t => normalized(stored.get(t.name) ?? '') !== normalized(t.sql));
}
/** Installed wherever provenance triggers are (installProvenanceTriggers); a source-table rebuild drops its triggers.
 * Never installs before the log table exists, nor on a missing source table. Not a currency event: the log only
 * enables reuse of exact coverage, and while any trigger is missing the reference computation is used. */
export function installCoverageLogTriggers(db: Database): void {
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
  if (!tables.has('vector_coverage_log')) return;
  for (const trigger of missingCoverageLogTriggers(db)) {
    if (!tables.has(trigger.sourceTable)) continue;
    db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    db.exec(trigger.sql);
  }
}

/** 9f1a61e's two-pass computation: the fallback, and the reference the maintained form must equal. */
export function referenceCoverageCounts(db: Database, table: string, ids: { sql: string; params: unknown[] }): CoverageCounts {
  const total = db.query<{ count: number }, []>(`SELECT count(*) AS count FROM (${sourcedVectorRowidsSql(table)})`).get()?.count ?? 0;
  const eligible = ids.sql === NO_ELIGIBLE_ROWIDS_SQL ? 0 : db.query<{ count: number }, SQLQueryBindings[]>(`
    SELECT count(*) AS count FROM (${physicalVectorRowidsSql(table)}) WHERE rowid IN (${ids.sql})`).get(...ids.params as SQLQueryBindings[])?.count ?? 0;
  return { total, eligible };
}

interface Chunk { size: number; validity: Uint8Array; rowids: Uint8Array }
interface Group { space: string; binding: string | null; legacy: boolean }
interface Memo {
  /** DDL (DROP TABLE, a rebuilt source or vec0 table) removes rows without firing triggers: any schema change rebuilds. */
  schema: number;
  seq: number; tag: number | null;
  /** The log's high-water mark when taken; checked instead of a tag while seq is 0. */
  high: number | null;
  chunks: Map<number, Chunk>;
  /** Per rowid: 1 = physical. Only physical rowids carry meaningful st/grp. */
  inP: Uint8Array;
  /** Per rowid: 0 = no source row, 1 = source row not current, 2 = current. */
  st: Uint8Array;
  /** Per rowid: 0 = no provenance, else 1 + index into groups. */
  grp: Uint32Array;
  groups: Group[]; groupIndex: Map<string, number>;
  key: string | null; eligibleGroup: Uint8Array; total: number; eligible: number; ineligible: Set<number>;
  /** The connection that last built or advanced it. */
  owner: Database;
}
/** A file database's memos are shared by this process's connections to that file, because cross-project searches open
 * a fresh connection per call. Sharing assumes nothing about the other connection: every reuse validates schema, log
 * tag and chunks in the caller's own snapshot, exactly as for a later call on one connection. The exception is a memo
 * at log sequence 0, which has no tag to tell this file from another later placed at the same path; only the
 * connection that built it reuses it. Other databases (in-memory) keep memos per connection. */
const memos = new WeakMap<Database, Map<string, Memo>>();
const fileMemos = new Map<string, Map<string, Memo>>();
/** Files whose memos are kept, least recently used dropped first. */
const FILE_MEMO_LIMIT = 16;
function memoStore(db: Database): Map<string, Memo> {
  const file = db.filename;
  if (!file || file === ':memory:' || file.startsWith('file:')) {
    let store = memos.get(db);
    if (!store) { store = new Map(); memos.set(db, store); }
    return store;
  }
  const store = fileMemos.get(file) ?? new Map<string, Memo>();
  fileMemos.delete(file); fileMemos.set(file, store); // most recently used last
  while (fileMemos.size > FILE_MEMO_LIMIT) fileMemos.delete(fileMemos.keys().next().value!);
  return store;
}
const support = new WeakMap<Database, { schema: number; tables: Map<string, boolean> }>();
let observer: ((event: 'built' | 'replayed' | 'reference', table: string, changed?: number) => void) | null = null;
/** Test seam: reports which path answered. Not used by production code. */
export function observeCoverage(next: typeof observer): void { observer = next; }

class Unsupported extends Error {}

const schemaVersion = (db: Database) => db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version;
function supported(db: Database, table: string): boolean {
  const schema = schemaVersion(db);
  let entry = support.get(db);
  if (!entry || entry.schema !== schema) { entry = { schema, tables: new Map() }; support.set(db, entry); }
  const known = entry.tables.get(table);
  if (known !== undefined) return known;
  let ok = false;
  try {
    const family = vectorFamily(table);
    ok = !!family && table in VECTOR_SOURCES && (family.storage.kind ?? 'vec0') === 'vec0' && !family.storage.binding
      && !!db.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='vcl_prune'").get()
      // This family's source triggers and the provenance triggers; another family's missing trigger does not matter.
      && !missingCoverageLogTriggers(db).some(t => t.sourceTable === 'vector_provenance' || t.sourceTable === family.sourceTables[0])
      && db.query<{ v: string }, []>('SELECT vec_version() AS v').get()?.v === VEC0_LAYOUT_VERSION
      && db.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}_chunks') ORDER BY cid`).all()
        .map(r => r.name).join(',') === 'chunk_id,size,validity,rowids';
  } catch { ok = false; }
  entry.tables.set(table, ok);
  return ok;
}

function decode(chunk: Chunk, visit: (rowid: number) => void): void {
  const { size, validity, rowids } = chunk;
  if (!Number.isInteger(size) || size < 0 || validity.byteLength * 8 < size || rowids.byteLength !== size * 8) throw new Unsupported();
  const view = new DataView(rowids.buffer, rowids.byteOffset, rowids.byteLength);
  for (let i = 0; i < size; i++) {
    if (!(validity[i >> 3]! & (1 << (i & 7)))) continue;
    const rowid = view.getBigInt64(i * 8, true);
    if (rowid < 1n || rowid > BigInt(MAX_TRACKED_ROWID)) throw new Unsupported();
    visit(Number(rowid));
  }
}
function readChunks(db: Database, table: string): Map<number, Chunk> {
  const out = new Map<number, Chunk>();
  for (const [id, size, validity, rowids] of db.query(`SELECT chunk_id, size, validity, rowids FROM ${table}_chunks`).values() as [number, number, unknown, unknown][]) {
    if (!(validity instanceof Uint8Array) || !(rowids instanceof Uint8Array)) throw new Unsupported();
    out.set(id, { size, validity, rowids });
  }
  return out;
}
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength
  && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
function grow<T extends Uint8Array | Uint32Array>(array: T, need: number): T {
  if (need < array.length) return array;
  if (need > MAX_TRACKED_ROWID) throw new Unsupported();
  const next = new (array.constructor as new (n: number) => T)(Math.max(need + 1, array.length * 2));
  next.set(array); return next;
}
interface LogPosition { seq: number; tag: number | null; high: number | null }
/** The newest log entry, and the log's AUTOINCREMENT high-water mark (null before its first insert). The mark moves on
 * every insert, survives deletion of every entry and returns with a rollback. */
function latest(db: Database): LogPosition {
  const row = db.query<{ seq: number; tag: number }, []>('SELECT seq, tag FROM vector_coverage_log ORDER BY seq DESC LIMIT 1').get();
  const high = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'vector_coverage_log'").get()?.seq ?? null;
  return row ? { seq: row.seq, tag: row.tag, high } : { seq: 0, tag: null, high };
}
function groupOf(memo: Memo, space: string, binding: string | null, basis: string): number {
  const legacy = binding === null && basis === 'legacy', id = `${space}\u0000${binding ?? ''}\u0000${legacy ? 1 : 0}`;
  let index = memo.groupIndex.get(id);
  if (index === undefined) { index = memo.groups.length; memo.groups.push({ space, binding, legacy }); memo.groupIndex.set(id, index); memo.key = null; }
  return index + 1;
}

function build(db: Database, table: string): Memo {
  const source = VECTOR_SOURCES[table as keyof typeof VECTOR_SOURCES].table;
  const { seq, tag, high } = latest(db);
  const chunks = readChunks(db, table);
  const physical: number[] = [];
  for (const chunk of chunks.values()) decode(chunk, rowid => physical.push(rowid));
  let max = 0; for (const r of physical) if (r > max) max = r;
  const memo: Memo = { schema: schemaVersion(db), seq, tag, high, chunks, inP: new Uint8Array(max + 1), st: new Uint8Array(max + 1), grp: new Uint32Array(max + 1),
    groups: [], groupIndex: new Map(), key: null, eligibleGroup: new Uint8Array(0), total: 0, eligible: 0, ineligible: new Set(), owner: db };
  for (const r of physical) { if (memo.inP[r]) throw new Unsupported(); memo.inP[r] = 1; } // a rowid valid twice is not this layout
  for (const [id, current] of db.query(`SELECT id, embedding_status = 'complete' FROM ${source}`).values() as [number, number][]) {
    if (id >= 1 && id <= max && memo.inP[id]) memo.st[id] = current ? 2 : 1;
  }
  for (const [r, space, binding, basis] of db.query('SELECT vec_rowid, space_id, execution_binding, basis FROM vector_provenance WHERE vec_table = ?')
    .values(table) as [number, string, string | null, string][]) {
    if (r >= 1 && r <= max && memo.inP[r]) memo.grp[r] = groupOf(memo, space, binding, basis);
  }
  return memo;
}

/** Inputs of g(r) re-read for one rowid, in the caller's snapshot. */
function refresh(db: Database, memo: Memo, table: string, source: string, r: number): void {
  const status = db.query<{ c: number }, [number]>(`SELECT embedding_status = 'complete' AS c FROM ${source} WHERE id = ?`).get(r);
  memo.st[r] = !status ? 0 : status.c ? 2 : 1;
  const prov = db.query<{ space_id: string; execution_binding: string | null; basis: string }, [string, number]>(
    'SELECT space_id, execution_binding, basis FROM vector_provenance WHERE vec_table = ? AND vec_rowid = ?').get(table, r);
  memo.grp[r] = prov ? groupOf(memo, prov.space_id, prov.execution_binding, prov.basis) : 0;
}

interface Delta { now: LogPosition; logged: Set<number>; chunks: Map<number, Chunk>; leave: number[]; enter: number[] }
/** Reads what changed since the memo, in the caller's snapshot, without applying it; null means rebuild. */
function delta(db: Database, memo: Memo, table: string): Delta | null {
  if (schemaVersion(db) !== memo.schema) return null;
  const now = latest(db);
  if (memo.seq > 0) {
    if (db.query<{ tag: number }, [number]>('SELECT tag FROM vector_coverage_log WHERE seq = ?').get(memo.seq)?.tag !== memo.tag) return null;
  } else if (now.high !== memo.high) return null; // taken from an empty log: any insert since, even one pruned or deleted
  if (now.seq < memo.seq) return null;
  const logged = new Set<number>();
  if (now.seq !== memo.seq) {
    for (const [r] of db.query('SELECT vec_rowid FROM vector_coverage_log WHERE seq > ? AND vec_table = ?').values(memo.seq, table) as [number][]) {
      logged.add(r);
      if (logged.size > REPLAY_LIMIT) return null;
    }
  }
  const chunks = readChunks(db, table);
  const leave: number[] = [], enter: number[] = [];
  for (const [id, chunk] of chunks) {
    const before = memo.chunks.get(id);
    if (before && before.size === chunk.size && sameBytes(before.validity, chunk.validity) && sameBytes(before.rowids, chunk.rowids)) continue;
    if (before) decode(before, r => leave.push(r));
    decode(chunk, r => enter.push(r));
  }
  for (const [id, before] of memo.chunks) if (!chunks.has(id)) decode(before, r => leave.push(r));
  if (leave.length + enter.length > REPLAY_LIMIT) return null;
  return { now, logged, chunks, leave, enter };
}
/** Applies a delta; returns the rowids whose contribution may differ, or null when the chunks contradict the memo. */
function apply(db: Database, memo: Memo, table: string, d: Delta): Set<number> | null {
  const source = VECTOR_SOURCES[table as keyof typeof VECTOR_SOURCES].table;
  let max = 0; for (const r of d.enter) if (r > max) max = r;
  memo.inP = grow(memo.inP, max); memo.st = grow(memo.st, max); memo.grp = grow(memo.grp, max);
  const was = new Map<number, number>(); // rowid -> inP before, for rowids the chunks moved
  for (const r of d.leave) { if (!memo.inP[r] || was.has(r)) return null; was.set(r, 1); memo.inP[r] = 0; }
  for (const r of d.enter) { if (memo.inP[r]) return null; if (!was.has(r)) was.set(r, 0); memo.inP[r] = 1; }
  memo.chunks = d.chunks; memo.seq = d.now.seq; memo.tag = d.now.tag; memo.high = d.now.high;
  const touched = new Set<number>(d.logged);
  for (const [r, before] of was) if (before !== memo.inP[r] || d.logged.has(r)) touched.add(r);
  for (const r of touched) if (r < memo.inP.length && memo.inP[r]) refresh(db, memo, table, source, r);
  return new Set([...touched, ...was.keys()]);
}
const contribution = (memo: Memo, r: number) => {
  if (r >= memo.inP.length || !memo.inP[r] || !memo.st[r]) return 0; // 0 = not counted
  return memo.st[r] === 2 && memo.grp[r] && memo.eligibleGroup[memo.grp[r] - 1] ? 2 : 1; // 2 = eligible, 1 = ineligible
};
function keyOf(table: string, ids: { sql: string; params: unknown[] }): { key: string; spaces: Set<string>; bindings: Set<string> } | null {
  if (ids.sql === NO_ELIGIBLE_ROWIDS_SQL) return { key: '\u0000none', spaces: new Set(), bindings: new Set() };
  const [t, spaces, bindings] = ids.params;
  if (ids.params.length !== 3 || t !== table || typeof spaces !== 'string' || typeof bindings !== 'string') return null;
  return { key: `${spaces}\u0000${bindings}`, spaces: new Set(JSON.parse(spaces) as string[]), bindings: new Set(JSON.parse(bindings) as string[]) };
}
function rekey(memo: Memo, key: NonNullable<ReturnType<typeof keyOf>>): void {
  memo.eligibleGroup = Uint8Array.from(memo.groups, g => key.spaces.has(g.space) && (g.binding === null ? g.legacy : key.bindings.has(g.binding)) ? 1 : 0);
  memo.key = key.key; memo.total = 0; memo.eligible = 0; memo.ineligible = new Set();
  for (let r = 1; r < memo.inP.length; r++) {
    const c = contribution(memo, r);
    if (c) { memo.total++; if (c === 2) memo.eligible++; else memo.ineligible.add(r); }
  }
}

/** Exact coverage for `ids`, an unscoped eligibleRowidsSql for this table, in one snapshot of the caller's view. */
export function coverage(db: Database, table: string, ids: { sql: string; params: unknown[] }): Coverage {
  const key = keyOf(table, ids);
  const reference = (): Coverage => { observer?.('reference', table); return { ...referenceCoverageCounts(db, table, ids), ineligible: null }; };
  if (!key || !supported(db, table)) return reference();
  let opened = false;
  const byTable = memoStore(db);
  let memo = byTable.get(table);
  byTable.delete(table); // re-stored only after this call completes
  if (memo && memo.owner !== db && memo.seq === 0) memo = undefined;
  try {
    db.exec('SAVEPOINT vector_coverage'); opened = true;
    const d = memo ? delta(db, memo, table) : null;
    if (memo && d) {
      // Contributions before the change, under the memo's own key; then apply, refresh and adjust.
      const keyed = memo.key === key.key;
      const rows = new Set<number>([...d.logged, ...d.leave, ...d.enter]);
      const before = keyed ? new Map([...rows].map(r => [r, contribution(memo!, r)])) : null;
      const touched = apply(db, memo, table, d);
      if (!touched) memo = undefined;
      else {
        observer?.('replayed', table, touched.size);
        if (!before || memo.key === null) rekey(memo, key); // new key, or a provenance group first seen: re-sum
        else for (const r of touched) {
          const was = before.get(r) ?? 0, now = contribution(memo, r);
          if (was === now) continue;
          if (was) { memo.total--; if (was === 2) memo.eligible--; else memo.ineligible.delete(r); }
          if (now) { memo.total++; if (now === 2) memo.eligible++; else memo.ineligible.add(r); }
        }
      }
    } else memo = undefined;
    if (!memo) { memo = build(db, table); observer?.('built', table); rekey(memo, key); }
    db.exec('RELEASE vector_coverage'); opened = false;
    memo.owner = db;
    byTable.set(table, memo);
    const list = memo.ineligible.size > INELIGIBLE_LIST_LIMIT ? null : [...memo.ineligible].sort((a, b) => a - b);
    return { total: memo.total, eligible: memo.eligible, ineligible: list };
  } catch (error) {
    if (opened) { try { db.exec('ROLLBACK TO vector_coverage; RELEASE vector_coverage'); } catch { /* caller owns connection failure */ } }
    if (error instanceof Unsupported) return reference();
    throw error;
  }
}