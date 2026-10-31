/**
 * CP-stm-108 C14a: raw state-entry lead and piece vectors per vector space, for OWL production (CP-114) and the start
 * lane. Contract: Artifacts_Agents/relay-files/2026-10-31T13-45_report_cp108-state-vector-accessor-contract.md (v1.3).
 * Pure read: no provider, broker or tool imports. Callers compute their own cosines; arrays are read-only views into a
 * shared cache and must not be mutated.
 *
 * Immutable by identity (v1.3 §2.7): every lead vector and every piece set's vectors and spans own a separate buffer,
 * and nothing here ever writes into an array after creating it. A row whose stored bytes change (a same-content
 * re-embedding included: its provenance or piece-set row is rewritten, which the coverage log records) is re-read into
 * new arrays and the cache entry replaced, so arrays returned earlier keep their bytes; an unchanged row keeps serving
 * the same array, so callers may key derived values (OWL's Float64 norms) on identity plus offset.
 *
 * Cost (contract §2.9). A process-wide cache holds, per (database, lead table, space), every eligible lead vector, every
 * complete piece set and each such row's content SHA-256 and UTF-16 length. Each call validates it in the caller's
 * snapshot with O(1) metadata reads (schema_version; the coverage log's newest entry, the cached position's random tag
 * and the AUTOINCREMENT mark; the eligibility key) and then re-reads only the rows logged since (O(changed rows)):
 * provenance changes (vcl_provenance_*), the family's own population/text triggers and its piece-set triggers all write
 * to vector_coverage_log in the writer's transaction. A rolled-back writer's log entries vanish or have their sequence
 * numbers reused under new tags, so a cache built inside a write transaction that later rolls back never validates in
 * another snapshot. The first call per database loads the set (one vec0 scan); later calls never scan a vector table.
 * Without the log or its triggers, a call reads only the requested rows directly. A bounded LRU keeps the total under
 * STATE_VECTOR_CACHE_BUDGET_BYTES.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { calibrationForSpace } from './space-calibration.js';
import { consumerFamilies, PIECE_THRESHOLD_UNITS, PIECES_CHUNKER_VERSION, vectorConsumersAvailable, type ConsumerFamily } from './space-families.js';
import { vectorFamily } from './vector-family.js';
import {
  eligibleRowidsSql, eligibleSpaces, familyIntegrityGate, tableActiveSpace, triggerNamesPresent, triggersInstalled, vectorProvenanceAvailable,
  type MeaningSkipReason, type VectorSpace,
} from './vector-space.js';
import { NO_ELIGIBLE_ROWIDS_SQL } from './vector-coverage.js';
import { ENTRY_TYPES } from '../types.js';

/** One state family set (lead, and pieces where the space has them) in one space of one database. */
export interface StateSpaceStatus {
  /** Full CP-106 space ID, e.g. 'Qwen3-Embedding-8B/q8_0/tq1@<16 hex>'. */
  readonly spaceId: string;
  /** e.g. 'Qwen3-Embedding-8B/q8_0/tq1', 'nomic-embed-text-v1.5/fp16/tp1'. */
  readonly label: string;
  /** 1024 (8B), 768 (nomic). */
  readonly dims: number;
  /** active: this project's state consumer reads it; retained: kept current for rollback and mixed calls. */
  readonly role: 'active' | 'retained';
  /** A calibration record exists for this space (CP-108 2.7). */
  readonly qualified: boolean;
  /** False for nomic (no pieces family). */
  readonly hasPieces: boolean;
  /** Eligible rows without a current lead vector (catching up). */
  readonly leadPending: number;
  /** Eligible rows over 2,048 UTF-16 units without a complete current piece set. */
  readonly longWithoutPieces: number;
}

export interface StateVectorRequestRow {
  readonly id: number;
  /** sha256(content, 'utf8') of the content the caller is scoring; a mismatch withholds the row's vectors. */
  readonly contentSha256?: string;
}

export interface StatePieces {
  /** At least 2. */
  readonly n: number;
  /** n * dims float32, row-major, chunk_index order. */
  readonly vectors: Float32Array;
  /** 2n: [start_unit, end_unit) per piece, UTF-16 offsets into content. */
  readonly spans: Uint32Array;
}

