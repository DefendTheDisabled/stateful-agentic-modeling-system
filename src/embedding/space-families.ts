/** CP-stm-108 C5 (§2.5.1 as amended by §12.2-12.4): compiled per-space vector families beside nomic's legacy ones.
 *
 * One family set per consumer per non-nomic space: a vec0 lead family (`vec_state_entries__<space8>`,
 * `vec_project_files__<space8>`, `vec_session_messages__<space8>`) and, for the state consumer, a pieces table
 * (`vec_state_pieces__<space8>`) holding each long entry's complete balanced-piece set as one row (contract v1.1 §2.4:
 * complete current sets only). Descriptors are generated here from compiled spaces with validated identifiers, never
 * from deserialized SQL or database contents.
 *
 * Currency of a new family never depends on nomic's embedding_status (§2.5.1): a lead vector is current while its
 * produced provenance exists, and every trigger that sees a text change deletes that provenance (and the entry's piece
 * set and work row) in the writer's own transaction, for every writer, older builds included. The state families
 * cover every row of an active entry type, superseded and invalidated rows included (§12.3). Only sessions also have a
 * pending-status trigger (pending to pending included): their text lives in FTS, beyond ordinary content triggers.
 * State/files use their content triggers, so nomic re-queues do not discard independently current 8B vectors.
 *
 * A family is "present" (CP-106's vectorFamilySourcesPresent) only while its physical table exists: the vec0 table is
 * listed among its source tables. So an unswitched project installs none of these triggers and does no new work.
 */
import type { Database } from 'bun:sqlite';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import { FILE_INDEX_LAYOUT_VERSION } from '../constants.js';
import { FILE_SOURCE_STATE_KEY, FILE_VALID_SPAN_SQL } from '../core/file-layout-schema.js';
import { LEGACY_CONSUMER_TABLES, VECTOR_CONSUMERS, type VectorConsumer } from '../core/vector-switch-schema.js';
import { clearVectorFamilyProvenance, registerVectorFamily, vectorFamily, type VectorFamily } from './vector-family.js';
import { labelFor, LLAMA_SPACES, LLAMA_PRODUCING_BINDINGS, registerVectorSpace, tableActiveSpace, VECTOR_BINDINGS, type VectorSpace } from './vector-space.js';

export { LEGACY_CONSUMER_TABLES, VECTOR_CONSUMERS, type VectorConsumer };

/** Non-nomic spaces this build can hold families for. Nomic keeps its legacy tables. */
export const SPACE_FAMILY_SPACES = LLAMA_SPACES;
/** Chunker version of the stored piece sets (CP-101 balanced spans, text-spans.ts). */
export const PIECES_CHUNKER_VERSION = 2;
/** A piece set exists only for content longer than this many UTF-16 units (contract v1.1 §2.2). */
export const PIECE_THRESHOLD_UNITS = 2048;

