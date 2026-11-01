/** CP-stm-108 migration 21: per-consumer vector-family state and the generic drain's work claims. Ordinary tables
 * only: no sqlite-vec, no model files, no inference, no vector rewrite (CP §2.5.1 "Initial state"; §12.9).
 *
 * vector_consumers holds, per consumer, the family readers and inline producers use (active), the family being filled
 * (target), the previous family kept current for rollback (retained), an explicit project pin and the last pre-switch
 * check. The seed names today's three nomic tables with active_space NULL: their space is whatever CP-106's
 * vector_table_spaces records, untouched, so every legacy vector keeps its identity and an unswitched project does no
 * new work (G-REGRESS). v0.11 §12.5 S3: no events table; active_since dates each switch. No target_baseline_* columns
 * (§12.9: CP-111 ships first and refills nomic).
 *
 * vector_family_work holds work claims and per-row failure state for non-nomic families only (nomic keeps
 * embedding_status). §12.5 S2: no deaths column; attempts and retry_after back a failing row off; only an input refusal
 * makes a row unembeddable. The row key column is vec_rowid (as in vector_provenance), not "rowid", which an ordinary
 * table would shadow.
 */
import type { Database } from 'bun:sqlite';
import { FILE_SEARCH_OBSERVATION_MIGRATION_NAME, FILE_SEARCH_OBSERVATION_MIGRATION_VERSION } from './file-search-observation-schema.js';
import { referenceTableDefinition, storedTableDefinition } from './table-definition.js';

/** Registry (ISC 12818; state-model:1735, 1460): 21 after genuine CP-113 20. Never derived from a local MAX. */
export const VECTOR_SWITCH_MIGRATION_VERSION = 21;
export const VECTOR_SWITCH_MIGRATION_NAME = 'cp108_vector_space_switch';

export const VECTOR_CONSUMERS = Object.freeze(['state', 'files', 'sessions'] as const);
export type VectorConsumer = (typeof VECTOR_CONSUMERS)[number];
/** Nomic's families keep their legacy names (contract v1.1 §4). */
export const LEGACY_CONSUMER_TABLES: Readonly<Record<VectorConsumer, string>> = Object.freeze({
  state: 'vec_state_entries', files: 'vec_project_files', sessions: 'vec_session_messages',
});

export const VECTOR_SWITCH_DDL = `
CREATE TABLE IF NOT EXISTS vector_consumers (
  consumer TEXT PRIMARY KEY CHECK (consumer IN ('state','files','sessions')),
  active_table TEXT NOT NULL,
  active_space TEXT,
  active_since TEXT,
  target_table TEXT,
  target_space TEXT,
  parked_at TEXT,
  retained_table TEXT,
  retained_space TEXT,
  retained_at TEXT,
  pinned_space TEXT,
  pin_reason TEXT,
  pinned_at TEXT,
  catching_up_since TEXT,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  check_generation INTEGER,
  check_layout_generation INTEGER,
  check_result TEXT,
  checked_at TEXT,
  CHECK ((target_table IS NULL) = (target_space IS NULL)),
  CHECK (parked_at IS NULL OR target_table IS NOT NULL),
  CHECK ((retained_table IS NULL) = (retained_at IS NULL)),
  CHECK (retained_table IS NOT NULL OR retained_space IS NULL),
  CHECK (target_table IS NULL OR target_table <> active_table),
  CHECK (retained_table IS NULL OR (retained_table <> active_table AND retained_table IS NOT target_table)),
  CHECK (target_space IS NULL OR (target_space IS NOT active_space AND target_space IS NOT retained_space)),
  CHECK (retained_space IS NULL OR retained_space IS NOT active_space),
  CHECK ((pinned_space IS NULL) = (pin_reason IS NULL) AND (pinned_space IS NULL) = (pinned_at IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS vector_family_work (
  vec_table TEXT NOT NULL,
  vec_rowid INTEGER NOT NULL,
  input_sha256 TEXT,
  claim_id TEXT,
  owner TEXT,
  claimed_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  retry_after INTEGER,
  state TEXT NOT NULL CHECK (state IN ('claimed','waiting','unembeddable')),
  reason TEXT,
  CHECK (state <> 'claimed' OR (claim_id IS NOT NULL AND claimed_at IS NOT NULL)),
  CHECK (state <> 'waiting' OR retry_after IS NOT NULL),
  CHECK (state <> 'unembeddable' OR reason IS NOT NULL),
  PRIMARY KEY (vec_table, vec_rowid)
) STRICT, WITHOUT ROWID;
`;