export interface StateVectors {
  /** sha256(content, 'utf8') of the exact raw content these vectors were made from. */
  readonly contentSha256: string;
  readonly lead: Float32Array | null;
  readonly pieces: StatePieces | null;
}

export type StateVectorRead =
  | {
    readonly ok: true;
    readonly spaceId: string;
    readonly dims: number;
    /** undefined: the row was not requested. */
    get(id: number): StateVectors | undefined;
    readonly counts: {
      readonly requested: number;
      readonly lead: number;
      readonly longWithPieces: number;
      readonly longWithoutPieces: number;
      readonly shaRefused: number;
    };
  }
  | { readonly ok: false; readonly reason: MeaningSkipReason };

/** Process-wide cache budget across databases (bytes of vectors, spans and per-row metadata). */
export const STATE_VECTOR_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;
/** More logged rows than this since the cached position rebuild rather than replay. */
const REPLAY_LIMIT = 20_000;
const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const NO_SPACE = Object.freeze({ dims: 0, label: '', textPreparation: '' });

// ─── Which sets this database maintains ─────────────────────────────────────

interface StateSet {
  readonly role: 'active' | 'retained';
  readonly lead: string;
  readonly pieces: string | null;
  readonly legacy: boolean;
  readonly spaceId: string;
  readonly label: string;
  readonly dims: number;
  readonly textPreparation: string;
}
function spaceRow(db: Database, spaceId: string): { dims: number; label: string; textPreparation: string } {
  const row = db.query<{ dimensions: number | null; label: string | null; text_preparation: string | null }, [string]>(
    'SELECT dimensions, label, text_preparation FROM vector_spaces WHERE space_id=?').get(spaceId);
  return row?.dimensions && row.label && row.text_preparation
    ? { dims: row.dimensions, label: row.label, textPreparation: row.text_preparation } : NO_SPACE;
}
/** Readable sets (active and retained; a filling target is not readable), and every role's set for space matching. */
function stateFamilies(db: Database) {
  // v1.2 §2.11: before migration 21 the legacy nomic family is this database's active set.
  const families: ConsumerFamily[] = vectorConsumersAvailable(db) ? consumerFamilies(db, 'state')
    : [{ role: 'active', table: 'vec_state_entries', spaceId: tableActiveSpace(db, 'vec_state_entries'), legacy: true, set: null,
      parked: false, present: tableExists(db, 'vec_state_entries') }];
  return families.flatMap(family => {
    if (!family.spaceId) return [];
    const compiled = family.set?.space;
    const meta = compiled ? { dims: compiled.dimensions, label: compiled.label, textPreparation: compiled.textPreparation } : spaceRow(db, family.spaceId);
    return [{ family, set: { role: family.role === 'retained' ? 'retained' as const : 'active' as const, lead: family.table,
      pieces: family.set?.pieces ?? null, legacy: family.legacy, spaceId: family.spaceId, ...meta } satisfies StateSet }];
  });
}
const tableExists = (db: Database, table: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const queryPreparationFor = (textPreparation: string) => textPreparation === 'tq1' ? 'qi1' : textPreparation;

// ─── Coverage-log position and the incremental cache ───────────────────────

interface LogPosition { seq: number; tag: number | null; high: number | null }
function logAvailable(db: Database): boolean { return tableExists(db, 'vector_coverage_log'); }
function latest(db: Database): LogPosition {
  const row = db.query<{ seq: number; tag: number }, []>('SELECT seq, tag FROM vector_coverage_log ORDER BY seq DESC LIMIT 1').get();
  const high = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name='vector_coverage_log'").get()?.seq ?? null;
  return row ? { seq: row.seq, tag: row.tag, high } : { seq: 0, tag: null, high };
}
/** Replay is complete only while every trigger that logs this set's changes is installed: CP-106's provenance log
 * triggers, and either nomic's coverage-log triggers on state_entries (legacy) or the family's own definitions. */
const PROVENANCE_LOG = ['vcl_provenance_insert', 'vcl_provenance_delete', 'vcl_provenance_update'];
const NOMIC_STATE_LOG = ['vcl_state_insert', 'vcl_state_delete', 'vcl_state_update'];
function replaySupported(db: Database, set: StateSet): boolean {
  if (!logAvailable(db)) return false;
  if (!triggerNamesPresent(db, set.legacy ? [...PROVENANCE_LOG, ...NOMIC_STATE_LOG] : PROVENANCE_LOG)) return false;
  return set.legacy || triggersInstalled(db, vectorFamily(set.lead)?.invalidation ?? []);
}
/** Rows of this set logged after `seq`, or null past the replay limit. */
function loggedSince(db: Database, set: StateSet, seq: number): Set<number> | null {
  const changed = new Set<number>();
  for (const { r } of db.query<{ r: number }, [number, string, string]>(`SELECT vec_rowid AS r FROM vector_coverage_log
    WHERE seq > ? AND vec_table IN (?, ?)`).all(seq, set.lead, set.pieces ?? set.lead)) {
    changed.add(r);
    if (changed.size > REPLAY_LIMIT) return null;
  }
  return changed;
}
/** The cached position still names the same log history in this snapshot. */
function positionHolds(db: Database, cached: LogPosition, now: LogPosition, sameOwner: boolean): boolean {
  if (now.seq < cached.seq) return false;
  if (cached.seq > 0) return db.query<{ tag: number }, [number]>('SELECT tag FROM vector_coverage_log WHERE seq=?').get(cached.seq)?.tag === cached.tag;
  return sameOwner && now.high === cached.high; // an empty log has no tag: only the connection that read it reuses it
}

interface RowFacts { sha: string; units: number }
interface Memo {
  schema: number; pos: LogPosition; eligibleKey: string; owner: WeakRef<Database>;
  leads: Map<number, Float32Array>;
  pieces: Map<number, StatePieces>;
  facts: Map<number, RowFacts>;
  bytes: number;
}
const memos = new Map<string, Memo>();
const memoryIds = new WeakMap<Database, string>();
let memoryCounter = 0;
function databaseKey(db: Database): string {
  const file = db.filename;
  if (file && file !== ':memory:' && !file.startsWith('file:')) return `file:${file}`;
  let id = memoryIds.get(db);
  if (!id) { id = `mem:${++memoryCounter}`; memoryIds.set(db, id); }
  return id;
}
let totalBytes = 0;
function remember(key: string, memo: Memo): void {
  const previous = memos.get(key);
  if (previous) { totalBytes -= previous.bytes; memos.delete(key); }
  memos.set(key, memo); totalBytes += memo.bytes;
  for (const [other, old] of memos) {
    if (totalBytes <= STATE_VECTOR_CACHE_BUDGET_BYTES || other === key) break;
    memos.delete(other); totalBytes -= old.bytes;
  }
}
/** Test seam: which path answered, and how many rows it re-read. Not used by production code. */
let observer: ((event: 'built' | 'replayed' | 'reused' | 'direct', rows: number) => void) | null = null;
export function observeStateVectors(next: typeof observer): void { observer = next; }
/** Test seam: forget every cached set. */
export function resetStateVectorCache(): void { memos.clear(); totalBytes = 0; }

const schemaVersion = (db: Database) => db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version;
function eligibleKeyOf(db: Database, set: StateSet): string {
  return JSON.stringify(eligibleSpaces(db, set.lead, set.spaceId));
}
const view = (bytes: Uint8Array) => {
  const copy = new Uint8Array(bytes); // own, aligned buffer: SQLite's blob memory is not ours to keep
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
};
function rowBytes(memo: Memo, id: number): number {
  return (memo.leads.get(id)?.byteLength ?? 0) + (memo.pieces.get(id)?.vectors.byteLength ?? 0)
    + (memo.pieces.get(id)?.spans.byteLength ?? 0) + (memo.facts.has(id) ? 96 : 0);
}

/** Read the vectors and facts of `ids` (or, building, every eligible row) in the caller's snapshot into `into`. */
function load(db: Database, set: StateSet, ids: readonly number[] | null, into: Memo): void {
  const only = ids ? new Set(ids) : null;
  const json = ids ? JSON.stringify(ids) : null;
  const eligible = eligibleRowidsSql(db, set.lead, set.spaceId, json ? 'SELECT value FROM json_each(?)' : undefined, json ? [json] : []);
  const leadIds = eligible.sql === NO_ELIGIBLE_ROWIDS_SQL ? new Set<number>()
    : new Set(db.query<{ vec_rowid: number }, SQLQueryBindings[]>(eligible.sql).all(...eligible.params as SQLQueryBindings[]).map(r => r.vec_rowid));
  const column = vectorFamily(set.lead)!.storage.vector;
  for (const id of only ?? []) { into.bytes -= rowBytes(into, id); into.leads.delete(id); into.pieces.delete(id); into.facts.delete(id); }
  const leads = new Map<number, Float32Array>();
  if (only) {
    // vec0 answers `rowid = ?` by direct lookup: O(changed rows), never a scan.
    const fetch = db.query<{ v: Uint8Array }, [number]>(`SELECT ${column} AS v FROM ${set.lead} WHERE rowid = ?`);
    for (const id of leadIds) { const row = fetch.get(id); if (row?.v && row.v.byteLength === set.dims * 4) leads.set(id, view(row.v)); }
  } else if (leadIds.size) {
    // The one scan, when the set is first loaded.
    for (const row of db.query<{ id: number; v: Uint8Array }, []>(`SELECT rowid AS id, ${column} AS v FROM ${set.lead}`).all()) {
      if (leadIds.has(row.id) && row.v && row.v.byteLength === set.dims * 4) leads.set(row.id, view(row.v));
    }
  }
  type PieceRow = { entry_id: number; content_sha256: string; chunker_version: number; n: number; spans: Uint8Array; vectors: Uint8Array; space_id: string };
  const pieceRows = set.pieces ? db.query<PieceRow, SQLQueryBindings[]>(`SELECT entry_id, content_sha256, chunker_version, n, spans, vectors, space_id
    FROM ${set.pieces}${json ? ' WHERE entry_id IN (SELECT value FROM json_each(?))' : ''}`).all(...(json ? [json] : [])) : [];
  const wanted = new Set<number>(leads.keys());
  for (const row of pieceRows) wanted.add(row.entry_id);
  const facts = new Map<number, RowFacts>();
  if (wanted.size) {
    for (const row of db.query<{ id: number; content: string }, [string]>(`SELECT id, content FROM state_entries
      WHERE id IN (SELECT value FROM json_each(?)) AND type IN (${ACTIVE_TYPES})`).all(JSON.stringify([...wanted]))) {
      facts.set(row.id, { sha: sha256(row.content), units: row.content.length });
    }
  }
  for (const [id, vector] of leads) if (facts.has(id)) into.leads.set(id, vector);
  for (const row of pieceRows) {
    const fact = facts.get(row.entry_id);
    if (!fact || row.space_id !== set.spaceId || row.chunker_version !== PIECES_CHUNKER_VERSION || row.content_sha256 !== fact.sha
      || row.n < 2 || row.spans.byteLength !== row.n * 8 || row.vectors.byteLength !== row.n * set.dims * 4) continue;
    const spans = new Uint8Array(row.spans);
    into.pieces.set(row.entry_id, Object.freeze({ n: row.n, vectors: view(row.vectors),
      spans: new Uint32Array(spans.buffer, spans.byteOffset, row.n * 2) }));
  }
  for (const [id, fact] of facts) {
    if (!into.leads.has(id) && !into.pieces.has(id)) continue;
    into.facts.set(id, fact);
    into.bytes += rowBytes(into, id);
  }
}

/** The validated (or freshly built) cache for `set`, or null when replay is unsupported here (read directly). */
function cached(db: Database, set: StateSet): Memo | null {
  if (!replaySupported(db, set)) return null;
  const key = `${databaseKey(db)}\u0000${set.lead}\u0000${set.spaceId}`;
  const schema = schemaVersion(db), pos = latest(db), eligibleKey = eligibleKeyOf(db, set);
  let memo = memos.get(key);
  const changed = memo && memo.schema === schema && memo.eligibleKey === eligibleKey
    && positionHolds(db, memo.pos, pos, memo.owner.deref() === db)
    ? (pos.seq === memo.pos.seq ? new Set<number>() : loggedSince(db, set, memo.pos.seq)) : null;
  if (memo && changed) {
    if (changed.size) load(db, set, [...changed], memo);
    memo.pos = pos; memo.owner = new WeakRef(db);
    observer?.(changed.size ? 'replayed' : 'reused', changed.size);
  } else {
    memo = { schema, pos, eligibleKey, owner: new WeakRef(db), leads: new Map(), pieces: new Map(), facts: new Map(), bytes: 0 };
    load(db, set, null, memo);
    observer?.('built', memo.facts.size);
  }
  remember(key, memo);
  return memo;
}

/** Without a usable log: the requested rows only, read now. */
function direct(db: Database, set: StateSet, ids: readonly number[]): Memo {
  const memo: Memo = { schema: 0, pos: { seq: 0, tag: null, high: null }, eligibleKey: '', owner: new WeakRef(db),
    leads: new Map(), pieces: new Map(), facts: new Map(), bytes: 0 };
  load(db, set, [...new Set(ids)], memo);
  observer?.('direct', ids.length);
  return memo;
}

function withSnapshot<T>(db: Database, read: () => T): T {
  if (db.inTransaction) return read();
  db.exec('SAVEPOINT cp108_state_vectors');
  try { const result = read(); db.exec('RELEASE cp108_state_vectors'); return result; }
  catch (error) { try { db.exec('ROLLBACK TO cp108_state_vectors; RELEASE cp108_state_vectors'); } catch { /* connection failure */ } throw error; }
}

// ─── Counts for stateSpaces ────────────────────────────────────────────────

interface CountMemo { schema: number; pos: LogPosition; eligibleKey: string; owner: WeakRef<Database>; leadPending: number; longWithoutPieces: number }
const countCache = new Map<string, CountMemo>();
/** Exact pending counts. Recomputed (state table only, never a vector table) only when the schema, the eligibility key
 * or this set's own logged rows moved; otherwise O(1) reads plus a check of the log entries since. Nomic's population
 * is today's drain population (current rows of an active type); the 8B's is every row of an active type (§12.3). Long
 * means over 2,048 UTF-16 units; rows within that bound in UTF-8 bytes are never read. */
function counts(db: Database, set: StateSet): { leadPending: number; longWithoutPieces: number } {
  const key = `${databaseKey(db)}\u0000${set.lead}\u0000${set.spaceId}`;
  const schema = schemaVersion(db), eligibleKey = eligibleKeyOf(db, set);
  const replay = replaySupported(db, set);
  const pos = replay ? latest(db) : null;
  const hit = countCache.get(key);
  if (pos && hit && hit.schema === schema && hit.eligibleKey === eligibleKey && positionHolds(db, hit.pos, pos, hit.owner.deref() === db)) {
    const moved = pos.seq === hit.pos.seq ? new Set<number>() : loggedSince(db, set, hit.pos.seq);
    if (moved && moved.size === 0) { hit.pos = pos; hit.owner = new WeakRef(db); return hit; }
  }
  const population = `s.type IN (${ACTIVE_TYPES})${set.legacy ? ' AND s.invalid_at IS NULL' : ''}`;
  const eligible = eligibleRowidsSql(db, set.lead, set.spaceId);
  const leadPending = eligible.sql === NO_ELIGIBLE_ROWIDS_SQL
    ? db.query<{ n: number }, []>(`SELECT count(*) AS n FROM state_entries s WHERE ${population}`).get()!.n
    : db.query<{ n: number }, SQLQueryBindings[]>(`SELECT count(*) AS n FROM state_entries s WHERE ${population}
      AND s.id NOT IN (${eligible.sql})`).get(...eligible.params as SQLQueryBindings[])!.n;
  const long = db.query<{ content: string }, []>(`SELECT s.content FROM state_entries s WHERE ${population}
    AND length(CAST(s.content AS BLOB)) > ${PIECE_THRESHOLD_UNITS}
    ${set.pieces ? `AND NOT EXISTS (SELECT 1 FROM ${set.pieces} x WHERE x.entry_id=s.id)` : ''}`).all();
  const result = { leadPending, longWithoutPieces: long.filter(row => row.content.length > PIECE_THRESHOLD_UNITS).length };
  if (pos) countCache.set(key, { schema, pos, eligibleKey, owner: new WeakRef(db), ...result });
  return result;
}

// ─── Public interface (contract v1.1 §1) ───────────────────────────────────

/** Every state family set this database maintains (at most one per space), or why none can be read.
 * v1.2 §2.11: metadata only (vector_consumers, vector_spaces, the calibration record and the state-table counts); it
 * loads no vectors and reports role and qualified whatever the worker's health, the integrity gate or catching-up
 * state. Before migration 21 the legacy nomic set is the active one. `unavailable` only when that metadata cannot be
 * read: a read error, or no CP-106 vector tables at all. */
export function stateSpaces(db: Database): readonly StateSpaceStatus[] | { readonly unavailable: MeaningSkipReason } {
  try {
    return withSnapshot(db, () => {
      if (!vectorProvenanceAvailable(db)) return { unavailable: 'not_migrated' as const };
      const out: StateSpaceStatus[] = [];
      for (const { family, set } of stateFamilies(db)) {
        if (family.role === 'target' || !set.dims) continue;
        const { leadPending, longWithoutPieces } = counts(db, set);
        out.push(Object.freeze({ spaceId: set.spaceId, label: set.label, dims: set.dims, role: set.role,
          qualified: calibrationForSpace(set.spaceId, queryPreparationFor(set.textPreparation)) !== null,
          hasPieces: set.pieces !== null, leadPending, longWithoutPieces }));
      }
      return Object.freeze(out);
    });
  } catch { return { unavailable: 'checking' }; }
}

const ZERO = Object.freeze({ requested: 0, lead: 0, longWithPieces: 0, longWithoutPieces: 0, shaRefused: 0 });

/** Raw vectors of the requested rows from this database's state family set in exactly `space`. Call inside the
 * caller's read snapshot (the accessor opens a read savepoint when none is open). With no rows it is the stored-vector
 * availability probe (v1.2 §2.11): exact space and role resolution and the family integrity gate from metadata alone;
 * no vector table is read and the cache is neither validated nor filled. */
export function readStateVectors(db: Database, space: VectorSpace | string,
  rows: readonly StateVectorRequestRow[]): StateVectorRead {
  const spaceId = typeof space === 'string' ? space : space.spaceId;
  try {
    return withSnapshot(db, (): StateVectorRead => {
      if (!vectorProvenanceAvailable(db)) return { ok: false, reason: 'not_migrated' };
      const match = stateFamilies(db).find(({ set }) => set.spaceId === spaceId);
      if (!match || match.family.role === 'target' || !match.set.dims) return { ok: false, reason: 'space_mismatch' };
      const { set } = match;
      if (!tableExists(db, set.lead) || (set.pieces && !tableExists(db, set.pieces))) return { ok: false, reason: 'not_migrated' };
      if (familyIntegrityGate(db, set.lead)) return { ok: false, reason: 'checking' };
      if (!rows.length) return { ok: true, spaceId, dims: set.dims, get: () => undefined, counts: ZERO };
      const ids = rows.map(row => row.id);
      const memo = cached(db, set) ?? direct(db, set, ids);
      // Rows with no vectors: their current content's SHA and length, read now (rare once a set is complete).
      const missing = [...new Set(ids.filter(id => !memo.facts.has(id)))];
      const extra = new Map<number, RowFacts>();
      if (missing.length) {
        for (const row of db.query<{ id: number; content: string }, [string]>(
          'SELECT id, content FROM state_entries WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(missing))) {
          extra.set(row.id, { sha: sha256(row.content), units: row.content.length });
        }
      }
      const answers = new Map<number, StateVectors>();
      let lead = 0, longWithPieces = 0, longWithoutPieces = 0, shaRefused = 0;
      for (const row of rows) {
        if (answers.has(row.id)) continue;
        const fact = memo.facts.get(row.id) ?? extra.get(row.id);
        const sha = fact?.sha ?? '';
        if (row.contentSha256 !== undefined && row.contentSha256 !== sha) {
          answers.set(row.id, Object.freeze({ contentSha256: sha, lead: null, pieces: null })); shaRefused++; continue;
        }
        const vectors = Object.freeze({ contentSha256: sha, lead: memo.leads.get(row.id) ?? null, pieces: memo.pieces.get(row.id) ?? null });
        answers.set(row.id, vectors);
        if (vectors.lead) lead++;
        if ((fact?.units ?? 0) > PIECE_THRESHOLD_UNITS) { if (vectors.pieces) longWithPieces++; else longWithoutPieces++; }
      }
      return { ok: true, spaceId, dims: set.dims, get: (id: number) => answers.get(id),
        counts: Object.freeze({ requested: rows.length, lead, longWithPieces, longWithoutPieces, shaRefused }) };
    });
  } catch { return { ok: false, reason: 'checking' }; }
}