export interface SpaceFamilySet {
  readonly consumer: VectorConsumer;
  readonly space: VectorSpace;
  /** CP-106 family id and vec0 table. */
  readonly lead: string;
  /** State only: the piece-set table. */
  readonly pieces: string | null;
  readonly sourceTable: string;
  readonly vectorColumn: string;
  /** Trigger names this set installs (all on ordinary tables). */
  readonly triggers: readonly string[];
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const ACTIVE_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');
const SCOPE_SQL = `(SELECT json_extract(value,'$.scope_generation') FROM project_meta WHERE key='${FILE_SOURCE_STATE_KEY}')`;
const ADMITTED_SESSIONS_SQL = 'SELECT d.session_id FROM session_index_directories d WHERE d.directory_key IS NOT NULL';

export function space8(space: Pick<VectorSpace, 'spaceId'>): string {
  const digest = space.spaceId.split('@')[1] ?? '';
  if (!/^[0-9a-f]{16}$/.test(digest)) throw new Error('CP108_INVALID_FAMILY_SPACE');
  return digest.slice(0, 8);
}

const SOURCES: Readonly<Record<VectorConsumer, { table: string; base: string; column: string; text: string }>> = Object.freeze({
  state: { table: 'state_entries', base: 'vec_state_entries', column: 'content_embedding', text: 'content' },
  files: { table: 'project_files', base: 'vec_project_files', column: 'chunk_embedding', text: 'chunk_content' },
  sessions: { table: 'session_message_embeddings', base: 'vec_session_messages', column: 'content_embedding', text: 'content_hash' },
});

function currentRowidsSql(consumer: VectorConsumer): string {
  switch (consumer) {
    case 'state': return `SELECT id AS rowid FROM state_entries WHERE type IN (${ACTIVE_TYPES})`;
    case 'files': return `SELECT id AS rowid FROM project_files WHERE ${FILE_VALID_SPAN_SQL}
      AND file_id IN (SELECT m.id FROM project_file_manifest m WHERE m.layout_version=${FILE_INDEX_LAYOUT_VERSION} AND m.scope_generation=${SCOPE_SQL})`;
    case 'sessions': return `SELECT id AS rowid FROM session_message_embeddings WHERE session_id IN (${ADMITTED_SESSIONS_SQL})`;
  }
}
/** The source rows a consumer's family must hold vectors for (the switch's coverage population): every row of an active
 * entry type for a per-space state family (§12.3); nomic's legacy state family keeps today's drain population, current
 * rows only. Files and sessions are the same for both. */
export function consumerRowsSql(consumer: VectorConsumer, legacy: boolean): string {
  return consumer === 'state' && legacy ? `${currentRowidsSql('state')} AND invalid_at IS NULL` : currentRowidsSql(consumer);
}
/** Scalar subqueries (a primary-key probe), not EXISTS: see vector-family.ts's legacy predicate note. Per-row form of
 * currentRowidsSql (the per-space population); exported for space-switch.ts's familyUnembeddable. */
export function currentPredicateSql(consumer: VectorConsumer, x: string): string {
  switch (consumer) {
    case 'state': return `(SELECT cur.type FROM state_entries cur WHERE cur.id=${x}) IN (${ACTIVE_TYPES})`;
    case 'files': return `(SELECT 1 FROM project_files cur JOIN project_file_manifest m ON m.id=cur.file_id WHERE cur.id=${x}
      AND ${FILE_VALID_SPAN_SQL} AND m.layout_version=${FILE_INDEX_LAYOUT_VERSION} AND m.scope_generation=${SCOPE_SQL})=1`;
    case 'sessions': return `(SELECT 1 FROM session_message_embeddings cur WHERE cur.id=${x} AND cur.session_id IN (${ADMITTED_SESSIONS_SQL}))=1`;
  }
}

function triggerSql(consumer: VectorConsumer, lead: string, pieces: string | null): { name: string; sourceTable: string; sql: string }[] {
  const { table, text } = SOURCES[consumer];
  const tables = pieces ? `'${lead}','${pieces}'` : `'${lead}'`;
  const prov = (row: string) => `DELETE FROM vector_provenance WHERE vec_table='${lead}' AND vec_rowid=${row}.id;`;
  const set = (row: string) => pieces ? `DELETE FROM ${pieces} WHERE entry_id=${row}.id;` : '';
  const work = (row: string, only = '') => `DELETE FROM vector_family_work WHERE vec_table IN (${tables}) AND vec_rowid=${row}.id${only};`;
  // The state set's accessor cache (state-vectors.ts) learns about population and text changes from the coverage log.
  const log = (row: string) => consumer === 'state' ? `INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES ('${lead}',${row}.id);` : '';
  const out = [
    { name: `vp_${lead}_content`, sourceTable: table, sql: `CREATE TRIGGER vp_${lead}_content AFTER UPDATE OF ${text} ON ${table}
      WHEN OLD.${text} IS NOT NEW.${text}
      BEGIN ${prov('NEW')} ${set('NEW')} ${work('NEW')} ${log('NEW')} END` },
    { name: `vp_${lead}_delete`, sourceTable: table, sql: `CREATE TRIGGER vp_${lead}_delete AFTER DELETE ON ${table}
      BEGIN ${prov('OLD')} ${set('OLD')} ${work('OLD')} ${log('OLD')} END` },
  ];
  if (consumer === 'sessions') out.push(
    { name: `vp_${lead}_status`, sourceTable: table, sql: `CREATE TRIGGER vp_${lead}_status AFTER UPDATE OF embedding_status ON ${table}
      WHEN NEW.embedding_status = 'pending'
      BEGIN ${prov('NEW')} ${work('NEW', " AND state='unembeddable'")} END` },
  );
  if (consumer === 'state' && pieces) {
    out.push(
      { name: `vp_${lead}_insert`, sourceTable: table, sql: `CREATE TRIGGER vp_${lead}_insert AFTER INSERT ON ${table}
        BEGIN ${log('NEW')} END` },
      { name: `vp_${lead}_pieces_insert`, sourceTable: pieces, sql: `CREATE TRIGGER vp_${lead}_pieces_insert AFTER INSERT ON ${pieces}
        BEGIN INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES ('${pieces}',NEW.entry_id); END` },
      { name: `vp_${lead}_pieces_delete`, sourceTable: pieces, sql: `CREATE TRIGGER vp_${lead}_pieces_delete AFTER DELETE ON ${pieces}
        BEGIN INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES ('${pieces}',OLD.entry_id); END` },
      { name: `vp_${lead}_pieces_update`, sourceTable: pieces, sql: `CREATE TRIGGER vp_${lead}_pieces_update AFTER UPDATE ON ${pieces}
        BEGIN INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES ('${pieces}',OLD.entry_id);
          INSERT INTO vector_coverage_log(vec_table,vec_rowid) VALUES ('${pieces}',NEW.entry_id); END` },
    );
  }
  return out;
}

function hasProvenance(db: Database, lead: string, rowid: number): boolean {
  return !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(lead, rowid);
}

function familyFor(set: SpaceFamilySet, invalidation: VectorFamily['invalidation']): VectorFamily {
  const { consumer, lead, sourceTable, vectorColumn, space } = set;
  const current = currentRowidsSql(consumer);
  const source = `SELECT c.rowid AS rowid, CASE WHEN EXISTS (SELECT 1 FROM vector_provenance p
    WHERE p.vec_table='${lead}' AND p.vec_rowid=c.rowid) THEN 'complete' ELSE 'pending' END AS status FROM (${current}) c`;
  return {
    id: lead,
    allowedBindings: [...new Set([...Object.keys(VECTOR_BINDINGS), ...Object.keys(LLAMA_PRODUCING_BINDINGS)])]
      .filter(binding => labelFor(binding, space.modelManifest) === space.label),
    storage: { table: lead, rowid: 'rowid', vector: vectorColumn },
    // The physical table is listed so that an absent (unswitched or purged) family is not present: no triggers,
    // audits or stores for it.
    sourceTables: [sourceTable, lead],
    sourceRowidsSql: source,
    currentRowidsSql: current,
    currentPredicateSql: (x: string) => currentPredicateSql(consumer, x),
    statusCountsSql: `SELECT status, count(*) AS count FROM (${source}) GROUP BY status`,
    readSource(db, rowid) {
      const status = hasProvenance(db, lead, rowid) ? 'complete' : 'pending';
      if (consumer === 'state') {
        const row = db.query<{ text: string; type: string }, [number]>('SELECT content AS text, type FROM state_entries WHERE id=?').get(rowid);
        return row ? { text: row.text, retired: !isActiveEntryType(row.type), status } : null;
      }
      if (consumer === 'files') {
        const row = db.query<{ text: string; cur: number | null }, [number]>(`SELECT chunk_content AS text,
          ${currentPredicateSql('files', 'f.id')} AS cur FROM project_files f WHERE f.id=?`).get(rowid);
        return row ? { text: row.text, retired: false, status, current: !!row.cur } : null;
      }
      const row = db.query<{ text: string | null; cur: number | null }, [number]>(`SELECT f.content AS text,
        ${currentPredicateSql('sessions', 'e.id')} AS cur FROM session_message_embeddings e
        LEFT JOIN session_content_fts f ON f.rowid=e.id WHERE e.id=?`).get(rowid);
      return row && typeof row.text === 'string' ? { text: row.text, retired: false, status, current: !!row.cur } : null;
    },
    // Status is provenance-derived: nothing to mark. embedding_status stays nomic's (§2.5.1).
    markComplete() { /* provenance-derived */ },
    markPending() { /* provenance absence is pending */ },
    writeVector(db, rowid, bytes, _binding, replace) {
      if (replace) db.query(`DELETE FROM ${lead} WHERE rowid=?`).run(rowid);
      db.query(`INSERT INTO ${lead}(rowid,${vectorColumn}) VALUES (?,?)`).run(rowid, bytes);
    },
    deleteVector(db, rowid) { db.query(`DELETE FROM ${lead} WHERE rowid=?`).run(rowid); },
    invalidation,
    integrityGate: true,
  };
}

const sets: SpaceFamilySet[] = [];
const byTable = new Map<string, SpaceFamilySet>();
for (const space of SPACE_FAMILY_SPACES) {
  const s8 = space8(space);
  for (const consumer of VECTOR_CONSUMERS) {
    const source = SOURCES[consumer];
    const lead = `${source.base}__${s8}`;
    const pieces = consumer === 'state' ? `vec_state_pieces__${s8}` : null;
    if (![lead, pieces ?? 'x'].every(name => IDENT.test(name))) throw new Error('CP108_INVALID_FAMILY_IDENTIFIER');
    const triggers = triggerSql(consumer, lead, pieces);
    const set: SpaceFamilySet = Object.freeze({ consumer, space, lead, pieces, sourceTable: source.table,
      vectorColumn: source.column, triggers: Object.freeze(triggers.map(t => t.name)) });
    registerVectorFamily(familyFor(set, triggers));
    sets.push(set); byTable.set(lead, set); if (pieces) byTable.set(pieces, set);
  }
}

export function spaceFamilySets(): readonly SpaceFamilySet[] { return sets; }
export function spaceFamilySet(consumer: VectorConsumer, spaceId: string): SpaceFamilySet | null {
  return sets.find(set => set.consumer === consumer && set.space.spaceId === spaceId) ?? null;
}
/** The set a lead or pieces table belongs to; null for legacy and unknown tables. */
export function spaceFamilySetForTable(table: string): SpaceFamilySet | null { return byTable.get(table) ?? null; }
export function isLegacyConsumerTable(table: string): boolean {
  return (Object.values(LEGACY_CONSUMER_TABLES) as string[]).includes(table);
}
export function consumerOfTable(table: string): VectorConsumer | null {
  for (const consumer of VECTOR_CONSUMERS) if (LEGACY_CONSUMER_TABLES[consumer] === table) return consumer;
  return spaceFamilySetForTable(table)?.consumer ?? null;
}
/** The consumer's per-space lead tables physically present here, whatever their role (active, target, parked, retained). */
export function presentSpaceFamilyLeads(db: Database, consumer: VectorConsumer): string[] {
  return sets.filter(set => set.consumer === consumer && tableExists(db, set.lead)).map(set => set.lead);
}
const VEC_MODULE_MISSING = /no such module|no such table|vtable constructor/i;
/**
 * A deleted source row's vectors leave every per-space family of its consumer with it: the physical vector, its
 * provenance and its claim, as the legacy deletion paths already do for nomic (files/indexer.ts, session
 * deleteSessionIndexRow). The delete triggers remove provenance and claims on their own; the physical vec0 row needs
 * this, or it stays as an orphan that is never eligible but costs disk and scans. Returns the vectors removed and
 * whether a physical deletion had to wait for a connection with sqlite-vec.
 */
export function removeSpaceFamilyVectors(db: Database, consumer: VectorConsumer, ids: readonly (number | bigint)[]): { removed: number; pending: boolean } {
  let removed = 0, pending = false;
  if (!ids.length) return { removed, pending };
  for (const lead of presentSpaceFamilyLeads(db, consumer)) {
    for (const id of ids) {
      try { removed += db.query(`DELETE FROM ${lead} WHERE rowid=?`).run(id).changes; }
      catch (error) { if (!VEC_MODULE_MISSING.test(String(error))) throw error; pending = true; }
      db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(lead, id);
      db.query('DELETE FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').run(lead, id);
    }
  }
  return { removed, pending };
}
/** Physical vectors in the consumer's per-space families whose source row no longer exists (CP-111's file cleanup). */
export function spaceFamilyOrphans(db: Database, consumer: VectorConsumer, sourceIds: string): Map<string, Array<number | bigint>> {
  const out = new Map<string, Array<number | bigint>>();
  for (const lead of presentSpaceFamilyLeads(db, consumer)) {
    // Keep deletion keys exact beyond Number's safe range. Ordinary ids retain their number
    // representation; otherwise rounding here could delete a neighbouring retained vector.
    const statement = db.query<{ id: bigint }, []>(`SELECT rowid AS id FROM ${lead} WHERE rowid NOT IN (${sourceIds})`);
    const rows = (statement as typeof statement & { safeIntegers(enabled: boolean): typeof statement }).safeIntegers(true).all();
    out.set(lead, rows.map(row => row.id <= BigInt(Number.MAX_SAFE_INTEGER) && row.id >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(row.id) : row.id));
  }
  return out;
}

/** DDL for the set's physical tables. vec0 needs sqlite-vec on the connection. */
export function spaceFamilySetDdl(set: SpaceFamilySet): string[] {
  const dims = set.space.dimensions;
  if (!Number.isInteger(dims) || dims <= 0) throw new Error('CP108_INVALID_FAMILY_WIDTH');
  const ddl = [`CREATE VIRTUAL TABLE IF NOT EXISTS ${set.lead} USING vec0(${set.vectorColumn} float[${dims}])`];
  if (set.pieces) ddl.push(`CREATE TABLE IF NOT EXISTS ${set.pieces} (
    entry_id INTEGER PRIMARY KEY,
    content_sha256 TEXT NOT NULL,
    chunker_version INTEGER NOT NULL,
    n INTEGER NOT NULL CHECK (n >= 2),
    spans BLOB NOT NULL,
    vectors BLOB NOT NULL,
    space_id TEXT NOT NULL,
    execution_binding TEXT NOT NULL,
    made_at TEXT NOT NULL,
    CHECK (length(spans) = 8 * n),
    CHECK (length(vectors) = ${4 * dims} * n)
  ) STRICT`);
  return ddl;
}

/** Install (or repair) exactly this set's trigger definitions. Caller owns the transaction. */
export function installSpaceFamilyTriggers(db: Database, set: SpaceFamilySet): void {
  removeObsoleteSpaceFamilyStatusTriggers(db, [set]);
  for (const trigger of vectorFamily(set.lead)!.invalidation) {
    db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    db.exec(trigger.sql);
  }
}

/** ISC 14406: older families may still have the state/files pending trigger. Removing that conservative signal is not
 * a currency defect and must not set vector_checking. Also called at vec startup, even when no trigger is missing. */
export function removeObsoleteSpaceFamilyStatusTriggers(db: Database, candidates: readonly SpaceFamilySet[] = sets): void {
  for (const set of candidates) {
    if (set.consumer === 'sessions') continue;
    const name = `vp_${set.lead}_status`;
    if (db.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name)) db.exec(`DROP TRIGGER ${name}`);
  }
}

