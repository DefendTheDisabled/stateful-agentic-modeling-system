/** CP-stm-111: additive derived-source DDL only; no filesystem, model or family-schema dependency. */
import type { Database } from 'bun:sqlite';
import { FILE_INDEX_LAYOUT_VERSION } from '../constants.js';

// Registry (ISC 12723): 19 after genuine 18 (CP-106); CP-108 takes 20 after 19. Literals, not schema.ts's
// constants: schema.ts imports this module. tests/files/cp111-source-state.test.ts asserts they agree.
export const FILE_LAYOUT_MIGRATION_VERSION = 19;
export const FILE_LAYOUT_MIGRATION_NAME = 'cp111_file_layout_scope';
export const FILE_LAYOUT_PREDECESSOR_VERSION = 18;
export const FILE_LAYOUT_PREDECESSOR_NAME = 'cp106_vector_provenance';
export const FILE_SOURCE_STATE_KEY = 'file_index_source_state';

export const FILE_MANIFEST_LAYOUT_COLUMNS = [
  ['layout_version', 'INTEGER NOT NULL DEFAULT 0'],
  ['scope_generation', 'INTEGER NOT NULL DEFAULT 0'],
  ['source_revision', 'INTEGER NOT NULL DEFAULT 0'],
  ['decode_lossy', 'INTEGER NOT NULL DEFAULT 0 CHECK(decode_lossy IN (0,1))'],
] as const;
export const FILE_CHUNK_SPAN_COLUMNS = [
  ['source_start_utf16', 'INTEGER'],
  ['source_end_utf16', `INTEGER CHECK((source_start_utf16 IS NULL AND source_end_utf16 IS NULL) OR
    (source_start_utf16 IS NOT NULL AND source_end_utf16 IS NOT NULL AND source_start_utf16>=0
      AND source_end_utf16>source_start_utf16 AND source_end_utf16-source_start_utf16<=2048))`],
] as const;

const downgrade = (id: string) => `UPDATE project_file_manifest SET layout_version=0 WHERE id=${id} AND layout_version<>0;`;
/** Source writes invalidate the certificate; the legitimate producer re-certifies atomically at its final CAS. */
export const FILE_LAYOUT_GUARD_TRIGGERS: Readonly<Record<string, string>> = {
  cp111_file_source_insert: `CREATE TRIGGER cp111_file_source_insert AFTER INSERT ON project_files BEGIN
    ${downgrade('new.file_id')}
  END`,
  cp111_file_source_delete: `CREATE TRIGGER cp111_file_source_delete AFTER DELETE ON project_files BEGIN
    ${downgrade('old.file_id')}
  END`,
  cp111_file_source_update: `CREATE TRIGGER cp111_file_source_update
    AFTER UPDATE OF file_id,chunk_content,source_start_utf16,source_end_utf16,section_key,section_hash,chunk_index,line_start,line_end,section_heading ON project_files
    WHEN new.file_id IS NOT old.file_id OR new.chunk_content IS NOT old.chunk_content
      OR new.source_start_utf16 IS NOT old.source_start_utf16 OR new.source_end_utf16 IS NOT old.source_end_utf16
      OR new.section_key IS NOT old.section_key OR new.section_hash IS NOT old.section_hash
      OR new.chunk_index IS NOT old.chunk_index OR new.line_start IS NOT old.line_start
      OR new.line_end IS NOT old.line_end OR new.section_heading IS NOT old.section_heading
    BEGIN ${downgrade('old.file_id')} ${downgrade('new.file_id')} END`,
  cp111_file_manifest_update: `CREATE TRIGGER cp111_file_manifest_update
    AFTER UPDATE OF file_hash,parser_type,file_category,write_authority,scope_generation,decode_lossy,layout_version ON project_file_manifest
    WHEN new.source_revision<=old.source_revision AND (
      new.file_hash IS NOT old.file_hash OR new.parser_type IS NOT old.parser_type
      OR new.file_category IS NOT old.file_category OR new.write_authority IS NOT old.write_authority
      OR new.scope_generation IS NOT old.scope_generation OR new.decode_lossy IS NOT old.decode_lossy
      OR (new.layout_version<>0 AND new.layout_version IS NOT old.layout_version))
    BEGIN ${downgrade('new.id')} END`,
};

