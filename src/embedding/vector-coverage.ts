/** CP-stm-106 G-PERF follow-up: exact meaning coverage without a population count on every call.
 *
 * Coverage is a sum over physical vectors r of g(r) = (sourced(r), eligible(r)): total counts physical vectors with a
 * source row, eligible those whose provenance is in an eligible space with an admitted binding and whose source row is
 * current, and the ineligible set I = sourced and not eligible. 9f1a61e recounted the whole population twice per call.
 *
 * Here each connection (for a file database, this process; see memoStore) keeps g's inputs per physical rowid and
 * refreshes only rowids that may have changed:
 * - source rows and provenance change only through writes that fire vector_coverage_log triggers (any writer, any
 *   connection; REPLACE conflict victims and key changes through any rowid alias included, see
 *   coverageLogTriggerDefinitions); the log is read in the caller's snapshot;
 * - physical vectors cannot carry triggers (vec0 shadow tables refuse them), so every call re-reads the vec0 chunk
 *   records and diffs them against the previous read: a changed chunk's rowids are re-checked;
 * - the eligibility key (spaces, bindings) is read fresh by the caller on every call; a new key re-sums the inputs.
 * A memo is trusted only if the log entry it last applied still exists with the same random tag. A rollback (the
 * connection's own or a savepoint's) removes entries after it and lets their sequence numbers be reused with new tags,
 * and pruning removes old entries; either way the memo is rebuilt. Unsupported databases (no log or triggers, another
 * sqlite-vec layout, unusual rowids) use 9f1a61e's two-pass computation unchanged.
 */
import type { Database, SQLQueryBindings, Statement } from 'bun:sqlite';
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

/** The log keeps its last 65536 entries; whatever else is missing, this trigger alone bounds it (it is restored with the
 * input triggers). */
const PRUNE_TRIGGER_SQL = `CREATE TRIGGER vcl_prune AFTER INSERT ON vector_coverage_log WHEN NEW.seq % 1024 = 0
BEGIN DELETE FROM vector_coverage_log WHERE seq <= NEW.seq - 65536; END`;
/** Migration 18's log DDL (schema.ts VECTOR_PROVENANCE_DDL). The random tag lets a reader detect rollback-reused
 * sequence numbers. */
export const COVERAGE_LOG_DDL = `CREATE TABLE IF NOT EXISTS vector_coverage_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, vec_table TEXT NOT NULL, vec_rowid INTEGER NOT NULL,
  tag INTEGER NOT NULL DEFAULT (random())
) STRICT;
${PRUNE_TRIGGER_SQL.replace('CREATE TRIGGER', 'CREATE TRIGGER IF NOT EXISTS')};`;

/** Statements live only for the outermost exported call that prepared them: prepared once per SQL text, reused within
 * the call, finalized before it returns, whatever it returns or throws. Not the connection's `db.query` cache: Bun keeps
 * only a connection's first 20 distinct `query` statements and finalizes only those on close; any later one is
 * finalized by garbage collection alone, and until then the closed connection keeps its database file open (on Windows,
 * renaming, moving or restoring it fails EBUSY). Cross-project searches open a connection per call and reach this module
 * through meaningUsable and eligibleCutSql, so it must leave nothing prepared behind. */