/** Create the set's tables, declare the lead table's space and install its triggers. Caller owns the transaction;
 * sqlite-vec must be loaded. Idempotent. A lead table that had to be (re)created starts empty, so any provenance or
 * claims recorded for a previous incarnation are cleared with it. */
export function createSpaceFamilySet(db: Database, set: SpaceFamilySet): void {
  const existed = !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(set.lead);
  for (const ddl of spaceFamilySetDdl(set)) db.exec(ddl);
  if (!existed) {
    clearVectorFamilyProvenance(db, set.lead);
    db.query('DELETE FROM vector_family_work WHERE vec_table IN (?,?)').run(set.lead, set.pieces ?? set.lead);
    if (set.pieces) db.exec(`DELETE FROM ${set.pieces}`);
  }
  registerVectorSpace(db, set.space);
  db.query(`INSERT INTO vector_table_spaces(vec_table,space_id,declared_at) VALUES (?,?,datetime('now'))
    ON CONFLICT(vec_table) DO NOTHING`).run(set.lead, set.space.spaceId);
  const declared = db.query<{ space_id: string | null }, [string]>('SELECT space_id FROM vector_table_spaces WHERE vec_table=?').get(set.lead);
  if (declared?.space_id !== set.space.spaceId) throw new Error(`CP108_FAMILY_SPACE_CONFLICT: ${set.lead}`);
  installSpaceFamilyTriggers(db, set);
}

