/** CP-stm-106 compiled enrollment. No runtime model, native SQLite or tool/config imports.
 * Descriptors are trusted source code, never deserialized SQL or user-supplied identifiers.
 */
import type { Database } from 'bun:sqlite';

export interface VectorSourceRow {
  text: string;
  retired: boolean;
  status: string;
  /** False when the producer's parent/version/nonce/chunker no longer describes this input. */
  current?: boolean;
}
export interface VectorInvalidation {
  name: string;
  sourceTable: string;
  sql: string;
}
export interface VectorStorage {
  kind?: 'vec0' | 'blob';
  table: string;
  rowid: string;
  vector: string;
  /** A second, independently checked binding record, when the physical family has one. */
  binding?: string;
}
export interface VectorFamily {
  id: string;
  /** Further restricts the process-mode admission table; cannot add a binding to that table. */
  allowedBindings?: readonly string[];
  storage: Readonly<VectorStorage>;
  /** Ordinary source tables needed for invalidation; vec0 need not exist during migration. */
  sourceTables: readonly string[];
  /** SELECT rowid,status FROM sources (semantic 'complete'/'pending', including incomplete
   * rows). Audit filters in SQL rather than making one callback per pending backlog row.
   */
  sourceRowidsSql: string;
  /** SELECT rowid FROM sources with the producer's complete/current-parent/current-set predicate.
   * Re-evaluated for every query, even when the producer caches physical vectors.
   */
  currentRowidsSql: string;
  /** Optional per-row form of exactly `rowidExpr IN (currentRowidsSql)`, for eligibility subqueries. A primary-key
   * probe avoids materialising the whole current set when the source has no full status index (CP-106 G-PERF).
   */
  currentPredicateSql?(rowidExpr: string): string;
  /** Optional producer-owned aggregate, returning semantic status/count columns. */
  statusCountsSql?: string;
  readSource(db: Database, rowid: number): VectorSourceRow | null;
  /** Runs before the physical write. A set publisher may use a no-op here: it owns the
   * enclosing atomic set publication, and currentRowidsSql withholds unpublished sets.
   */
  markComplete(db: Database, rowid: number): void;
  writeVector(db: Database, rowid: number, bytes: Uint8Array, binding: string, replace: boolean): void;
  /** Quarantine a source without inventing a per-piece status. May mark its parent retry. */
  markPending(db: Database, rowid: number): void;
  deleteVector(db: Database, rowid: number): void;
  invalidation: readonly VectorInvalidation[];
  /** CP-stm-108 P23: readers withhold the family while any invalidation trigger is missing or a source rebuild is
   * uncleared (vector-space.ts familyIntegrityGate). Unset: CP-106's checking flag only. */
  integrityGate?: true;
}

const families = new Map<string, Readonly<VectorFamily>>();
const identifier = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Called by compiled enrollment modules only. Duplicate IDs cannot replace another contract. */
export function registerVectorFamily(family: VectorFamily): void {
  if (!identifier.test(family.id) || !Object.values(family.storage).every(value => identifier.test(value))
    || !family.sourceTables.every(value => identifier.test(value))
    || !family.invalidation.length || family.invalidation.some(t => !identifier.test(t.name) || !identifier.test(t.sourceTable))) {
    throw new Error('CP106_INVALID_COMPILED_FAMILY');
  }
  const previous = families.get(family.id);
  if (previous) {
    if (previous !== family) throw new Error(`CP106_DUPLICATE_FAMILY: ${family.id}`);
    return;
  }
  families.set(family.id, Object.freeze(family));
}
export function vectorFamily(id: string): Readonly<VectorFamily> | null { return families.get(id) ?? null; }
export function vectorFamilies(): readonly Readonly<VectorFamily>[] { return [...families.values()]; }