const scopes = new WeakMap<Database, Map<string, Statement>>();
function scoped<T>(db: Database, run: () => T): T {
  if (scopes.has(db)) return run(); // nested in an exported call that owns the statements
  const statements = new Map<string, Statement>();
  scopes.set(db, statements);
  try { return run(); } finally {
    scopes.delete(db);
    for (const statement of statements.values()) statement.finalize();
  }
}
function query<R = unknown, P extends SQLQueryBindings[] = SQLQueryBindings[]>(db: Database, sql: string): Statement<R, P> {
  const statements = scopes.get(db);
  if (!statements) throw new Error('vector-coverage: statement prepared outside a scoped call');
  let statement = statements.get(sql);
  if (!statement) { statement = db.prepare(sql); statements.set(sql, statement); }
  return statement as unknown as Statement<R, P>;
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** Uniqueness constraints of `table` besides its rowid, as column lists: with the rowid, the only ways a REPLACE
 * conflict deletes a row. The victim triggers match a constraint by plain column equality, so only constraints that
 * equality models exactly or over-approximates are admitted. Fail closed (null: the families that read this table
 * use the reference computation, before and after any reinstall) on any unique index that:
 * - has a WHERE clause: a write that only changes its predicate can delete a row without assigning a key column;
 * - compares a key with a collation other than BINARY: BINARY-equal keys are equal under every column collation, so
 *   column equality finds a BINARY index's victims (perhaps more), but under e.g. a NOCASE index it can miss them;
 * - has a key that is an expression, the rowid, or a generated column (no plain NEW value to compare).
 * Other unique-index features cannot delete rows on REPLACE beyond these keys. */
function uniqueKeys(db: Database, table: string): string[][] | null {
  const keys: string[][] = [];
  const generated = new Set(query<{ name: string }, [string]>(db, 'SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)').all(table).map(c => c.name));
  for (const index of query<{ name: string; unique: number; partial: number }, [string]>(db,
    'SELECT name, "unique", partial FROM pragma_index_list(?) ORDER BY name').all(table)) {
    if (!index.unique) continue;
    if (index.partial) return null;
    const columns = query<{ cid: number; name: string | null; coll: string | null }, [string]>(db,
      'SELECT cid, name, coll FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno').all(index.name);
    if (!columns.length || columns.some(c => c.cid < 0 || !c.name || generated.has(c.name) || (c.coll ?? '').toUpperCase() !== 'BINARY')) return null;
    keys.push(columns.map(c => c.name!));
  }
  return keys;
}

interface TriggerDefinition { name: string; sourceTable: string; sql: string }
/** Every name an UPDATE can use for `table`'s rowid: its INTEGER PRIMARY KEY column, if any, and the three aliases.
 * SQLite matches an `UPDATE OF` column list against the names in the SET clause, so a trigger watching the key must list
 * them all (`UPDATE OF id` alone misses `SET rowid=`). */
function rowidNames(db: Database, table: string): string[] {
  const pk = query<{ name: string; type: string }, [string]>(db, 'SELECT name, type FROM pragma_table_info(?) WHERE pk > 0').all(table);
  return [...(pk.length === 1 && pk[0]!.type.toUpperCase() === 'INTEGER' ? [pk[0]!.name] : []), 'rowid', '_rowid_', 'oid'];
}
/** Triggers that write to vector_coverage_log every row whose coverage inputs (source status and existence, provenance)
 * may change, whatever statement changes them, plus the log's prune trigger:
 * - AFTER INSERT / DELETE log the row; AFTER UPDATE logs it when its status or key changes, watching every spelling of
 *   the key (rowidNames). Updates of other columns fire nothing, so access tracking pays no trigger cost.
 * - A REPLACE conflict deletes rows without firing DELETE triggers (SAMS connections keep recursive_triggers OFF, as do
 *   other writers by default), so BEFORE INSERT, and BEFORE UPDATE of a uniqueness constraint's columns, log every row
 *   that constraint could make the victim. A source row's rowid victim has the new row's own key, which the AFTER
 *   trigger logs; provenance is keyed by (vec_table,vec_rowid), so its rowid (pid) victim is logged here too. Logging a
 *   row that is not deleted (no conflict, OR IGNORE) only refreshes it.
 * - Foreign-key cascades fire the child's DELETE / UPDATE triggers (with recursive_triggers OFF too).
 * The definitions follow the live schema's uniqueness constraints; a later constraint changes them, and a mismatch makes
 * the affected families use the reference computation until the next install. A constraint the victim triggers cannot
 * model (see uniqueKeys) keeps those families there after reinstall too. */
export function coverageLogTriggerDefinitions(db: Database): TriggerDefinition[] { return scoped(db, () => definitions(db)); }
function definitions(db: Database): TriggerDefinition[] {
  const log = (rows: string) => `INSERT INTO vector_coverage_log(vec_table,vec_rowid) ${rows};`;
  const columns = (names: string[]) => [...new Set(names)].map(quoted).join(',');
  const defs: TriggerDefinition[] = [{ name: 'vcl_prune', sourceTable: 'vector_coverage_log', sql: PRUNE_TRIGGER_SQL }];
  /** keyColumns: a constraint on exactly this set of columns names only rows with the new row's own key (logged after).
   * Compared as distinct sets: an index repeating one column, e.g. (vec_table, vec_table), is not this key. */
  const victims = (prefix: string, table: string, key: (row: string) => string, rowidVictims: boolean, keyColumns: string[] = []) => {
    const all = uniqueKeys(db, table);
    if (!all) return; // supported() refuses this table's families
    const same = (cols: string[]) => { const distinct = new Set(cols); return distinct.size === keyColumns.length && keyColumns.every(c => distinct.has(c)); };
    const keys = all.filter(cols => !same(cols));
    // A REPLACE stores a NOT NULL column's default in place of an explicit NULL only after BEFORE triggers have seen
    // NEW = NULL. When such a key column is NULL, a second match takes any value of it (an over-approximation that runs
    // only then: its NULL test does not depend on the table, so SQLite evaluates it once, before any row is read).
    const defaulted = new Set(query<{ name: string }, [string]>(db,
      'SELECT name FROM pragma_table_info(?) WHERE "notnull" = 1 AND dflt_value IS NOT NULL').all(table).map(c => c.name));
    const equal = (c: string) => `v.${quoted(c)} = NEW.${quoted(c)}`;
    const matches: string[] = [];
    for (const cols of keys) {
      matches.push(cols.map(equal).join(' AND '));
      const substituted = cols.filter(c => defaulted.has(c));
      if (substituted.length) matches.push([`(${substituted.map(c => `NEW.${quoted(c)} IS NULL`).join(' OR ')})`,
        ...cols.map(c => substituted.includes(c) ? `(${equal(c)} OR NEW.${quoted(c)} IS NULL)` : equal(c))].join(' AND '));
    }
    if (rowidVictims) matches.push('v.rowid = NEW.rowid');
    if (!matches.length) return;
    const select = (extra: string) => matches.map(match => `SELECT ${key('v')} FROM ${table} v WHERE ${match}${extra}`).join(' UNION ALL ');
    const watched = [...keys.flat(), ...(rowidVictims ? rowidNames(db, table) : [])];
    // No WHEN: a key comparison there would use the column's collation, which can call two keys equal that a BINARY
    // index distinguishes. The OF list already limits it to statements that assign a key column.
    defs.push(
      { name: `${prefix}_victims_insert`, sourceTable: table,
        sql: `CREATE TRIGGER ${prefix}_victims_insert BEFORE INSERT ON ${table} BEGIN ${log(select(''))} END` },
      { name: `${prefix}_victims_update`, sourceTable: table,
        sql: `CREATE TRIGGER ${prefix}_victims_update BEFORE UPDATE OF ${columns(watched)} ON ${table}
          BEGIN ${log(select(' AND v.rowid IS NOT OLD.rowid'))} END` });
  };
  const provenance = (row: string) => `${row}.vec_table,${row}.vec_rowid`;
  defs.push(
    { name: 'vcl_provenance_insert', sourceTable: 'vector_provenance',
      sql: `CREATE TRIGGER vcl_provenance_insert AFTER INSERT ON vector_provenance BEGIN ${log(`VALUES (${provenance('NEW')})`)} END` },
    { name: 'vcl_provenance_delete', sourceTable: 'vector_provenance',
      sql: `CREATE TRIGGER vcl_provenance_delete AFTER DELETE ON vector_provenance BEGIN ${log(`VALUES (${provenance('OLD')})`)} END` },
    // No production writer updates provenance in place; any update is logged.
    { name: 'vcl_provenance_update', sourceTable: 'vector_provenance',
      sql: `CREATE TRIGGER vcl_provenance_update AFTER UPDATE ON vector_provenance BEGIN ${log(`VALUES (${provenance('OLD')})`)} ${log(`VALUES (${provenance('NEW')})`)} END` });
  victims('vcl_provenance', 'vector_provenance', provenance, true, ['vec_table', 'vec_rowid']);
  for (const [id, source] of Object.entries(VECTOR_SOURCES)) {
    const name = `vcl_${source.trigger}`, family = `'${id}'`;
    defs.push(
      { name: `${name}_insert`, sourceTable: source.table,
        sql: `CREATE TRIGGER ${name}_insert AFTER INSERT ON ${source.table} BEGIN ${log(`VALUES (${family},NEW.rowid)`)} END` },
      { name: `${name}_delete`, sourceTable: source.table,
        sql: `CREATE TRIGGER ${name}_delete AFTER DELETE ON ${source.table} BEGIN ${log(`VALUES (${family},OLD.rowid)`)} END` },
      { name: `${name}_update`, sourceTable: source.table,
        sql: `CREATE TRIGGER ${name}_update AFTER UPDATE OF ${columns(['embedding_status', ...rowidNames(db, source.table)])} ON ${source.table}
          WHEN OLD.embedding_status IS NOT NEW.embedding_status OR OLD.rowid IS NOT NEW.rowid
          BEGIN ${log(`VALUES (${family},OLD.rowid)`)} ${log(`VALUES (${family},NEW.rowid)`)} END` });
    victims(name, source.table, row => `${family},${row}.rowid`, false);
  }
  return defs;
}
/** Missing or changed definitions, the prune trigger included. */
export function missingCoverageLogTriggers(db: Database): TriggerDefinition[] { return scoped(db, () => missing(db)); }
function missing(db: Database): TriggerDefinition[] {
  const stored = new Map(query<{ name: string; sql: string }, []>(db,
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'vcl_%'").all().map(row => [row.name, row.sql]));
  return definitions(db).filter(t => normalized(stored.get(t.name) ?? '') !== normalized(t.sql));
}
/** Installed wherever provenance triggers are (installProvenanceTriggers) and at startup; a source-table rebuild drops
 * its triggers, and a missing or altered prune trigger is restored here too. Never installs before the log table exists,
 * nor on a missing source table. Not a currency event: the log only enables reuse of exact coverage, and while any
 * trigger is missing the reference computation is used. */
export function installCoverageLogTriggers(db: Database): void { scoped(db, () => install(db)); }
function install(db: Database): void {
  const tables = new Set(query<{ name: string }, []>(db, "SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
  if (!tables.has('vector_coverage_log')) return;
  for (const trigger of missing(db)) {
    if (!tables.has(trigger.sourceTable)) continue;
    db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    db.exec(trigger.sql);
  }
}

/** 9f1a61e's two-pass computation: the fallback, and the reference the maintained form must equal. */
export function referenceCoverageCounts(db: Database, table: string, ids: { sql: string; params: unknown[] }): CoverageCounts {
  return scoped(db, () => referenceCounts(db, table, ids));
}
function referenceCounts(db: Database, table: string, ids: { sql: string; params: unknown[] }): CoverageCounts {
  const total = query<{ count: number }, []>(db, `SELECT count(*) AS count FROM (${sourcedVectorRowidsSql(table)})`).get()?.count ?? 0;
  const eligible = ids.sql === NO_ELIGIBLE_ROWIDS_SQL ? 0 : query<{ count: number }, SQLQueryBindings[]>(db, `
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
  /** The connection that last built or advanced it; weak, so the process-wide store never keeps a closed per-call
   * connection alive. */
  owner: WeakRef<Database>;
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

const schemaVersion = (db: Database) => query<{ schema_version: number }, []>(db, 'PRAGMA schema_version').get()!.schema_version;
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
      // Every uniqueness constraint of the inputs is one the victim triggers model (uniqueKeys fails closed otherwise).
      && uniqueKeys(db, 'vector_provenance') !== null && uniqueKeys(db, family.sourceTables[0]!) !== null
      // The prune, provenance and this family's source triggers, each exactly as defined; another family's missing
      // trigger does not matter.
      && !missing(db).some(t => ['vector_coverage_log', 'vector_provenance', family.sourceTables[0]].includes(t.sourceTable))
      && query<{ v: string }, []>(db, 'SELECT vec_version() AS v').get()?.v === VEC0_LAYOUT_VERSION
      && query<{ name: string }, []>(db, `SELECT name FROM pragma_table_info('${table}_chunks') ORDER BY cid`).all()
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
  for (const [id, size, validity, rowids] of query(db, `SELECT chunk_id, size, validity, rowids FROM ${table}_chunks`).values() as [number, number, unknown, unknown][]) {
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
  const next = new (array.constructor as new (n: number) => T)(Math.min(Math.max(need + 1, array.length * 2), MAX_TRACKED_ROWID + 1));
  next.set(array); return next;
}
interface LogPosition { seq: number; tag: number | null; high: number | null }
/** The newest log entry, and the log's AUTOINCREMENT high-water mark (null before its first insert). The mark moves on
 * every insert, survives deletion of every entry and returns with a rollback. */
function latest(db: Database): LogPosition {
  const row = query<{ seq: number; tag: number }, []>(db, 'SELECT seq, tag FROM vector_coverage_log ORDER BY seq DESC LIMIT 1').get();
  const high = query<{ seq: number }, []>(db, "SELECT seq FROM sqlite_sequence WHERE name = 'vector_coverage_log'").get()?.seq ?? null;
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
    groups: [], groupIndex: new Map(), key: null, eligibleGroup: new Uint8Array(0), total: 0, eligible: 0, ineligible: new Set(), owner: new WeakRef(db) };
  for (const r of physical) { if (memo.inP[r]) throw new Unsupported(); memo.inP[r] = 1; } // a rowid valid twice is not this layout
  for (const [id, current] of query(db, `SELECT id, embedding_status = 'complete' FROM ${source}`).values() as [number, number][]) {
    if (id >= 1 && id <= max && memo.inP[id]) memo.st[id] = current ? 2 : 1;
  }
  for (const [r, space, binding, basis] of query(db, 'SELECT vec_rowid, space_id, execution_binding, basis FROM vector_provenance WHERE vec_table = ?')
    .values(table) as [number, string, string | null, string][]) {
    if (r >= 1 && r <= max && memo.inP[r]) memo.grp[r] = groupOf(memo, space, binding, basis);
  }
  return memo;
}

/** Inputs of g(r) re-read for one rowid, in the caller's snapshot. */
function refresh(db: Database, memo: Memo, table: string, source: string, r: number): void {
  const status = query<{ c: number }, [number]>(db, `SELECT embedding_status = 'complete' AS c FROM ${source} WHERE id = ?`).get(r);
  memo.st[r] = !status ? 0 : status.c ? 2 : 1;
  const prov = query<{ space_id: string; execution_binding: string | null; basis: string }, [string, number]>(db,
    'SELECT space_id, execution_binding, basis FROM vector_provenance WHERE vec_table = ? AND vec_rowid = ?').get(table, r);
  memo.grp[r] = prov ? groupOf(memo, prov.space_id, prov.execution_binding, prov.basis) : 0;
}

interface Delta { now: LogPosition; logged: Set<number>; chunks: Map<number, Chunk>; leave: number[]; enter: number[] }
/** Reads what changed since the memo, in the caller's snapshot, without applying it; null means rebuild. */
function delta(db: Database, memo: Memo, table: string): Delta | null {
  if (schemaVersion(db) !== memo.schema) return null;
  const now = latest(db);
  if (memo.seq > 0) {
    if (query<{ tag: number }, [number]>(db, 'SELECT tag FROM vector_coverage_log WHERE seq = ?').get(memo.seq)?.tag !== memo.tag) return null;
  } else if (now.high !== memo.high) return null; // taken from an empty log: any insert since, even one pruned or deleted
  if (now.seq < memo.seq) return null;
  const logged = new Set<number>();
  if (now.seq !== memo.seq) {
    for (const [r] of query(db, 'SELECT vec_rowid FROM vector_coverage_log WHERE seq > ? AND vec_table = ?').values(memo.seq, table) as [number][]) {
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

/** CP-stm-125 S1: whether coverage() maintains a memo for this table and so can list its ineligible rowids. Otherwise
 * coverage() always answers with the two-pass reference counts and a null list; a caller that needs only the list (a KNN
 * cut, eligibleCutSql) can skip it. Same check as coverage() makes, so the two never disagree. */
export function coverageListsIneligible(db: Database, table: string): boolean {
  return scoped(db, () => supported(db, table));
}

/** Exact coverage for `ids`, an unscoped eligibleRowidsSql for this table, in one snapshot of the caller's view. */
export function coverage(db: Database, table: string, ids: { sql: string; params: unknown[] }): Coverage {
  return scoped(db, () => coverageIn(db, table, ids));
}
function coverageIn(db: Database, table: string, ids: { sql: string; params: unknown[] }): Coverage {
  const key = keyOf(table, ids);
  const reference = (): Coverage => { observer?.('reference', table); return { ...referenceCounts(db, table, ids), ineligible: null }; };
  if (!key || !supported(db, table)) return reference();
  let opened = false;
  const byTable = memoStore(db);
  let memo = byTable.get(table);
  byTable.delete(table); // re-stored only after this call completes
  if (memo && memo.owner.deref() !== db && memo.seq === 0) memo = undefined;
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
    if (memo.owner.deref() !== db) memo.owner = new WeakRef(db);
    byTable.set(table, memo);
    const list = memo.ineligible.size > INELIGIBLE_LIST_LIMIT ? null : [...memo.ineligible].sort((a, b) => a - b);
    return { total: memo.total, eligible: memo.eligible, ineligible: list };
  } catch (error) {
    if (opened) { try { db.exec('ROLLBACK TO vector_coverage; RELEASE vector_coverage'); } catch { /* caller owns connection failure */ } }
    if (error instanceof Unsupported) return reference();
    throw error;
  }
}