/** Purge (§12.6): drop the set's triggers, tables, provenance, declaration and claims; keep its vector_spaces row.
 * Caller owns the transaction. */
export function dropSpaceFamilySet(db: Database, set: SpaceFamilySet): void {
  for (const name of set.triggers) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec(`DROP TABLE IF EXISTS ${set.lead}`);
  if (set.pieces) db.exec(`DROP TABLE IF EXISTS ${set.pieces}`);
  clearVectorFamilyProvenance(db, set.lead, true);
  db.query('DELETE FROM vector_family_work WHERE vec_table IN (?,?)').run(set.lead, set.pieces ?? set.lead);
}

// ─── vector_consumers reads (no writes here) ───────────────────────────────

export interface VectorConsumerRow {
  consumer: VectorConsumer; active_table: string; active_space: string | null; active_since: string | null;
  target_table: string | null; target_space: string | null; parked_at: string | null;
  retained_table: string | null; retained_space: string | null; retained_at: string | null;
  pinned_space: string | null; pin_reason: string | null; pinned_at: string | null;
  catching_up_since: string | null; generation: number;
  check_generation: number | null; check_layout_generation: number | null; check_result: string | null; checked_at: string | null;
}
export function vectorConsumersAvailable(db: Database): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vector_consumers'").get();
}
/** null: migration 21 has not run here (or the row is missing). */
export function readVectorConsumer(db: Database, consumer: VectorConsumer): VectorConsumerRow | null {
  if (!vectorConsumersAvailable(db)) return null;
  return db.query<VectorConsumerRow, [string]>('SELECT * FROM vector_consumers WHERE consumer=?').get(consumer) ?? null;
}