/** Backend-neutral physical population; NULL BLOB placeholders are not vectors. */
export function physicalVectorRowidsSql(id: string): string {
  const storage = vectorFamily(id)?.storage;
  return storage ? `SELECT ${storage.rowid} AS rowid FROM ${storage.table}${storage.kind === 'blob' ? ` WHERE ${storage.vector} IS NOT NULL` : ''}`
    : 'SELECT NULL AS rowid WHERE 0';
}
/** Coverage excludes physical vectors whose source row no longer exists. No deletion. */
export function sourcedVectorRowidsSql(id: string): string {
  const family = vectorFamily(id);
  // EXISTS leaves the caller's single vec0 rowid-IN constraint available for eligibility.
  return family ? `SELECT v.rowid AS rowid FROM (${physicalVectorRowidsSql(id)}) v
    WHERE EXISTS (SELECT 1 FROM (${family.sourceRowidsSql}) s WHERE s.rowid=v.rowid)` : 'SELECT NULL AS rowid WHERE 0';
}
/** Read-only and uncached. null is unavailable/unknown, never a disguised zero. */
export function vectorFamilyPhysicalCount(db: Database, id: string): number | null {
  if (!vectorFamily(id)) return null;
  try { return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM (${physicalVectorRowidsSql(id)})`).get()?.n ?? null; }
  catch { return null; }
}
export function vectorFamilyStatusCounts(db: Database, id: string): Readonly<Record<string, number>> | null {
  const sql = vectorFamily(id)?.statusCountsSql;
  if (!sql) return null;
  try { return Object.fromEntries(db.query<{ status: string; count: number }, []>(sql).all().map(row => [row.status, row.count])); }
  catch { return null; }
}

export function vectorFamilySourcesPresent(db: Database, family: Readonly<VectorFamily>): boolean {
  return family.sourceTables.every(table => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

/** CP-stm-108: the compiled families that apply to this database. Nomic's legacy families always (status and audit
 * report them even when absent, as before); a per-space family only while its tables exist, so an unswitched project's
 * status and audit output are unchanged. */
export function familiesInDatabase(db: Database): readonly Readonly<VectorFamily>[] {
  return vectorFamilies().filter(family => Object.hasOwn(VECTOR_SOURCES, family.id) || vectorFamilySourcesPresent(db, family));
}

/** Ordinary BLOBs can observe physical mutations, including INSERT with a reused rowid.
 * Combine these with the producer's source/parent/generation invalidation definitions.
 */
export function blobVectorInvalidation(id: string, storage: Readonly<VectorStorage>): VectorInvalidation[] {
  if (![id, ...Object.values(storage)].every(value => identifier.test(value))) throw new Error('CP106_INVALID_COMPILED_FAMILY');
  const clear = (row: string) => `DELETE FROM vector_provenance WHERE vec_table='${id}' AND vec_rowid=${row}.${storage.rowid};`;
  return [
    { name: `vp_${id}_insert`, sourceTable: storage.table,
      sql: `CREATE TRIGGER vp_${id}_insert AFTER INSERT ON ${storage.table} BEGIN ${clear('NEW')} END` },
    { name: `vp_${id}_physical`, sourceTable: storage.table,
      sql: `CREATE TRIGGER vp_${id}_physical AFTER UPDATE OF ${[storage.vector, storage.binding].filter(Boolean).join(',')} ON ${storage.table} BEGIN ${clear('NEW')} END` },
    { name: `vp_${id}_delete`, sourceTable: storage.table,
      sql: `CREATE TRIGGER vp_${id}_delete AFTER DELETE ON ${storage.table} BEGIN ${clear('OLD')} END` },
  ];
}

/** The lifecycle owner calls this in the same transaction as a successful reset/drop.
 * Do not call it for a failed drop/retained physical family. Declarations survive unless
 * the owner explicitly removes the family, so a reset cannot silently change its space.
 */
export function clearVectorFamilyProvenance(db: Database, id: string, removeDeclaration = false): void {
  if (!vectorFamily(id)) throw new Error(`CP106_UNREGISTERED_FAMILY: ${id}`);
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vector_provenance'").get()) return;
  for (const table of ['vector_provenance', 'vector_legacy_provisional', 'vector_legacy_verdicts']) {
    db.query(`DELETE FROM ${table} WHERE vec_table=?`).run(id);
  }
  db.query('DELETE FROM project_meta WHERE key=?').run(`vector_checking:${id}`);
  if (removeDeclaration) db.query('DELETE FROM vector_table_spaces WHERE vec_table=?').run(id);
}

/** Kept for migration-12 attribution compatibility; not the generic family boundary. */
export const VECTOR_SOURCES = Object.freeze({
  vec_state_entries: { table: 'state_entries', text: 'content', vector: 'content_embedding', trigger: 'state' },
  vec_project_files: { table: 'project_files', text: 'chunk_content', vector: 'chunk_embedding', trigger: 'files' },
  vec_session_messages: { table: 'session_message_embeddings', text: 'content_hash', vector: 'content_embedding', trigger: 'sessions' },
} as const);

for (const id of Object.keys(VECTOR_SOURCES) as (keyof typeof VECTOR_SOURCES)[]) {
  const source = VECTOR_SOURCES[id];
  registerVectorFamily({
    id, storage: { table: id, rowid: 'rowid', vector: source.vector }, sourceTables: [source.table],
    sourceRowidsSql: `SELECT id AS rowid,embedding_status AS status FROM ${source.table}`,
    currentRowidsSql: `SELECT id AS rowid FROM ${source.table} WHERE embedding_status='complete'`,
    // A scalar subquery, not EXISTS: SQLite can flatten EXISTS into a join whose Bloom filter scans the whole source
    // table even for a 17-row duplicate-check list. id is the primary key, so at most one row answers.
    currentPredicateSql: (rowidExpr: string) =>
      `(SELECT cur.embedding_status FROM ${source.table} cur WHERE cur.id=${rowidExpr})='complete'`,
    statusCountsSql: `SELECT embedding_status AS status,count(*) AS count FROM ${source.table} GROUP BY embedding_status`,
    readSource(db, rowid) {
      if (id === 'vec_session_messages') {
        const row = db.query<{ text: string | null; status: string }, [number]>(`
          SELECT f.content AS text,s.embedding_status AS status FROM session_message_embeddings s
          LEFT JOIN session_content_fts f ON f.rowid=s.id WHERE s.id=?`).get(rowid);
        return row && typeof row.text === 'string' ? { text: row.text, retired: false, status: row.status } : null;
      }
      const row = db.query<{ text: string; status: string; invalid_at?: string | null }, [number]>(`
        SELECT ${source.text} AS text,embedding_status AS status${id === 'vec_state_entries' ? ',invalid_at' : ''}
        FROM ${source.table} WHERE id=?`).get(rowid);
      return row ? { text: row.text, status: row.status, retired: row.invalid_at != null } : null;
    },
    markComplete(db, rowid) { db.query(`UPDATE ${source.table} SET embedding_status='complete' WHERE id=?`).run(rowid); },
    markPending(db, rowid) { db.query(`UPDATE ${source.table} SET embedding_status='pending' WHERE id=?`).run(rowid); },
    writeVector(db, rowid, bytes, _binding, replace) {
      if (replace) db.query(`DELETE FROM ${id} WHERE rowid=?`).run(rowid);
      db.query(`INSERT INTO ${id}(rowid,${source.vector}) VALUES (?,?)`).run(rowid, bytes);
    },
    deleteVector(db, rowid) { db.query(`DELETE FROM ${id} WHERE rowid=?`).run(rowid); },
    invalidation: [
      { name: `vp_${source.trigger}_content`, sourceTable: source.table,
        sql: `CREATE TRIGGER vp_${source.trigger}_content AFTER UPDATE OF ${source.text} ON ${source.table}
          WHEN OLD.${source.text} IS NOT NEW.${source.text}
          BEGIN DELETE FROM vector_provenance WHERE vec_table = '${id}' AND vec_rowid = NEW.id; END` },
      { name: `vp_${source.trigger}_status`, sourceTable: source.table,
        sql: `CREATE TRIGGER vp_${source.trigger}_status AFTER UPDATE OF embedding_status ON ${source.table}
          BEGIN DELETE FROM vector_provenance WHERE vec_table = '${id}' AND vec_rowid = NEW.id; END` },
      { name: `vp_${source.trigger}_delete`, sourceTable: source.table,
        sql: `CREATE TRIGGER vp_${source.trigger}_delete AFTER DELETE ON ${source.table}
          BEGIN DELETE FROM vector_provenance WHERE vec_table = '${id}' AND vec_rowid = OLD.id; END` },
    ],
  });
}
