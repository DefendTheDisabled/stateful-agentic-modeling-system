/**
 * CP-stm-128 C1, migration 23: the `links` column of state_entries and a partial index on the entries that hold
 * links and are current. Added only here, never in applySchema or CORE_DDL, as migration 22 adds its columns:
 * fresh and existing databases reach the column through this one migration. No existing row or value is changed;
 * every row's `links` is NULL until a write tool gives it links (state-model's slot 23, ISC 18352).
 */
import type { Database } from 'bun:sqlite';
import { SERVED_MODEL_MIGRATION_NAME, SERVED_MODEL_MIGRATION_VERSION } from './served-model-schema.js';

export const ENTRY_LINKS_MIGRATION_VERSION = 23;
export const ENTRY_LINKS_MIGRATION_NAME = 'cp128_state_entry_links';

export const ENTRY_LINKS_COLUMN_DDL = 'links TEXT CHECK (links IS NULL OR json_valid(links))';
/** An index on the entries table, not a derived link index (CP-stm-128 §3.1, §4.3 D6). */
export const ENTRY_LINKS_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS idx_entries_links_current ON state_entries(id) WHERE links IS NOT NULL AND invalid_at IS NULL';

function one(db: Database, sql: string, ...params: (string | number)[]): Record<string, unknown> | null {
  const statement = db.prepare(sql);
  try { return statement.get(...params) as Record<string, unknown> | null; } finally { statement.finalize(); }
}

const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
/** What ALTER TABLE leaves at the end of the stored (STRICT) table definition once the column is added. */
const TABLE_SUFFIX = normalize(`, ${ENTRY_LINKS_COLUMN_DDL}) STRICT`);
const INDEX_SQL = normalize(ENTRY_LINKS_INDEX_DDL.replace(' IF NOT EXISTS', ''));

/** True when state_entries has the `links` column (per connection; the column only ever arrives by migration 23). */
export function entryLinksColumnPresent(db: Database): boolean {
  return one(db, "SELECT 1 AS present FROM pragma_table_xinfo('state_entries') WHERE name = 'links'") !== null;
}

/**
 * Runs inside the runner's transaction. Re-entry is exact, as for migration 22: when the column and the index are
 * already present in exactly the form this migration writes (re-entry after its stamp was removed), it adds nothing.
 * Any other prior form - a `links` column with another definition, or an index of the same name in another form -
 * refuses, and nothing is adopted or stamped.
 */
export function applyEntryLinksSchema(db: Database): void {
  const statement = db.prepare("SELECT name FROM pragma_table_xinfo('state_entries')");
  let present: Set<string>;
  try { present = new Set((statement.all() as Array<{ name: string }>).map(row => row.name)); } finally { statement.finalize(); }
  if (!present.size) throw new Error('CP128_STATE_ENTRIES_MISSING: state_entries is absent; migration 23 refused');
  const index = one(db, "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_entries_links_current'")?.sql as string | null | undefined;
  if (index !== undefined && (typeof index !== 'string' || normalize(index) !== INDEX_SQL)) {
    throw new Error('CP128_INDEX_CONFLICT: idx_entries_links_current exists in another form; migration 23 refused (not stamped)');
  }
  if (present.has('links')) {
    const table = one(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name='state_entries'")?.sql;
    if (typeof table !== 'string' || !normalize(table).endsWith(TABLE_SUFFIX)) {
      throw new Error('CP128_COLUMN_CONFLICT: state_entries already has a links column in another form; migration 23 refused (not stamped)');
    }
  } else {
    db.exec(`ALTER TABLE state_entries ADD COLUMN ${ENTRY_LINKS_COLUMN_DDL}`);
  }
  db.exec(ENTRY_LINKS_INDEX_DDL);
}

export function entryLinksPredecessorConflict(db: Database): string | null {
  const previous = one(db, 'SELECT name FROM schema_migrations WHERE version=?', SERVED_MODEL_MIGRATION_VERSION);
  return previous?.name === SERVED_MODEL_MIGRATION_NAME ? null
    : `CP128_PREDECESSOR_MISSING_OR_FOREIGN: requires ${SERVED_MODEL_MIGRATION_VERSION} '${SERVED_MODEL_MIGRATION_NAME}' before ${ENTRY_LINKS_MIGRATION_VERSION} '${ENTRY_LINKS_MIGRATION_NAME}'; use the composed owning build or a compatible backup; do not edit migration stamps`;
}

/** Slot 23 is bound to its name before any migration runs and again under the migration lock (state-model:1460). */
export function entryLinksSlotConflict(db: Database): string | null {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) return null;
  const own = one(db, 'SELECT name FROM schema_migrations WHERE version=?', ENTRY_LINKS_MIGRATION_VERSION);
  if (own && own.name !== ENTRY_LINKS_MIGRATION_NAME) return `CP128_MIGRATION_SLOT_CONFLICT: expected ${ENTRY_LINKS_MIGRATION_VERSION} '${ENTRY_LINKS_MIGRATION_NAME}', found '${own.name}'; use the owning build or a compatible backup; do not edit migration stamps`;
  const maximum = one(db, 'SELECT MAX(version) AS version FROM schema_migrations')?.version as number | null;
  if (!own && (maximum ?? 0) >= ENTRY_LINKS_MIGRATION_VERSION) return `CP128_MIGRATION_STAMP_MISSING: expected ${ENTRY_LINKS_MIGRATION_VERSION} '${ENTRY_LINKS_MIGRATION_NAME}'; use the owning build or a compatible backup; do not edit migration stamps`;
  return own ? entryLinksPredecessorConflict(db) : null;
}