function columns(db: Database, table: string): Set<string> {
  const statement = db.prepare(`PRAGMA table_info(${table})`);
  try { return new Set((statement.all() as { name: string }[]).map(row => row.name)); }
  finally { statement.finalize(); }
}

export function fileLayoutColumnsPresent(db: Database): boolean {
  const manifest = columns(db, 'project_file_manifest'), chunks = columns(db, 'project_files');
  return FILE_MANIFEST_LAYOUT_COLUMNS.every(([name]) => manifest.has(name))
    && FILE_CHUNK_SPAN_COLUMNS.every(([name]) => chunks.has(name));
}

const stored = (ddl: string) => ddl.trim().replace(/;\s*$/, '').replaceAll('\r\n', '\n');
export function missingFileLayoutGuards(db: Database): string[] {
  const statement = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'");
  let actual: Map<string, string>;
  try { actual = new Map((statement.all() as { name: string; sql: string }[]).map(row => [row.name, stored(row.sql)])); }
  finally { statement.finalize(); }
  return Object.entries(FILE_LAYOUT_GUARD_TRIGGERS).filter(([name, ddl]) => actual.get(name) !== stored(ddl)).map(([name]) => name);
}

/** Adds columns without rewriting/deleting source rows. Caller owns the transaction and slot authority. */
export function applyFileLayoutSchema(db: Database): void {
  for (const [table, additions] of [
    ['project_file_manifest', FILE_MANIFEST_LAYOUT_COLUMNS], ['project_files', FILE_CHUNK_SPAN_COLUMNS],
  ] as const) {
    const present = columns(db, table);
    if (present.size === 0) throw new Error(`CP111_SOURCE_TABLE_MISSING: ${table}`);
    for (const [name, type] of additions) if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  for (const name of missingFileLayoutGuards(db)) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.exec(FILE_LAYOUT_GUARD_TRIGGERS[name]!);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_manifest_layout_scope ON project_file_manifest(layout_version,scope_generation)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_files_source_order ON project_files(file_id,source_start_utf16)');
}

/** Explicit bounded offset predicate. SQL length(TEXT) is NOT JavaScript UTF-16 length. */
export const FILE_VALID_SPAN_SQL = `(source_start_utf16 IS NOT NULL AND source_end_utf16 IS NOT NULL
  AND source_start_utf16>=0 AND source_end_utf16>source_start_utf16
  AND source_end_utf16-source_start_utf16<=2048)`;

/**
 * Release item L (K-02, session 2 Q3): pending file chunks a drain can actually claim, the backfill claim's row
 * predicate (current manifest layout and scope generation, valid span). Rows of a hidden manifest (an omitted
 * over-limit file, a stale generation) stay 'pending' but are never claimed, so counting them would make every
 * resume spend its no-progress passes and park phantom work. A database without the layout columns keeps the
 * old unfiltered count (no claim is possible there either way).
 *
 * Cost (session 2's Q3 condition): the direct join form read every pending row's table page and measured 324 ms
 * cold / 13.6 ms warm on state-model's 3.33 GB copy, against 0.3 ms for the old index-only count. This form is
 * index-only: the pending total from the status index, minus the pending rows of non-current manifests, found as
 * the rowids of those manifests' chunks (file_id index, which carries the rowid) that are also pending rowids
 * (status index; the unary + keeps the planner from turning that membership into table lookups). With no
 * hidden manifest (the usual case) the second count reads nothing; a hidden 33k-chunk index measured ~1 ms warm.
 *
 * Boundary: this equals the claim's row predicate for producer-certified spans with a parent manifest for every
 * chunk (the shipped openers enforce foreign keys). The span predicate is implied for current manifests: the
 * producer certifies spans at publication, and a chunk write outside it downgrades the manifest
 * (FILE_LAYOUT_GUARD_TRIGGERS). It counts rows, before the claim's readiness/provider/storage gates, so a
 * reconciling project can report rows it cannot claim yet. With no receipt generation, or no layout columns, nothing
 * is claimable and it returns 0 without scanning (CASE evaluates the counts only when a generation exists). One
 * statement, so the generation and the counts come from one read snapshot.
 */
const FILE_SCOPE_RECEIPT_SQL = `(SELECT json_extract(value,'$.scope_generation') FROM project_meta WHERE key='${FILE_SOURCE_STATE_KEY}')`;
export const FILE_CLAIMABLE_PENDING_COUNT_SQL = `SELECT CASE WHEN ${FILE_SCOPE_RECEIPT_SQL} IS NULL THEN 0 ELSE
  (SELECT count(*) FROM project_files WHERE embedding_status='pending')
  - (SELECT count(*) FROM project_files WHERE file_id IN (SELECT id FROM project_file_manifest
      WHERE NOT (layout_version=${FILE_INDEX_LAYOUT_VERSION} AND scope_generation IS ${FILE_SCOPE_RECEIPT_SQL}))
    AND +id IN (SELECT id FROM project_files WHERE embedding_status='pending')) END AS n`;
export function claimablePendingFileCount(db: Database): number {
  try {
    return (db.query(FILE_CLAIMABLE_PENDING_COUNT_SQL).get() as { n: number } | null)?.n ?? 0;
  } catch (error) {
    if (!/no such column|no such table/i.test(String(error))) throw error;
    return 0;
  }
}

function stamp(db: Database, version: number): { name: string } | null {
  const tables = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'");
  try { if (!tables.get()) return null; } finally { tables.finalize(); }
  const statement = db.prepare('SELECT name FROM schema_migrations WHERE version=?');
  try { return (statement.get(version) as { name: string } | null) ?? null; }
  finally { statement.finalize(); }
}

/** Preflight after MAX skipped a slot; a pending predecessor is allowed until 19 actually executes. */
export function fileLayoutSlotConflict(db: Database): string | null {
  const own = stamp(db, FILE_LAYOUT_MIGRATION_VERSION);
  if (own && own.name !== FILE_LAYOUT_MIGRATION_NAME) return `CP111_MIGRATION_SLOT_CONFLICT: expected ${FILE_LAYOUT_MIGRATION_VERSION} '${FILE_LAYOUT_MIGRATION_NAME}', found '${own.name}'; use the owning build or a compatible backup; do not edit migration stamps`;
  const statement = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'");
  let exists: boolean;
  try { exists = !!statement.get(); } finally { statement.finalize(); }
  if (!exists) return null;
  const maximum = db.prepare('SELECT MAX(version) AS version FROM schema_migrations');
  let max: number;
  try { max = (maximum.get() as { version: number | null }).version ?? 0; } finally { maximum.finalize(); }
  if (!own && max >= FILE_LAYOUT_MIGRATION_VERSION) return `CP111_MIGRATION_STAMP_MISSING: expected ${FILE_LAYOUT_MIGRATION_VERSION} '${FILE_LAYOUT_MIGRATION_NAME}'; use the owning build or a compatible backup; do not edit migration stamps`;
  if (own) return fileLayoutPredecessorConflict(db);
  return null;
}

/** Called under the migration/repair lock, before applying 19. Never invents a predecessor. */
export function fileLayoutPredecessorConflict(db: Database): string | null {
  const predecessor = stamp(db, FILE_LAYOUT_PREDECESSOR_VERSION);
  return predecessor?.name === FILE_LAYOUT_PREDECESSOR_NAME ? null
    : `CP111_PREDECESSOR_MISSING_OR_FOREIGN: requires ${FILE_LAYOUT_PREDECESSOR_VERSION} '${FILE_LAYOUT_PREDECESSOR_NAME}' before ${FILE_LAYOUT_MIGRATION_VERSION} '${FILE_LAYOUT_MIGRATION_NAME}'; use the composed owning build; do not edit migration stamps`;
}

export const REQUIRED_FILE_LAYOUT_VERSION = FILE_INDEX_LAYOUT_VERSION;