/** Create-only and idempotent; fresh (applySchema) and migrated databases consume the same DDL and seed. */
export function applyVectorSwitchSchema(db: Database): void {
  db.exec(VECTOR_SWITCH_DDL);
  // IF NOT EXISTS skips any object of the same name: refuse unless both are exactly these tables.
  for (const table of ['vector_consumers', 'vector_family_work']) {
    if (storedTableDefinition(db, table) !== referenceTableDefinition(VECTOR_SWITCH_DDL, table)) throw new Error(`CP108_SWITCH_SCHEMA_CONFLICT: ${table}`);
  }
  const seed = db.prepare('INSERT OR IGNORE INTO vector_consumers(consumer,active_table) VALUES (?,?)');
  try { for (const consumer of VECTOR_CONSUMERS) seed.run(consumer, LEGACY_CONSUMER_TABLES[consumer]); }
  finally { seed.finalize(); }
}

export function vectorSwitchSchemaPresent(db: Database): boolean {
  const statement = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('vector_consumers','vector_family_work')");
  try { return (statement.get() as { n: number }).n === 2; } finally { statement.finalize(); }
}

function one(db: Database, sql: string, ...params: (string | number)[]): Record<string, unknown> | null {
  const statement = db.prepare(sql);
  try { return statement.get(...params) as Record<string, unknown> | null; } finally { statement.finalize(); }
}

export function vectorSwitchPredecessorConflict(db: Database): string | null {
  const previous = one(db, 'SELECT name FROM schema_migrations WHERE version=?', FILE_SEARCH_OBSERVATION_MIGRATION_VERSION);
  return previous?.name === FILE_SEARCH_OBSERVATION_MIGRATION_NAME ? null
    : `CP108_PREDECESSOR_MISSING_OR_FOREIGN: requires ${FILE_SEARCH_OBSERVATION_MIGRATION_VERSION} '${FILE_SEARCH_OBSERVATION_MIGRATION_NAME}' before ${VECTOR_SWITCH_MIGRATION_VERSION} '${VECTOR_SWITCH_MIGRATION_NAME}'; use the composed owning build or a compatible backup; do not edit migration stamps`;
}

/** Called before index reconstruction and repeated under the migration lock; a passed slot cannot hide behind MAX. */
export function vectorSwitchSlotConflict(db: Database): string | null {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) return null;
  const own = one(db, 'SELECT name FROM schema_migrations WHERE version=?', VECTOR_SWITCH_MIGRATION_VERSION);
  if (own && own.name !== VECTOR_SWITCH_MIGRATION_NAME) return `CP108_MIGRATION_SLOT_CONFLICT: expected ${VECTOR_SWITCH_MIGRATION_VERSION} '${VECTOR_SWITCH_MIGRATION_NAME}', found '${own.name}'; use the owning build or a compatible backup; do not edit migration stamps`;
  const maximum = one(db, 'SELECT MAX(version) AS version FROM schema_migrations')?.version as number | null;
  if (!own && (maximum ?? 0) >= VECTOR_SWITCH_MIGRATION_VERSION) return `CP108_MIGRATION_STAMP_MISSING: expected ${VECTOR_SWITCH_MIGRATION_VERSION} '${VECTOR_SWITCH_MIGRATION_NAME}'; use the owning build or a compatible backup; do not edit migration stamps`;
  return own ? vectorSwitchPredecessorConflict(db) : null;
}