export type FamilyRole = 'active' | 'target' | 'retained';
export interface ConsumerFamily {
  readonly role: FamilyRole;
  readonly table: string;
  /** The family's full space ID; for a legacy family, CP-106's declaration (null when nothing is declared yet). */
  readonly spaceId: string | null;
  /** Nomic's legacy table: kept current by the existing nomic drains. */
  readonly legacy: boolean;
  /** The compiled set of a non-legacy table; null for legacy or a table this build has no descriptor for. */
  readonly set: SpaceFamilySet | null;
  readonly parked: boolean;
  /** The physical table exists in this database. */
  readonly present: boolean;
}
function tableExists(db: Database, table: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}
export function consumerFamilies(db: Database, consumer: VectorConsumer, row = readVectorConsumer(db, consumer)): ConsumerFamily[] {
  if (!row) return [];
  const family = (role: FamilyRole, table: string, space: string | null, parked = false): ConsumerFamily => {
    const legacy = isLegacyConsumerTable(table);
    return { role, table, legacy, parked, present: tableExists(db, table),
      spaceId: space ?? (legacy ? tableActiveSpace(db, table) : null), set: legacy ? null : spaceFamilySetForTable(table) };
  };
  const out = [family('active', row.active_table, row.active_space)];
  if (row.target_table) out.push(family('target', row.target_table, row.target_space, row.parked_at !== null));
  if (row.retained_table) out.push(family('retained', row.retained_table, row.retained_space));
  return out;
}
/** Every table any consumer names (active, target or retained); null before migration 21. */
export function namedConsumerTables(db: Database): Set<string> | null {
  if (!vectorConsumersAvailable(db)) return null;
  const names = new Set<string>();
  for (const row of db.query<{ a: string; t: string | null; r: string | null }, []>(
    'SELECT active_table AS a, target_table AS t, retained_table AS r FROM vector_consumers').all()) {
    for (const name of [row.a, row.t, row.r]) if (name) names.add(name);
  }
  return names;
}
