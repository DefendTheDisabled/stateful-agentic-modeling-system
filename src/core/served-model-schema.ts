/**
 * CP-stm-126 C1, migration 22: the served model of each assessment row. Four nullable columns and one partial index on
 * session_agents, added only here, never in applySchema or SESSION_AGENTS_TABLE_DDL: migration 1 calls applySchema and
 * migration 11's CP-068 classifier requires the exact nine-column table (state-model:2143). Fresh and existing
 * databases reach the columns through this one migration. No existing row or value is changed.
 */
import type { Database } from 'bun:sqlite';
import { VECTOR_SWITCH_MIGRATION_NAME, VECTOR_SWITCH_MIGRATION_VERSION } from './vector-switch-schema.js';

export const SERVED_MODEL_MIGRATION_VERSION = 22;
export const SERVED_MODEL_MIGRATION_NAME = 'cp126_served_model_attribution';

/** The bases a row's model can have. `notes`, `tree` and `config` are written only by the history port (CP §9). */
export const MODEL_BASES = ['named', 'notes', 'tree', 'config', 'mixed', 'unknown'] as const;
export type ModelBasis = typeof MODEL_BASES[number];
/** Bases under which `model` is set; every other basis (and NULL, never derived) has no model. */
export const ATTRIBUTED_BASES: ReadonlySet<string> = new Set(['named', 'notes', 'tree', 'config']);

export const SERVED_MODEL_COLUMNS = [
  ['assessed_session_id', 'TEXT'],
  ['model', 'TEXT'],
  ['model_basis', `TEXT CHECK (model_basis IN (${MODEL_BASES.map(basis => `'${basis}'`).join(',')}))`],
  ['model_evidence', 'TEXT CHECK (model_evidence IS NULL OR json_valid(model_evidence))'],
] as const;

export const SERVED_MODEL_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS idx_session_agents_model ON session_agents(agent_id, model) WHERE model IS NOT NULL';

function one(db: Database, sql: string, ...params: (string | number)[]): Record<string, unknown> | null {
  const statement = db.prepare(sql);
  try { return statement.get(...params) as Record<string, unknown> | null; } finally { statement.finalize(); }
}

const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
/** The text ALTER TABLE leaves at the end of the stored table definition once the four columns are added, in order. */
const TABLE_SUFFIX = normalize(`, ${SERVED_MODEL_COLUMNS.map(([name, type]) => `${name} ${type}`).join(', ')}) STRICT`);
const INDEX_SQL = normalize(SERVED_MODEL_INDEX_DDL.replace(' IF NOT EXISTS', ''));

/**
 * Runs inside the runner's transaction. Re-entry is exact, as for migrations 19-21: when all four columns are already
 * present in exactly the form this migration writes (re-entry after its stamp was removed), it adds nothing and only
 * ensures the index. Any other prior form - some of the columns, a different definition or a different index of the
 * same name - refuses, and nothing is adopted or stamped.
 */
export function applyServedModelSchema(db: Database): void {
  const statement = db.prepare("SELECT name FROM pragma_table_xinfo('session_agents')");
  let present: Set<string>;
  try { present = new Set((statement.all() as Array<{ name: string }>).map(row => row.name)); } finally { statement.finalize(); }
  if (!present.size) throw new Error('CP126_SESSION_AGENTS_MISSING: session_agents is absent; migration 22 refused');
  const existing = SERVED_MODEL_COLUMNS.filter(([name]) => present.has(name)).map(([name]) => name);
  const index = one(db, "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_session_agents_model'")?.sql as string | null | undefined;
  if (index !== undefined && (typeof index !== 'string' || normalize(index) !== INDEX_SQL)) {
    throw new Error('CP126_INDEX_CONFLICT: idx_session_agents_model exists in another form; migration 22 refused (not stamped)');
  }
  if (existing.length) {
    const table = one(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'")?.sql;
    if (existing.length !== SERVED_MODEL_COLUMNS.length || typeof table !== 'string' || !normalize(table).endsWith(TABLE_SUFFIX)) {
      throw new Error(`CP126_COLUMN_CONFLICT: session_agents already has ${existing.join(', ')} in another form; migration 22 refused (not stamped)`);
    }
  } else {
    for (const [name, type] of SERVED_MODEL_COLUMNS) db.exec(`ALTER TABLE session_agents ADD COLUMN ${name} ${type}`);
  }
  db.exec(SERVED_MODEL_INDEX_DDL);
}

export function servedModelPredecessorConflict(db: Database): string | null {
  const previous = one(db, 'SELECT name FROM schema_migrations WHERE version=?', VECTOR_SWITCH_MIGRATION_VERSION);
  return previous?.name === VECTOR_SWITCH_MIGRATION_NAME ? null
    : `CP126_PREDECESSOR_MISSING_OR_FOREIGN: requires ${VECTOR_SWITCH_MIGRATION_VERSION} '${VECTOR_SWITCH_MIGRATION_NAME}' before ${SERVED_MODEL_MIGRATION_VERSION} '${SERVED_MODEL_MIGRATION_NAME}'; use the composed owning build or a compatible backup; do not edit migration stamps`;
}

/** Slot 22 is bound to its name before any migration runs and again under the migration lock (state-model:1460). */
export function servedModelSlotConflict(db: Database): string | null {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) return null;
  const own = one(db, 'SELECT name FROM schema_migrations WHERE version=?', SERVED_MODEL_MIGRATION_VERSION);
  if (own && own.name !== SERVED_MODEL_MIGRATION_NAME) return `CP126_MIGRATION_SLOT_CONFLICT: expected ${SERVED_MODEL_MIGRATION_VERSION} '${SERVED_MODEL_MIGRATION_NAME}', found '${own.name}'; use the owning build or a compatible backup; do not edit migration stamps`;
  const maximum = one(db, 'SELECT MAX(version) AS version FROM schema_migrations')?.version as number | null;
  if (!own && (maximum ?? 0) >= SERVED_MODEL_MIGRATION_VERSION) return `CP126_MIGRATION_STAMP_MISSING: expected ${SERVED_MODEL_MIGRATION_VERSION} '${SERVED_MODEL_MIGRATION_NAME}'; use the owning build or a compatible backup; do not edit migration stamps`;
  return own ? servedModelPredecessorConflict(db) : null;
}

/** True when this database carries migration 22 by its number and name (the port's preflight reads this too). */
export function servedModelSchemaPresent(db: Database): boolean {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) return false;
  return one(db, 'SELECT name FROM schema_migrations WHERE version=?', SERVED_MODEL_MIGRATION_VERSION)?.name === SERVED_MODEL_MIGRATION_NAME;
}
