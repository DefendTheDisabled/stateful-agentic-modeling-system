/**
 * SAMS Schema DDL — Based on Appendix A of SPEC-SAMS
 * 
 * ⚠ DDL from Appendix A is AUTHORITATIVE — do NOT paraphrase or rewrite.
 * ⚠ vec0 DDL is SEPARATE and DYNAMIC — applied only after extension loading (HM-01-003).
 */

import { Database } from 'bun:sqlite';
import { applyFileSearchObservationSchema, fileObservationSlotConflict } from './file-search-observation-schema.js';
import {
  ENTRY_TYPES,
  type SchemaStatus,
  type EmbeddingPath,
  type ExecutionBinding,
} from '../types.js';
import { samsDebug } from './debug.js';
import { SEARCH_RANKING_FAMILY } from '../constants.js';
import { VECTOR_SOURCES, vectorFamilies, vectorFamilySourcesPresent } from '../embedding/vector-family.js';
import { COVERAGE_LOG_DDL, installCoverageLogTriggers } from '../embedding/vector-coverage.js';
import {
  applyFileLayoutSchema, fileLayoutColumnsPresent, missingFileLayoutGuards, fileLayoutSlotConflict,
  FILE_LAYOUT_MIGRATION_VERSION, FILE_LAYOUT_MIGRATION_NAME,
} from './file-layout-schema.js';
import { resetFileSourceReadiness } from '../files/source-state.js';
import { applyVectorSwitchSchema, vectorSwitchSlotConflict } from './vector-switch-schema.js';
import { servedModelSlotConflict } from './served-model-schema.js';
import { entryLinksSlotConflict } from './entry-links-schema.js';
// CP-stm-108: importing the module registers the compiled per-space families before any trigger definition is read.
import { createSpaceFamilySet, isLegacyConsumerTable, namedConsumerTables, removeObsoleteSpaceFamilyStatusTriggers,
  spaceFamilySetForTable } from '../embedding/space-families.js';
import { FAMILY_REBUILD_SEEN_KEY } from '../embedding/vector-space.js';
export { VECTOR_SOURCES } from '../embedding/vector-family.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── CP-068 C-01: canonical session_agents DDL constants ──────────────────────
//
// SINGLE SOURCE. Fresh schema creation (CORE_DDL below) and the CP-068
// `session_agents` rebuild migration (core/migrations.ts) consume these exact
// strings, so a fresh database and a migrated database cannot drift and no
// text-equivalence reconciliation between two hand-maintained SQL bodies is ever
// required (DD-04).
//
// ⚠ Changing any byte here changes BOTH paths. A future CP that alters the role
// invariant must also update or supersede `assertPostCp068RoleInvariant` in
// core/migrations.ts (C-04 / DD-10).

/** Name of the `session_agents.agent_role` CHECK constraint (CP-068 C-01). */
export const SESSION_AGENTS_ROLE_CONSTRAINT_NAME = 'ck_session_agents_agent_role';

/**
 * Bounded role vocabulary admitted by the named CHECK. Mirrors `AgentRole`
 * (types.ts). Deliberately NOT exported from src/index.ts — the package's public
 * surface is unchanged by CP-068.
 */
export const SESSION_AGENTS_ROLE_VALUES: readonly string[] = [
  'principal', 'partner', 'associate', 'assistant', 'state-manager', 'acf-explorer',
];

/**
 * Canonical `session_agents` table DDL (§3.17).
 * The `quality_rating` CHECK is carried VERBATIM, including its trailing `NULL`,
 * which makes it vacuous — preserved deliberately (DD-09 / F-12).
 */
export const SESSION_AGENTS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS session_agents (
    id              INTEGER PRIMARY KEY,
    session_id      TEXT    NOT NULL REFERENCES sessions(id),
    agent_id        TEXT    NOT NULL,
    agent_role      TEXT    CONSTRAINT ck_session_agents_agent_role CHECK (agent_role IN (
                        'principal','partner','associate',
                        'assistant','state-manager','acf-explorer')),
    task_type       TEXT,
    task_description TEXT,
    quality_rating  TEXT    CHECK (quality_rating IN (
                        'exceptional','excellent','high','good-high',
                        'good','medium-high','medium','low',NULL)),
    notes           TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;`;

/** Canonical `agent_task_affinity` view DDL (§3.17) — the sole dependent view. */
export const SESSION_AGENTS_VIEW_DDL = `CREATE VIEW IF NOT EXISTS agent_task_affinity AS
SELECT
    agent_id, task_type,
    COUNT(*) as task_count,
    COUNT(CASE WHEN quality_rating IN ('exceptional','excellent','high') THEN 1 END) as high_quality_count,
    ROUND(
        CAST(COUNT(CASE WHEN quality_rating IN ('exceptional','excellent','high') THEN 1 END) AS REAL) /
        NULLIF(COUNT(*), 0), 2
    ) as quality_ratio,
    MAX(created_at) as last_performed
FROM session_agents
WHERE quality_rating IS NOT NULL
GROUP BY agent_id, task_type
HAVING COUNT(*) >= 2;`;

/** Canonical `session_agents` index DDL — exactly three, in creation order. */
export const SESSION_AGENTS_INDEX_DDL: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_session_agents_session ON session_agents(session_id);`,
  `CREATE INDEX IF NOT EXISTS idx_session_agents_agent ON session_agents(agent_id);`,
  `CREATE INDEX IF NOT EXISTS idx_session_agents_task ON session_agents(agent_id, task_type) WHERE task_type IS NOT NULL;`,
];

/**
 * Convert a canonical CREATE statement into the exact text SQLite persists in
 * `sqlite_master.sql`: `IF NOT EXISTS` is dropped and the trailing `;` is not
 * stored. Everything else — newlines and indentation included — is preserved
 * byte-for-byte, so the result is directly comparable to a stored definition.
 */
export function toStoredDdl(ddl: string): string {
  return ddl
    .replace(/^(CREATE\s+(?:TABLE|VIEW|(?:UNIQUE\s+)?INDEX))\s+IF\s+NOT\s+EXISTS\s+/, '$1 ')
    .replace(/;\s*$/, '');
}

/**
 * Physical compatibility note (CP-070): CORE_DDL intentionally retains the retired
 * `context_consolidated` CHECK value and `injection_log.icm_transformation` column.
 * Active semantic interfaces do not support either artifact. They remain only to avoid
 * an otherwise-unnecessary table rebuild and fresh/migrated-schema divergence, and may
 * be removed only during an independently required and authorized rebuild.
 *
 * Core project-level DDL — everything EXCEPT vec0 virtual tables.
 * This always succeeds regardless of sqlite-vec availability.
 * 
 * Copied VERBATIM from Appendix A (L4271-4822).
 */

/**
 * The three vec0 tables that have a producer, and are therefore attributable (CP-063 §7.2c).
 *
 * `vec_state_nodes` is deliberately absent: no code path writes it, and the production
 * database confirms it — 0 rows against 75,687 in the three below (pass-3 preflight §1).
 */
export const ATTRIBUTABLE_VEC_TABLES = Object.freeze([
  'vec_state_entries',
  'vec_project_files',
  'vec_session_messages',
] as const);

/** A vec0 table whose vectors carry attribution. */
export type AttributableVecTable = (typeof ATTRIBUTABLE_VEC_TABLES)[number];

/**
 * Per-vector execution attribution — CP-063 §13.1a (I), migration 12.
 *
 * ## Why a sidecar rather than columns on the vec0 tables
 *
 * Measured on pinned sqlite-vec `v0.1.9` (evidence
 * `phase-d/migration/CP-063-pass3-migration-design.md` §2):
 *
 * - `ALTER TABLE <vec0> ADD COLUMN` is refused — *"virtual tables may not be altered"*. The
 *   same statement form on an ordinary table succeeds, so the refusal is vec0's, not SQLite's
 *   generally.
 * - vec0 **metadata** columns (`col TEXT`) **cannot hold NULL at all** — omission and an
 *   explicit `NULL` both raise *"Expected text for TEXT metadata column … received NULL"*.
 *   §13.1a (I) requires `NULL = unknown` for history, so that form is eliminated by
 *   capability, not by cost.
 * - vec0 **auxiliary** columns (`+col TEXT`) do hold NULL correctly, but reaching them on an
 *   existing database requires a rebuild: `ALTER TABLE <vec0> RENAME TO` is accepted by the
 *   DDL and leaves the table **unreadable** (the five shadow tables keep their old names), so
 *   the only route is shadow-copy → drop → recreate → copy-back — **two full copies of all
 *   75,687 production vectors** inside one transaction, to add metadata describing only
 *   *future* writes.
 *
 * A sidecar keyed by `(vec_table, vec_rowid)` costs one `CREATE TABLE` and touches no vector
 * byte. The price is that a row can outlive its vector; that is answered by readers joining
 * *from* the vec table (an orphan is unreadable), by every write being `INSERT OR REPLACE` on
 * the composite key (a re-used rowid is re-stamped, never inherited), and by
 * {@link deleteVectorAttribution} at every site that deletes a vector.
 *
 * ## Unknown is row-absence, and only row-absence
 *
 * Both value columns are `NOT NULL`. If "unknown" could ALSO be a NULL column, a half-written
 * row would be indistinguishable from genuine history — and §13.1a (I)'s whole point is that
 * historical provenance stays honestly unknown rather than being synthesized.
 *
 * ## The CHECKs, and what they cost
 *
 * The failure they retire is the one this design most forbids: a write path assembling
 * `${provider}/${dtype}` from the wrong source yields an *untabled* binding — a FALSE
 * attribution, strictly worse than NULL. SQLite cannot alter a CHECK in place, so tabling a
 * third binding later needs a rebuild migration (the pain CP-068 documented). That is accepted
 * because a new binding is already a corpus-semantics event under §3.5.1's parity guard, and
 * `tests/contracts/schema.test.ts` pins this value set to `PROFILE_BINDINGS` so the two cannot
 * diverge silently.
 */
export const VECTOR_ATTRIBUTION_DDL = `CREATE TABLE IF NOT EXISTS vector_attribution (
    vec_table         TEXT    NOT NULL,
    vec_rowid         INTEGER NOT NULL,
    execution_binding TEXT    NOT NULL,
    embedding_path    TEXT    NOT NULL,
    PRIMARY KEY (vec_table, vec_rowid),
    CHECK (vec_table IN ('vec_state_entries','vec_project_files','vec_session_messages')),
    CHECK (execution_binding IN ('cpu/q8','webgpu/fp16')),
    CHECK (embedding_path IN ('scalar','batch'))
) STRICT, WITHOUT ROWID;`;

/** CP-stm-106 ships after CP-104's slot 17; old provisional-17 labs must not be restamped. */
export const VECTOR_PROVENANCE_MIGRATION_VERSION = 18;
export const VECTOR_PROVENANCE_MIGRATION_NAME = 'cp106_vector_provenance';
export const UNKNOWN_LEGACY_SPACE_ID = 'legacy-unknown@legacy';

/** Required predecessor identities, checked before any destructive index reconstruction. */
export const VECTOR_PROVENANCE_PREDECESSORS: ReadonlyArray<readonly [number, string]> = Object.freeze([
  [1, 'initial_schema'], [2, 'cp025_embedding_in_progress_status'],
  [3, 'project_files_fts_update_content_only'], [4, 'state_entries_embedding_status'],
  [5, 'state_entries_embedding_status_check'], [6, 'cp042_utility_decay_twu_twem'],
  [7, 'cp042_audit_modified_at_trigger_columns'], [8, 'cp050_effective_config_snapshot'],
  [9, 'cp052_fts_update_trigger_column_scope'], [10, 'cp053_rename_executor_director_session'],
  [11, 'cp068_session_agents_partner_role'], [12, 'cp063_vector_attribution'],
  [13, 'cp078_injection_log_carriers'], [14, 'cp087_search_observations'],
  ...(SEARCH_RANKING_FAMILY === 'b2c' ? [[15, 'cp087_search_coverage'] as const] : []),
  [16, 'cp094_session_index_directories'],
  [17, 'cp104_history_write_id'],
] as const);

/** Ordinary tables only: migration and routed writes do not require sqlite-vec or model files. */
export const VECTOR_PROVENANCE_DDL = `
CREATE TABLE IF NOT EXISTS vector_spaces (
  space_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('produced','legacy-known','legacy-unknown')),
  label TEXT, model_id TEXT, weights_file TEXT, model_manifest TEXT,
  tokenizer_manifest TEXT, dimensions INTEGER, text_preparation TEXT,
  recorded_at TEXT NOT NULL,
  CHECK (
    (kind = 'produced' AND label IS NOT NULL AND model_id IS NOT NULL
      AND weights_file IS NOT NULL AND model_manifest IS NOT NULL
      AND tokenizer_manifest IS NOT NULL AND dimensions IS NOT NULL
      AND text_preparation IS NOT NULL)
    OR
    (kind = 'legacy-known' AND label IS NOT NULL AND model_id IS NOT NULL
      AND weights_file IS NOT NULL AND model_manifest IS NULL
      AND tokenizer_manifest IS NULL AND dimensions IS NOT NULL
      AND text_preparation IS NOT NULL)
    OR
    (kind = 'legacy-unknown' AND space_id = 'legacy-unknown@legacy'
      AND label IS NULL AND model_id IS NULL AND weights_file IS NULL
      AND model_manifest IS NULL AND tokenizer_manifest IS NULL
      AND dimensions IS NULL AND text_preparation IS NULL)
  )
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS vector_spaces_one_unknown ON vector_spaces(kind)
  WHERE kind = 'legacy-unknown';
CREATE TABLE IF NOT EXISTS vector_table_spaces (
  vec_table TEXT PRIMARY KEY, space_id TEXT REFERENCES vector_spaces(space_id),
  legacy_label TEXT, declared_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS vector_legacy_provisional (
  vec_table TEXT NOT NULL, legacy_space_id TEXT NOT NULL REFERENCES vector_spaces(space_id),
  label TEXT NOT NULL, basis TEXT NOT NULL, decided_at TEXT NOT NULL,
  PRIMARY KEY(vec_table,legacy_space_id)
) STRICT;
CREATE TABLE IF NOT EXISTS vector_legacy_verdicts (
  vec_table TEXT NOT NULL, legacy_space_id TEXT NOT NULL REFERENCES vector_spaces(space_id),
  space_id TEXT NOT NULL REFERENCES vector_spaces(space_id),
  verdict TEXT NOT NULL CHECK(verdict IN ('admitted','refused')),
  failing_pid INTEGER, basis TEXT NOT NULL, decided_at TEXT NOT NULL,
  PRIMARY KEY(vec_table,legacy_space_id,space_id)
) STRICT;
CREATE TABLE IF NOT EXISTS vector_provenance (
  pid INTEGER PRIMARY KEY AUTOINCREMENT, vec_table TEXT NOT NULL,
  vec_rowid INTEGER NOT NULL, space_id TEXT NOT NULL REFERENCES vector_spaces(space_id),
  execution_binding TEXT, embedding_path TEXT CHECK(embedding_path IN ('scalar','batch')),
  input_sha256 TEXT, basis TEXT NOT NULL CHECK(basis IN ('produced','legacy')),
  CHECK(basis='legacy' OR (space_id IS NOT NULL AND execution_binding IS NOT NULL
    AND embedding_path IS NOT NULL AND input_sha256 IS NOT NULL)),
  UNIQUE(vec_table,vec_rowid)
) STRICT;
CREATE INDEX IF NOT EXISTS vector_provenance_by_space ON vector_provenance(vec_table,space_id,vec_rowid);
-- G-PERF: rowids whose coverage inputs changed, written by the vcl_* triggers; the last 65536 entries are retained
-- (vector-coverage.ts, which also restores the prune trigger).
${COVERAGE_LOG_DDL}
`;

export function provenanceTriggerDefinitions(db?: Database): ReadonlyArray<{ name: string; table: string; sourceTable: string; sql: string }> {
  return vectorFamilies().filter(family => !db || family.id in VECTOR_SOURCES || vectorFamilySourcesPresent(db, family))
    .flatMap(family => family.invalidation.map(trigger => ({ ...trigger, table: family.id })));
}

function normalizedTriggerDefinition(sql: string): string {
  return sql.replace(/\bIF\s+NOT\s+EXISTS\s+/i, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
}

/** Missing or changed definitions, not just missing names. No virtual-table access. */
export function missingProvenanceTriggers(db: Database): ReturnType<typeof provenanceTriggerDefinitions> {
  const stored = new Map(db.query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'vp_%'",
  ).all().map(row => [row.name, row.sql]));
  return provenanceTriggerDefinitions(db).filter(trigger =>
    normalizedTriggerDefinition(stored.get(trigger.name) ?? '') !== normalizedTriggerDefinition(trigger.sql));
}

/**
 * Phase-aware after every source rebuild. SQLite permits a trigger naming a missing sidecar,
 * but the next ordinary write then fails; never install until that sidecar exists.
 * Returns the affected tables so startup can withhold their meaning arm until currency audit.
 */
export function installProvenanceTriggers(db: Database): string[] {
  const tables = new Set(db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all().map(row => row.name));
  if (!tables.has('vector_provenance')) return [];
  removeObsoleteSpaceFamilyStatusTriggers(db);
  const changed = new Set<string>();
  for (const trigger of missingProvenanceTriggers(db)) {
    if (!tables.has(trigger.sourceTable)) continue;
    db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    db.exec(trigger.sql);
    changed.add(trigger.table);
  }
  // Same rebuild points; not a currency event (vector-coverage.ts uses its reference form while any is missing).
  installCoverageLogTriggers(db);
  return [...changed];
}

export function assertProvenanceTriggers(db: Database): void {
  const missing = missingProvenanceTriggers(db);
  if (missing.length) throw new Error(`CP106_PROVENANCE_TRIGGERS: ${missing.map(x => x.name).join(', ')}`);
}

/** B1 must reject a foreign CP-106 stamp before it rebuilds any derived source table. */
export function vectorProvenanceSlotConflict(db: Database): string | null {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='schema_migrations' AND type='table'").get()) return null;
  const stamp = db.query<{ name: string }, [number]>(
    'SELECT name FROM schema_migrations WHERE version=?',
  ).get(VECTOR_PROVENANCE_MIGRATION_VERSION);
  if (stamp && stamp.name !== VECTOR_PROVENANCE_MIGRATION_NAME) {
    return `CP106_MIGRATION_SLOT_CONFLICT: migration ${VECTOR_PROVENANCE_MIGRATION_VERSION} is '${stamp.name}', not '${VECTOR_PROVENANCE_MIGRATION_NAME}'; use the owning build or a compatible backup; do not edit migration stamps`;
  }
  const maximum = db.query<{ version: number | null }, []>('SELECT MAX(version) AS version FROM schema_migrations').get()?.version ?? 0;
  if (!stamp && maximum >= VECTOR_PROVENANCE_MIGRATION_VERSION) {
    return `CP106_MIGRATION_STAMP_MISSING: expected ${VECTOR_PROVENANCE_MIGRATION_VERSION} '${VECTOR_PROVENANCE_MIGRATION_NAME}' behind MAX(version)=${maximum}; use the owning build or a compatible backup; do not edit migration stamps`;
  }
  // MAX-based runners cannot fill a missing lower stamp. Refuse before B1 rebuilds anything.
  return vectorProvenancePredecessorConflict(db, maximum);
}

export function vectorProvenancePredecessorConflict(db: Database, throughVersion = Infinity): string | null {
  const stamps = new Map(db.query<{ version: number; name: string }, []>(
    'SELECT version, name FROM schema_migrations',
  ).all().map(row => [row.version, row.name]));
  for (const [version, name] of VECTOR_PROVENANCE_PREDECESSORS) {
    if (version > throughVersion) continue;
    if (stamps.get(version) !== name) return `CP106_PREDECESSOR_MISSING_OR_FOREIGN: expected ${version} '${name}'; use the owning build or a compatible backup; do not edit migration stamps`;
  }
  return null;
}

/**
 * CP-stm-078 §4.3 — what carried each delivery, and what it delivered.
 *
 * Four nullable `injection_log` columns, in this order:
 *
 * - `notice_key` — key of the stored SAMS notice that carried the delivery (`start:…`/`changes:…`);
 * - `carrier_message_id` — for a `sams_search`/`sams_get_state` retrieval, the assistant message
 *   whose tool call returned it;
 * - `observed_revision` — fingerprint of the entry's body text, epistemic status and validity as
 *   delivered (see `computeObservedRevision`);
 * - `carrier_saved` — for a row with a key or carrier: 1 while that carrier exists anywhere in the
 *   session's saved history, 0 once it does not. Null for rows with neither.
 *
 * A row with neither key nor carrier — a request-only delivery, or any row written before this
 * change — keeps its earlier meaning. No backfill.
 *
 * ## Why a function and not CORE_DDL text
 *
 * SQLite persists `ALTER TABLE … ADD COLUMN` by appending `, name TYPE` to the stored CREATE text.
 * Writing the columns into CORE_DDL's CREATE statement would therefore give a fresh database
 * different stored DDL from a migrated one. Instead BOTH paths call
 * {@link applyInjectionLogCarrierSchema}: `applySchema` after CORE_DDL (fresh databases and test
 * fixtures) and migration 13 (existing databases). Fresh and migrated cannot diverge.
 *
 * The indexes are partial: every row written before this change, and every request-only row,
 * has both columns NULL, so a full index would hold one entry per row for nothing. Lookups by
 * `notice_key = ?` or `carrier_message_id = ?` imply the index predicate, so SQLite uses them.
 */
export const INJECTION_LOG_CARRIER_COLUMNS: readonly (readonly [name: string, type: 'TEXT' | 'INTEGER'])[] = [
  ['notice_key', 'TEXT'],
  ['carrier_message_id', 'TEXT'],
  ['observed_revision', 'TEXT'],
  ['carrier_saved', 'INTEGER'],
];

/** The two CP-stm-078 indexes, created after the columns exist. */
export const INJECTION_LOG_CARRIER_INDEX_DDL: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_injection_session_notice ON injection_log(session_id, notice_key) WHERE notice_key IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS idx_injection_session_carrier ON injection_log(session_id, carrier_message_id) WHERE carrier_message_id IS NOT NULL;`,
];

/**
 * Add the CP-stm-078 carrier columns and indexes to `injection_log` if absent. Idempotent:
 * existing columns are left as they are, and the indexes use IF NOT EXISTS. Adds nullable
 * columns with no default, so no existing row is read or rewritten.
 */
export function applyInjectionLogCarrierSchema(db: Database): void {
  const present = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(injection_log)').all().map(c => c.name),
  );
  for (const [name, type] of INJECTION_LOG_CARRIER_COLUMNS) {
    if (!present.has(name)) db.exec(`ALTER TABLE injection_log ADD COLUMN ${name} ${type}`);
  }
  for (const ddl of INJECTION_LOG_CARRIER_INDEX_DDL) db.exec(ddl);
}

/**
 * CP-stm-104 migration 17 (`cp104_history_write_id`): one nullable `state_history.write_id`, the id of the first row of
 * the write a row belongs to. Writers stamp it (write/history.ts stampWriteId); rows journaled before it keep NULL; no
 * backfill. Like applyInjectionLogCarrierSchema, applySchema calls this same function after CORE_DDL, so fresh and
 * migrated stored DDL are identical. Additive: writes and rewrites no row. Idempotent.
 */
export function applyHistoryWriteIdSchema(db: Database): void {
  const present = db.query<{ name: string }, []>('PRAGMA table_info(state_history)').all().some(c => c.name === 'write_id');
  if (!present) db.exec('ALTER TABLE state_history ADD COLUMN write_id INTEGER');
}

// ─── Regenerable index DDL (CP-stm-086 B1) ────────────────────────────────────
//
// The session-index and file-index tables are regenerable: a backup copy drops them, and
// `ensureIndexTables` re-creates them on a restored database from THESE constants. Each is
// interpolated into CORE_DDL at its original place, so a fresh database is unchanged and the
// two paths cannot diverge (the reason VECTOR_ATTRIBUTION_DDL is interpolated too).

const PROJECT_FILE_MANIFEST_DDL = `CREATE TABLE IF NOT EXISTS project_file_manifest (
    id              INTEGER PRIMARY KEY,
    file_path       TEXT    NOT NULL UNIQUE,
    file_hash       TEXT    NOT NULL,
    file_mtime      REAL    NOT NULL,
    file_size       INTEGER NOT NULL,
    parser_type     TEXT    NOT NULL DEFAULT 'plaintext'
                    CHECK(parser_type IN ('markdown', 'typescript', 'python', 'plaintext')),
    file_category   TEXT    NOT NULL DEFAULT 'project_file'
                    CHECK(file_category IN ('project_file', 'todo_registry', 'roadmap', 'spec', 'config')),
    write_authority TEXT    NOT NULL DEFAULT 'project'
                    CHECK(write_authority IN ('user_authored', 'project', 'sams_export')),
    index_status    TEXT    NOT NULL DEFAULT 'pending'
                    CHECK(index_status IN ('pending', 'indexed', 'dirty', 'error')),
    chunk_count     INTEGER NOT NULL DEFAULT 0,
    last_indexed_at TEXT,
    error_message   TEXT
) STRICT;`;

const PROJECT_FILES_DDL = `CREATE TABLE IF NOT EXISTS project_files (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id         INTEGER NOT NULL REFERENCES project_file_manifest(id) ON DELETE CASCADE,
    section_key     TEXT    NOT NULL,
    section_hash    TEXT    NOT NULL,
    chunk_index     INTEGER NOT NULL,
    chunk_content   TEXT    NOT NULL,
    line_start      INTEGER,
    line_end        INTEGER,
    section_heading TEXT,
    embedding_status TEXT   NOT NULL DEFAULT 'pending'
                    CHECK(embedding_status IN ('pending', 'in_progress', 'complete', 'failed')),
    last_indexed_at TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE(file_id, section_key, chunk_index)
) STRICT;`;

const PROJECT_FILES_FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS project_files_fts USING fts5(
    chunk_content, section_heading,
    content='project_files', content_rowid='id',
    tokenize='porter ascii'
);`;

const PROJECT_FILES_FTS_TRIGGERS_DDL = `CREATE TRIGGER IF NOT EXISTS project_files_fts_insert AFTER INSERT ON project_files BEGIN
    INSERT INTO project_files_fts(rowid, chunk_content, section_heading)
    VALUES (new.id, new.chunk_content, new.section_heading);
END;

CREATE TRIGGER IF NOT EXISTS project_files_fts_delete AFTER DELETE ON project_files BEGIN
    INSERT INTO project_files_fts(project_files_fts, rowid, chunk_content, section_heading)
    VALUES ('delete', old.id, old.chunk_content, old.section_heading);
END;

DROP TRIGGER IF EXISTS project_files_fts_update;

CREATE TRIGGER project_files_fts_update AFTER UPDATE OF chunk_content, section_heading ON project_files BEGIN
    INSERT INTO project_files_fts(project_files_fts, rowid, chunk_content, section_heading)
    VALUES ('delete', old.id, old.chunk_content, old.section_heading);
    INSERT INTO project_files_fts(rowid, chunk_content, section_heading)
    VALUES (new.id, new.chunk_content, new.section_heading);
END;`;

const PROJECT_FILES_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_files_file_id ON project_files(file_id);
CREATE INDEX IF NOT EXISTS idx_files_section ON project_files(file_id, section_key);
CREATE INDEX IF NOT EXISTS idx_manifest_status ON project_file_manifest(index_status)
    WHERE index_status IN ('pending', 'error');
CREATE INDEX IF NOT EXISTS idx_manifest_category ON project_file_manifest(file_category);
CREATE INDEX IF NOT EXISTS idx_files_embedding_status ON project_files(embedding_status)
    WHERE embedding_status = 'pending';`;

const PROJECT_FILES_INDEX_NAMES = ['idx_files_file_id', 'idx_files_section', 'idx_files_embedding_status'] as const;

/**
 * The three project_files query indexes, created when project_files exists and any is missing; true when it created
 * them. For a run of migrations that included migration 2: migration 1 creates them, and migration 2 rebuilds
 * project_files without them. ensureIndexTables repairs that too, but runs before the migrations, so a fresh
 * database lacked them until its second start (found by the release upgrade tests, tests/upgrade). Idempotent.
 */
export function ensureProjectFileIndexes(db: Database): boolean {
  const names = new Set(db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE name IN (
    'project_files', 'project_file_manifest', 'idx_files_file_id', 'idx_files_section', 'idx_files_embedding_status')`)
    .all().map(row => row.name));
  if (!names.has('project_files') || !names.has('project_file_manifest')) return false;
  if (PROJECT_FILES_INDEX_NAMES.every(name => names.has(name))) return false;
  db.exec(PROJECT_FILES_INDEX_DDL);
  return true;
}

const SESSION_MESSAGE_EMBEDDINGS_DDL = `CREATE TABLE IF NOT EXISTS session_message_embeddings (
    id              INTEGER PRIMARY KEY,
    session_id      TEXT    NOT NULL,
    message_index   INTEGER NOT NULL,
    chunk_index     INTEGER NOT NULL DEFAULT 0,
    role            TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
    content_hash    TEXT    NOT NULL,
    content_preview TEXT,
    embedding_status TEXT   NOT NULL DEFAULT 'pending'
                           CHECK (embedding_status IN ('pending', 'in_progress', 'complete', 'failed', 'skipped')),
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE(session_id, message_index, chunk_index)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_session_msg_embed_status ON session_message_embeddings(embedding_status)
    WHERE embedding_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_session_msg_session ON session_message_embeddings(session_id);`;

/**
 * CP-stm-094 E2: one row per indexed session. A nonnull `directory_key` is this database's
 * admitted-own certificate (and its provenance); a row with null key is classified but withheld;
 * no row means awaiting classification. `source_key` names the session store whose text the
 * index holds (null only for an unresolved legacy source). UNIQUE data: backups keep it, and
 * B1's index re-creation leaves it in place. Shared by CORE_DDL (fresh) and migration 16.
 */
export const SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION = 16;
export const SESSION_INDEX_DIRECTORIES_MIGRATION_NAME = 'cp094_session_index_directories';

/**
 * CP-stm-104: per-write identity in the change history. The number follows ship order (Principal's registry ruling,
 * ISC 6169): 17 ships with CP-104 in the coming deployment; CP-093 C1 moves to 18 at its later build. Change only by a
 * new registry ruling; the composer re-checks ascending order with no gaps at every composition.
 */
export const CP104_HISTORY_WRITE_ID_MIGRATION_VERSION = 17;
export const CP104_HISTORY_WRITE_ID_MIGRATION_NAME = 'cp104_history_write_id';

/**
 * Whether this database ran CP-stm-094 E's catalog migration, by version AND name: `applied`
 * (stamped 16 as `cp094_session_index_directories`), `absent` (no stamp 16), or `foreign` (16
 * stamped by another migration - not E, whatever the max version says). Read-only; a database
 * without `schema_migrations` is `absent`.
 */
export function sessionScopeMigrationStamp(db: Database): 'applied' | 'absent' | 'foreign' {
  const stamp = sessionScopeSlotStamp(db);
  if (!stamp) return 'absent';
  return stamp.name === SESSION_INDEX_DIRECTORIES_MIGRATION_NAME ? 'applied' : 'foreign';
}

/** The `schema_migrations` row at version 16 (name and applied time), or null. Read-only. */
export function sessionScopeSlotStamp(db: Database): { name: string; applied_at: string | null } | null {
  return migrationSlotStamp(db, SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION);
}

/** The stamp row of one migration version, or null (no stamp, or no schema_migrations table yet). */
export function migrationSlotStamp(db: Database, version: number): { name: string; applied_at: string | null } | null {
  const statement = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  let hasTable: boolean;
  try { hasTable = statement.get() !== null; } finally { statement.finalize(); }
  if (!hasTable) return null;
  const stamp = db.prepare('SELECT name, applied_at FROM schema_migrations WHERE version = ?');
  try {
    return (stamp.get(version) as { name: string; applied_at: string | null } | null) ?? null;
  } finally { stamp.finalize(); }
}

/**
 * The refusal for a version-16 stamp another migration made (CP-stm-094 audit M-E5/S-E3): what
 * happened, how to identify the owner, and the safe ways out - never editing the stamp.
 */
export function sessionScopeSlotConflictMessage(stamp: { name: string; applied_at: string | null }): string {
  return migrationSlotConflictMessage(SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION, SESSION_INDEX_DIRECTORIES_MIGRATION_NAME, stamp);
}

/** The refusal for a numbered slot stamped by another migration (state-model:1460); version 16's text, any slot. */
export function migrationSlotConflictMessage(version: number, definedName: string, stamp: { name: string; applied_at: string | null }): string {
  return `MIGRATION_SLOT_CONFLICT: schema version ${version} of this project database is `
    + `stamped '${stamp.name}' (applied ${stamp.applied_at ?? 'at an unrecorded time'} UTC), but this build defines that version `
    + `as '${definedName}'. Nothing was changed. The stamp's name identifies the build that `
    + `owns the slot: its prefix names the change proposal (for example 'cp093_...' is CP-stm-093), and that build's `
    + `src/core/migrations.ts lists the name. Safe ways out: open this project with that build; or close every window `
    + `of the project and restore its database from a backup taken before that build first opened it (the backup `
    + `date must be before the applied time above; see /sams-backup-restore). Do not rename or delete schema_migrations `
    + `rows: the stamp records changes the other build made, and editing it hides them. If neither way out is `
    + `available, stop and ask the project's lead.`;
}

export const SESSION_INDEX_DIRECTORIES_DDL = `CREATE TABLE IF NOT EXISTS session_index_directories (
    session_id TEXT PRIMARY KEY,
    directory_key TEXT,
    source_key TEXT,
    CHECK (directory_key IS NULL OR source_key IS NOT NULL)
) STRICT;`;

const SESSION_CONTENT_FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS session_content_fts USING fts5(
    session_id UNINDEXED,
    message_id UNINDEXED,
    chunk_index UNINDEXED,
    content,
    tokenize='porter unicode61'
);`;

const CORE_DDL = `
-- Project metadata (runtime STATE only — CP-050: holds NO authoritative config)
CREATE TABLE IF NOT EXISTS project_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    modified_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Effective config snapshot (§2.4, CP-050) — DIAGNOSTIC / PORTABILITY MIRROR.
-- Regenerated (full-replace) every startup with the complete effective SamsConfig.
-- Authoritative ONLY for cross-project reads against a remote DB (getDecayConfig's
-- no-config path) and for portability if sams.json is lost; NEVER read by the local
-- decision path. Non-scalar values (arrays/records) are JSON-encoded.
CREATE TABLE IF NOT EXISTS effective_config_snapshot (
    key            TEXT PRIMARY KEY,
    value          TEXT NOT NULL,
    regenerated_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Primary state storage
CREATE TABLE IF NOT EXISTS state_entries (
    id                      INTEGER PRIMARY KEY,
    entry_id                TEXT    NOT NULL UNIQUE,
    type                    TEXT    NOT NULL CHECK (type IN (
                                'project_state', 'working_model', 'decision',
                                'constraint', 'agent_state', 'context_consolidated',
                                'todo', 'observation', 'guide')),
    section                 TEXT,
    title                   TEXT,
    content                 TEXT    NOT NULL,
    compact_summary         TEXT,
    estimated_tokens        INTEGER,
    valid_at                TEXT,
    invalid_at              TEXT,
    expired_at              TEXT,
    created_at              TEXT    NOT NULL DEFAULT (datetime('now')),
    modified_at             TEXT    NOT NULL DEFAULT (datetime('now')),
    executor_session_id     TEXT,
    director_session_id     TEXT,
    actor_type              TEXT    NOT NULL CHECK (actor_type IN ('agent','user','icm','system')),
    actor_id                TEXT,
    subject_type            TEXT    CHECK (subject_type IN (
                                'agent','tool','subsystem','concept','external_system')),
    subject_id              TEXT,
    epistemic_status        TEXT    NOT NULL DEFAULT 'asserted'
                            CHECK (epistemic_status IN (
                                'asserted','hypothesis','verified',
                                'disputed','eliminated','superseded')),
    foundational            INTEGER NOT NULL DEFAULT 0 CHECK (foundational IN (0, 1)),
    confidence              REAL    NOT NULL DEFAULT 0.8 CHECK (confidence BETWEEN 0.0 AND 1.0),
    confidence_source       TEXT    NOT NULL DEFAULT 'inferred'
                            CHECK (confidence_source IN ('explicit','inferred','derived','bayesian')),
    merge_generation INTEGER NOT NULL DEFAULT 0,
    injection_priority      TEXT    NOT NULL DEFAULT 'SEARCH_AVAILABLE'
                            CHECK (injection_priority IN ('ALWAYS_LOADED','SEARCH_AVAILABLE','ARCHIVE')),
    version                 INTEGER NOT NULL DEFAULT 1,
    supersedes_id           INTEGER REFERENCES state_entries(id),
    supersession_reason     TEXT,
    times_derived           INTEGER NOT NULL DEFAULT 1,
    storage_strength        REAL    NOT NULL DEFAULT 0.5,
    retrieval_strength      REAL    NOT NULL DEFAULT 1.0,
    last_accessed_at        TEXT,
    access_count            INTEGER NOT NULL DEFAULT 0,
    avg_access_spacing_days REAL,
    access_utility_sum          REAL    NOT NULL DEFAULT 0.0,
    twu                         REAL    NOT NULL DEFAULT 0.0,
    twem                        REAL    NOT NULL DEFAULT 0.0,
    last_twu_session_index      INTEGER,
    last_useful_accessed_at     TEXT,
    avg_useful_spacing_days     REAL,
    negative_feedback_count     INTEGER NOT NULL DEFAULT 0,
    created_session_index               INTEGER,
    last_useful_accessed_session_index  INTEGER,
    avg_session_gap                     REAL,
    preserve_until          TEXT,
    tags                    TEXT,
    triggers                TEXT,
    content_hash            TEXT,
    embedding_status        TEXT NOT NULL DEFAULT 'pending'
                            CHECK(embedding_status IN ('pending', 'in_progress', 'complete', 'failed')),
    metadata                TEXT
) STRICT;

-- Version history
CREATE TABLE IF NOT EXISTS state_history (
    id              INTEGER PRIMARY KEY,
    state_entry_id  INTEGER NOT NULL REFERENCES state_entries(id) ON DELETE CASCADE,
    action          TEXT    NOT NULL DEFAULT 'WRITE'
                    CHECK (action IN ('WRITE')),
    sequence_number INTEGER NOT NULL,
    field_changed   TEXT    NOT NULL,
    old_value       TEXT,
    new_value       TEXT    NOT NULL,
    change_reason   TEXT,
    actor_type      TEXT    NOT NULL CHECK (actor_type IN ('agent','user','icm','system')),
    actor_id        TEXT,
    session_id      TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE(state_entry_id, sequence_number)
) STRICT;

-- AUDN audit trail (APPEND-ONLY)
CREATE TABLE IF NOT EXISTS write_audit_log (
    id                    INTEGER PRIMARY KEY,
    action                TEXT    NOT NULL CHECK (action IN (
                              'ADD','UPDATE','DELETE','NO_OP',
                              'REINFORCE','MERGE','SUPERSEDE','CREATE')),
    target_state_entry_id INTEGER REFERENCES state_entries(id),
    proposed_content      TEXT,
    existing_content      TEXT,
    similarity_score      REAL,
    decision_reason       TEXT    NOT NULL,
    actor_type            TEXT    NOT NULL CHECK (actor_type IN ('agent','user','icm','system')),
    actor_id              TEXT,
    session_id            TEXT,
    processing_tier       TEXT    CHECK (processing_tier IN (
                              'rule_based','llm_assisted','background_synthesis')),
    created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Provenance chains
CREATE TABLE IF NOT EXISTS state_lineage (
    id                        INTEGER PRIMARY KEY,
    synthesized_state_entry_id INTEGER NOT NULL REFERENCES state_entries(id) ON DELETE CASCADE,
    source_state_entry_id      INTEGER REFERENCES state_entries(id),
    source_session_id          TEXT,
    contribution_type          TEXT    NOT NULL DEFAULT 'primary'
                               CHECK (contribution_type IN ('primary','supporting','context','migration_source')),
    created_at                 TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Sessions
CREATE TABLE IF NOT EXISTS sessions (
    id              TEXT PRIMARY KEY,
    started_at      TEXT NOT NULL,
    ended_at        TEXT,
    last_activity_at TEXT,
    summary         TEXT,
    primary_agent   TEXT,
    session_index   INTEGER,
    agent_count     INTEGER DEFAULT 1,
    entries_created  INTEGER DEFAULT 0,
    entries_modified INTEGER DEFAULT 0,
    entries_accessed INTEGER DEFAULT 0,
    queries_executed INTEGER DEFAULT 0,
    context_peak_pct REAL,
    injection_budget INTEGER,
    entries_loaded   INTEGER,
    user_prompt_hash TEXT,
    session_id_path  TEXT,
    delegation_path  TEXT,
    parent_session_id TEXT,
    metadata        TEXT
) STRICT;

-- Injection tracking
CREATE TABLE IF NOT EXISTS injection_log (
    id                INTEGER PRIMARY KEY,
    session_id        TEXT    NOT NULL,
    state_entry_id    INTEGER NOT NULL REFERENCES state_entries(id),
    content_hash      TEXT    NOT NULL,
    injected_at       TEXT    NOT NULL DEFAULT (datetime('now')),
    injection_type    TEXT    NOT NULL CHECK (injection_type IN (
                           'initial','search_result','explicit_get','refresh',
                           'activation','mode3_retrieval','critical_monitor',
                           'reintroduction')),
    message_position  INTEGER,
    still_in_context  INTEGER DEFAULT 1,
    icm_transformation TEXT   CHECK (icm_transformation IN ('distilled','compressed','pruned'))
) STRICT;

-- Graph layer (schema defined, usage deferred to phase 2)
CREATE TABLE IF NOT EXISTS state_nodes (
    id              INTEGER PRIMARY KEY,
    state_entry_id  INTEGER REFERENCES state_entries(id),
    name            TEXT    NOT NULL,
    node_type       TEXT    NOT NULL,
    content         TEXT,
    properties      TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    modified_at     TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE TABLE IF NOT EXISTS state_edges (
    id          INTEGER PRIMARY KEY,
    source_id   INTEGER NOT NULL REFERENCES state_nodes(id) ON DELETE CASCADE,
    target_id   INTEGER NOT NULL REFERENCES state_nodes(id) ON DELETE CASCADE,
    edge_type   TEXT    NOT NULL CHECK (edge_type IN (
                    'semantic','causal','temporal','entity',
                    'references','depends_on','contradicts','supports')),
    label       TEXT,
    weight      REAL    NOT NULL DEFAULT 1.0,
    valid_at    TEXT,
    invalid_at  TEXT,
    is_dormant       INTEGER NOT NULL DEFAULT 0,
    last_activated_at TEXT,
    created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
    properties       TEXT
) STRICT;

-- Co-activation tracking (§3.12)
CREATE TABLE IF NOT EXISTS coactivation_pairs (
    a_entry_id TEXT NOT NULL,
    b_entry_id TEXT NOT NULL,
    coactivation_count INTEGER NOT NULL DEFAULT 0,
    last_coactivated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (a_entry_id, b_entry_id)
) STRICT;

-- Transition tracking / PAS-lite (§3.13)
CREATE TABLE IF NOT EXISTS transition_counts (
    from_entry_id TEXT NOT NULL,
    to_entry_id   TEXT NOT NULL,
    count         INTEGER NOT NULL DEFAULT 0,
    last_seen_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (from_entry_id, to_entry_id)
) STRICT;

-- Session-agent activity (§3.17) — canonical DDL, shared with the CP-068 migration (C-01)
${SESSION_AGENTS_TABLE_DDL}

-- Agent task affinity view (§3.17)
${SESSION_AGENTS_VIEW_DDL}

-- Delegation telemetry (§3.18)
CREATE TABLE IF NOT EXISTS delegation_events (
    id                      INTEGER PRIMARY KEY,
    delegation_id           TEXT    NOT NULL UNIQUE,
    session_id              TEXT    NOT NULL,
    caller_agent_id         TEXT    NOT NULL,
    callee_agent_id         TEXT,
    task_type               TEXT,
    output_mode             TEXT    DEFAULT 'unknown' CHECK (output_mode IN (
                                'unknown','a2a','relay_file','direct_edit','direct_tool','none')),
    used_persistent_session INTEGER NOT NULL DEFAULT 0 CHECK (used_persistent_session IN (0,1)),
    prompt_tokens           INTEGER,
    context_package_type    TEXT    CHECK (context_package_type IN (
                                'full_docs','snippets','relay_file','state_only','mixed')),
    outcome_status          TEXT    NOT NULL CHECK (outcome_status IN (
                                'completed','partial','aborted','rejected','superseded','not_delegated')),
    quality_score           REAL    CHECK (quality_score BETWEEN 0.0 AND 1.0),
    quality_label           TEXT,
    failure_cause           TEXT    CHECK (failure_cause IN (
                                'none','insufficient_context','task_misunderstanding',
                                'output_truncation','tool_failure','timeout',
                                'factual_error','reasoning_gap','other')),
    retry_of_id             INTEGER REFERENCES delegation_events(id),
    artifact_path           TEXT,
    created_at              TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Retrieval feedback (§3.19)
CREATE TABLE IF NOT EXISTS retrieval_feedback (
    id                    INTEGER PRIMARY KEY,
    state_entry_id        INTEGER NOT NULL REFERENCES state_entries(id) ON DELETE CASCADE,
    session_id            TEXT    NOT NULL,
    retrieval_mode        TEXT    NOT NULL CHECK (retrieval_mode IN (
                            'search','context','activation','direct_get')),
    rank_position         INTEGER,
    useful_score          REAL    NOT NULL CHECK (useful_score BETWEEN 0.0 AND 1.0),
    feedback_reason       TEXT,
    feedback_actor_type   TEXT    NOT NULL CHECK (feedback_actor_type IN ('agent','user','system')),
    feedback_actor_id     TEXT,
    created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Validation findings (§3.20)
CREATE TABLE IF NOT EXISTS validation_findings (
    id                  INTEGER PRIMARY KEY,
    finding_id          TEXT    NOT NULL UNIQUE,
    state_entry_id      INTEGER REFERENCES state_entries(id) ON DELETE SET NULL,
    session_id          TEXT,
    finding_type        TEXT    NOT NULL CHECK (finding_type IN (
                            'factual_error','citation_error','logic_gap',
                            'consistency_bug','prompt_misalignment',
                            'tool_failure','process_failure','schema_gap','other')),
    severity            TEXT    NOT NULL CHECK (severity IN ('critical','high','medium','low')),
    disposition         TEXT    NOT NULL CHECK (disposition IN (
                            'open','corrected','accepted','deferred','rejected')),
    root_cause_code     TEXT,
    detected_by_agent   TEXT,
    corrected_by_agent  TEXT,
    detected_at         TEXT    NOT NULL DEFAULT (datetime('now')),
    resolved_at         TEXT,
    notes               TEXT
) STRICT;

-- Project file manifest (§3.22) — one row per tracked file
${PROJECT_FILE_MANIFEST_DDL}

-- Project file chunks (§3.22) — section-aware chunks with manifest FK
${PROJECT_FILES_DDL}

-- Schema migrations
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    applied_at TEXT    NOT NULL DEFAULT (datetime('now')),
    checksum   TEXT
) STRICT;

-- Per-vector execution attribution (CP-063 §13.1a (I)) — canonical DDL is
-- VECTOR_ATTRIBUTION_DDL above, shared verbatim with migration 12 so a fresh database and a
-- migrated one cannot diverge. Interpolated, not duplicated, for exactly that reason.
${VECTOR_ATTRIBUTION_DDL}

-- CP-stm-106: same-space, current-input eligibility sidecars (ordinary tables).
${VECTOR_PROVENANCE_DDL}

-- FTS5 virtual tables
CREATE VIRTUAL TABLE IF NOT EXISTS state_entries_fts USING fts5(
    title, content, section, tags, triggers,
    content='state_entries', content_rowid='id',
    tokenize='porter ascii'
);

${PROJECT_FILES_FTS_DDL}

-- FTS5 vocabulary table for TF-IDF tag auto-generation (§4.1 step 5)
CREATE VIRTUAL TABLE IF NOT EXISTS state_entries_fts_vocab USING fts5vocab(state_entries_fts, col);

-- FTS5 sync triggers (state_entries)
CREATE TRIGGER IF NOT EXISTS state_entries_fts_insert AFTER INSERT ON state_entries BEGIN
    INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
    VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
END;

CREATE TRIGGER IF NOT EXISTS state_entries_fts_delete AFTER DELETE ON state_entries BEGIN
    INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
    VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
END;

CREATE TRIGGER IF NOT EXISTS state_entries_fts_update
AFTER UPDATE OF title, content, section, tags, triggers ON state_entries BEGIN
    INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
    VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
    INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
    VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
END;

-- FTS5 sync triggers (project_files — §3.22)
${PROJECT_FILES_FTS_TRIGGERS_DDL}

-- Auto-update modified_at (column-specific — CP-042 Change 5, audit fix)
-- Substantive columns (bump modified_at): content, metadata, lifecycle, classification
-- Scoring-only columns (DO NOT bump): twu, twem, storage_strength, access_count, etc.
CREATE TRIGGER IF NOT EXISTS state_entries_update_modified
AFTER UPDATE OF title, content, section, tags, type, epistemic_status,
  confidence, subject_type, subject_id, triggers, injection_priority,
  foundational, compact_summary,
  metadata, valid_at, invalid_at, expired_at, supersedes_id, supersession_reason
  ON state_entries
FOR EACH ROW
WHEN NEW.modified_at = OLD.modified_at
BEGIN
    UPDATE state_entries SET modified_at = datetime('now') WHERE id = NEW.id;
END;

-- Auto-demote to ARCHIVE on supersession
CREATE TRIGGER IF NOT EXISTS state_entries_archive_on_supersede
AFTER UPDATE OF invalid_at ON state_entries
WHEN NEW.invalid_at IS NOT NULL
BEGIN
    UPDATE state_entries SET injection_priority = 'ARCHIVE'
    WHERE id = NEW.id AND injection_priority != 'ARCHIVE';
END;

-- Indexes
CREATE INDEX IF NOT EXISTS idx_entries_current_type ON state_entries(type, section) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_entries_current_section ON state_entries(section) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_entries_injection_current ON state_entries(injection_priority, type) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_entries_temporal ON state_entries(valid_at, invalid_at);
CREATE INDEX IF NOT EXISTS idx_entries_executor_session ON state_entries(executor_session_id) WHERE executor_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entries_director_session ON state_entries(director_session_id) WHERE director_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entries_actor ON state_entries(actor_type, actor_id);
CREATE INDEX IF NOT EXISTS idx_entries_supersedes ON state_entries(supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entries_modified ON state_entries(modified_at DESC);
CREATE INDEX IF NOT EXISTS idx_entries_accessibility ON state_entries(retrieval_strength DESC, storage_strength DESC) WHERE invalid_at IS NULL AND injection_priority = 'SEARCH_AVAILABLE';
CREATE INDEX IF NOT EXISTS idx_history_entry_seq ON state_history(state_entry_id, sequence_number DESC);
CREATE INDEX IF NOT EXISTS idx_audit_session ON write_audit_log(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_target ON write_audit_log(target_state_entry_id) WHERE target_state_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lineage_synthesized ON state_lineage(synthesized_state_entry_id);
CREATE INDEX IF NOT EXISTS idx_lineage_source ON state_lineage(source_state_entry_id) WHERE source_state_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_injection_session_entry ON injection_log(session_id, state_entry_id);
CREATE INDEX IF NOT EXISTS idx_nodes_type ON state_nodes(node_type);
CREATE INDEX IF NOT EXISTS idx_nodes_entry ON state_nodes(state_entry_id) WHERE state_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_edges_source ON state_edges(source_id, edge_type);
CREATE INDEX IF NOT EXISTS idx_edges_target ON state_edges(target_id, edge_type);
CREATE INDEX IF NOT EXISTS idx_edges_dormant ON state_edges(source_id) WHERE is_dormant = 1;
CREATE INDEX IF NOT EXISTS idx_entries_content_hash ON state_entries(content_hash) WHERE content_hash IS NOT NULL AND invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_coactivation_a ON coactivation_pairs(a_entry_id);
CREATE INDEX IF NOT EXISTS idx_coactivation_b ON coactivation_pairs(b_entry_id);
CREATE INDEX IF NOT EXISTS idx_transitions_from ON transition_counts(from_entry_id);
${PROJECT_FILES_INDEX_DDL}
CREATE INDEX IF NOT EXISTS idx_entries_subject ON state_entries(subject_type, subject_id) WHERE subject_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entries_subject_current ON state_entries(subject_type, subject_id, type) WHERE subject_type IS NOT NULL AND invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_entries_embedding_status ON state_entries(embedding_status)
    WHERE embedding_status IN ('pending', 'in_progress');
${SESSION_AGENTS_INDEX_DDL.join('\n')}
CREATE INDEX IF NOT EXISTS idx_delegation_agent_task_mode ON delegation_events(callee_agent_id, task_type, output_mode, outcome_status);
CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_entry ON retrieval_feedback(state_entry_id);
CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_session ON retrieval_feedback(session_id);
CREATE INDEX IF NOT EXISTS idx_validation_entry ON validation_findings(state_entry_id) WHERE state_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_validation_type ON validation_findings(finding_type, severity);

-- Validation confidence trigger (§7.4.1)
CREATE TRIGGER IF NOT EXISTS trg_validation_confidence_reduce
AFTER INSERT ON validation_findings
WHEN NEW.state_entry_id IS NOT NULL
  AND NEW.severity IN ('critical', 'high')
BEGIN
    UPDATE state_entries
    SET confidence = confidence * 0.5,
        confidence_source = 'bayesian',
        modified_at = datetime('now'),
        version = version + 1
    WHERE id = NEW.state_entry_id
      AND invalid_at IS NULL;
END;

-- Public write views for telemetry (§5.1 sams_sql governed writes)
CREATE VIEW IF NOT EXISTS retrieval_feedback_api AS
SELECT rf.*, se.entry_id
FROM retrieval_feedback rf
LEFT JOIN state_entries se ON rf.state_entry_id = se.id;

CREATE TRIGGER IF NOT EXISTS trg_retrieval_feedback_api_insert
INSTEAD OF INSERT ON retrieval_feedback_api
BEGIN
    INSERT INTO retrieval_feedback (
        state_entry_id, session_id, useful_score, retrieval_mode,
        rank_position, feedback_reason,
        feedback_actor_type, feedback_actor_id,
        created_at
    ) VALUES (
        (SELECT id FROM state_entries WHERE entry_id = NEW.entry_id),
        NEW.session_id, NEW.useful_score, NEW.retrieval_mode,
        NEW.rank_position, NEW.feedback_reason,
        NEW.feedback_actor_type, NEW.feedback_actor_id,
        COALESCE(NEW.created_at, datetime('now'))
    );
END;

CREATE VIEW IF NOT EXISTS validation_findings_api AS
SELECT vf.*, se.entry_id
FROM validation_findings vf
LEFT JOIN state_entries se ON vf.state_entry_id = se.id;

CREATE TRIGGER IF NOT EXISTS trg_validation_findings_api_insert
INSTEAD OF INSERT ON validation_findings_api
BEGIN
    INSERT INTO validation_findings (
        finding_id, state_entry_id, session_id, finding_type, severity,
        disposition, root_cause_code,
        detected_by_agent, corrected_by_agent,
        detected_at, resolved_at, notes
    ) VALUES (
        NEW.finding_id,
        (SELECT id FROM state_entries WHERE entry_id = NEW.entry_id),
        NEW.session_id, NEW.finding_type, NEW.severity,
        NEW.disposition, NEW.root_cause_code,
        NEW.detected_by_agent, NEW.corrected_by_agent,
        COALESCE(NEW.detected_at, datetime('now')),
        NEW.resolved_at, NEW.notes
    );
END;

-- Tool write log for governed SQL audit trail (§5.1 sams_sql)
CREATE TABLE IF NOT EXISTS tool_write_log (
    id              INTEGER PRIMARY KEY,
    tool_name       TEXT NOT NULL DEFAULT 'sams_sql',
    statement_kind  TEXT NOT NULL CHECK (statement_kind IN ('INSERT', 'UPDATE', 'DELETE')),
    target_table    TEXT NOT NULL,
    reason          TEXT,
    actor_type      TEXT NOT NULL CHECK (actor_type IN ('agent', 'user', 'icm', 'system')),
    actor_id        TEXT,
    session_id      TEXT,
    sql_fingerprint TEXT,
    params_json     TEXT,
    rows_affected   INTEGER,
    side_effects    TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tool_write_log_session ON tool_write_log(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tool_write_log_table ON tool_write_log(target_table, created_at DESC);

-- Session message data (for session hybrid search, §3.21)
-- All messages chunked at SESSION_EMBED_CHUNK_SIZE for retrieval optimization; each chunk is a separate row.
-- Serves as the metadata/join table for both vec_session_messages (vec0) and session_content_fts (FTS5).
${SESSION_MESSAGE_EMBEDDINGS_DDL}

-- Session content FTS5 for keyword search (§5.8)
-- ⚠ FTS5 is built into SQLite — does NOT require sqlite-vec extension.
-- ⚠ This MUST be in CORE_DDL (not applyVecSchema) so FTS5-only degradation works.
-- Populated by session indexing pipeline alongside vec_session_messages.
-- session_id, message_id, chunk_index are UNINDEXED (stored for joining, not searchable).
-- Only content is FTS-indexed. Rowids correspond to session_message_embeddings.id.
${SESSION_CONTENT_FTS_DDL}

-- CP-stm-094 E2: admitted-own certificates and producing sources of indexed sessions (unique data).
${SESSION_INDEX_DIRECTORIES_DDL}
`;

/**
 * Apply the core project-level schema (all tables except vec0).
 * This executes the complete DDL from Appendix A.
 */
export function applySchema(db: Database): void {
  db.exec(CORE_DDL);
  // CP-stm-078: the same function migration 13 calls, so fresh and migrated DDL are identical.
  applyInjectionLogCarrierSchema(db);
  // CP-stm-104: the same function migration 17 calls.
  applyHistoryWriteIdSchema(db);
  // CP111: same additive source columns/guards as migration 19; no source reads or model work.
  applyFileLayoutSchema(db);
  applyFileSearchObservationSchema(db);
  // CP-stm-108: the same function migration 21 calls (seeded on the legacy tables, no pin).
  applyVectorSwitchSchema(db);
}

/** CP111: one file-keyword trigger body on fresh, migrated and reconstructed sources. */
export function installFileKeywordTriggers(db: Database): void {
  db.exec(PROJECT_FILES_FTS_TRIGGERS_DDL);
}

/** The session index's vector table (vec0; rowids match `session_message_embeddings.id`). */
const VEC_SESSION_MESSAGES_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS vec_session_messages USING vec0(
          content_embedding float[768]
      );`;
/** The file index's vector table (vec0; rowids match `project_files.id`). */
const VEC_PROJECT_FILES_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS vec_project_files USING vec0(
          chunk_embedding float[768]
      );`;

/** CP-stm-108: re-create one of nomic's legacy vector tables, empty (a nomic target re-made after its purge). Needs
 * sqlite-vec on the connection; the caller owns the transaction. */
export function createLegacyVecTable(db: Database, table: 'vec_state_entries' | 'vec_project_files' | 'vec_session_messages'): void {
  db.exec(table === 'vec_project_files' ? VEC_PROJECT_FILES_DDL : table === 'vec_session_messages' ? VEC_SESSION_MESSAGES_DDL
    : `CREATE VIRTUAL TABLE IF NOT EXISTS vec_state_entries USING vec0(
          content_embedding float[768]
      );`);
}

/**
 * Apply vec0 virtual table DDL — MUST be called only after loadExtensions() succeeds.
 * Wrapped in try/catch per HM-01-003.
 */
export function applyVecSchema(db: Database): void {
  try {
    removeObsoleteSpaceFamilyStatusTriggers(db);
    // CP-stm-108: consumer-aware. Before migration 21 (no vector_consumers) every legacy table is created as before.
    // After it, a legacy table is created only while a consumer names it, so a purged nomic family is not re-created,
    // and a named per-space family missing here is re-created at its own width (empty, with its triggers).
    const named = namedConsumerTables(db);
    const legacy = (table: string) => named === null || named.has(table);
    db.exec(`
      ${legacy('vec_state_entries') ? `CREATE VIRTUAL TABLE IF NOT EXISTS vec_state_entries USING vec0(
          content_embedding float[768]
      );` : ''}

      CREATE VIRTUAL TABLE IF NOT EXISTS vec_state_nodes USING vec0(
          content_embedding float[768]
      );

      ${legacy('vec_project_files') ? VEC_PROJECT_FILES_DDL : ''}

      ${legacy('vec_session_messages') ? VEC_SESSION_MESSAGES_DDL : ''}
    `);
    const missing = [...(named ?? [])].filter(table => !isLegacyConsumerTable(table))
      .map(table => spaceFamilySetForTable(table)).filter(set => set !== null)
      .filter(set => !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(set.lead));
    // An active family re-created empty (a restore) is catching up: searches disclose the refill (§2.5.5).
    if (missing.length) db.transaction(() => {
      for (const set of missing) {
        createSpaceFamilySet(db, set);
        db.query(`UPDATE vector_consumers SET catching_up_since=COALESCE(catching_up_since, datetime('now'))
          WHERE active_table=?`).run(set.lead);
      }
    })();
  } catch (err) {
    samsDebug.warn('schema', 'vec0 DDL failed — vector search unavailable', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// ─── Regenerable index tables after a restore (CP-stm-086 B1) ─────────────

/** The session index: metadata rows and their keyword rows, joined by rowid. */
export const SESSION_INDEX_TABLES = Object.freeze(['session_message_embeddings', 'session_content_fts'] as const);
/** The file index: manifest, chunks and the chunks' external-content keyword table. */
export const FILE_INDEX_TABLES = Object.freeze(['project_file_manifest', 'project_files', 'project_files_fts'] as const);

/**
 * `project_meta` keys that describe the session index's rows: the batch cursor and its tie-break
 * companion, the retired reconciliation cursor, and the background runs' summaries. They are
 * deleted when the session index is re-created, so the batch catch-up starts again from 0.
 * Literal here (core does not import session/); a test pins them to the session modules' keys.
 */
export const SESSION_INDEX_PROGRESS_KEYS = Object.freeze([
  'session_embedding_cursor',
  'session_embedding_cursor_id',
  'session_reconciliation_cursor',
  'session_index_last_run',
  'session_index_last_full_run',
] as const);

/**
 * JSON `{at, created, deferred, dropped, vector_tables_recreated, session_index_reset}` of the last
 * re-creation (or deferral); read by sams_status. An event record, not proof the rebuild finished.
 */
export const INDEX_TABLES_RECREATED_KEY = 'index_tables_recreated';

/**
 * Migration 2's key form, which every live database has (`migrations.ts`): a deleted row's id is
 * never reused. The re-created metadata tables take it rather than CORE_DDL's plain key.
 */
function withAutoincrementKey(ddl: string, table: string): string {
  if (ddl.includes('id              INTEGER PRIMARY KEY AUTOINCREMENT,')) return ddl;
  const plain = 'id              INTEGER PRIMARY KEY,';
  if (!ddl.includes(plain)) throw new Error(`CP-stm-086 B1: the ${table} DDL lost its plain key line`);
  return ddl.replace(plain, 'id              INTEGER PRIMARY KEY AUTOINCREMENT,');
}

interface IndexUnit {
  name: 'session' | 'file';
  tables: readonly string[];
  /** Present members are dropped in this order before the unit is re-created. */
  dropOrder: readonly string[];
  vecTable: string;
  vecDdl: string;
  /** Tables, FTS triggers and indexes, from the same constants CORE_DDL interpolates. */
  ddl: string;
}

const INDEX_UNITS: readonly IndexUnit[] = [
  {
    name: 'session',
    tables: SESSION_INDEX_TABLES,
    dropOrder: ['session_content_fts', 'session_message_embeddings'],
    vecTable: 'vec_session_messages',
    vecDdl: VEC_SESSION_MESSAGES_DDL,
    ddl: [withAutoincrementKey(SESSION_MESSAGE_EMBEDDINGS_DDL, 'session_message_embeddings'), SESSION_CONTENT_FTS_DDL].join('\n'),
  },
  {
    name: 'file',
    tables: FILE_INDEX_TABLES,
    dropOrder: ['project_files_fts', 'project_files', 'project_file_manifest'],
    vecTable: 'vec_project_files',
    vecDdl: VEC_PROJECT_FILES_DDL,
    ddl: [
      PROJECT_FILE_MANIFEST_DDL, withAutoincrementKey(PROJECT_FILES_DDL, 'project_files'), PROJECT_FILES_FTS_DDL,
      PROJECT_FILES_FTS_TRIGGERS_DDL, PROJECT_FILES_INDEX_DDL,
    ].join('\n'),
  },
];

export interface EnsureIndexTablesOptions {
  /** sqlite-vec is loaded on this connection: a retained vector table can be dropped and re-created. */
  vecLoaded?: boolean;
  now?: () => Date;
  /** Test seam: runs after the read-only check found a gap and before the write lock is taken. */
  beforeLock?: () => void;
}

export interface EnsureIndexTablesResult {
  /**
   * `present`: source tables intact; missing query indexes, if any, repaired in place. An already
   * complete schema takes no write. `fresh`: no `schema_migrations` yet; migration 1
   * creates everything. `recreated`: at least one index was rebuilt. `deferred`: an index is
   * missing but its retained vector table needs sqlite-vec, absent here; nothing was created.
   * `raced`: missing at the check, present under the lock (another window rebuilt it).
   * `failed`: the transaction failed (e.g. the write lock stayed busy); nothing changed.
   * `refused`: version 16 is stamped by another migration (CP-stm-094 audit M-E5); nothing was
   * dropped, deleted or reset, and the migration runner refuses the same slot.
   */
  outcome: 'present' | 'fresh' | 'recreated' | 'deferred' | 'raced' | 'failed' | 'refused';
  created: string[];
  /** Tables of an index left uncreated: its vector table exists and sqlite-vec is not loaded. */
  deferred: string[];
  /** Present members of an incomplete index, dropped before it was re-created. */
  dropped: string[];
  /** Retained vector tables dropped and re-created empty with their index. */
  vectorTablesRecreated: string[];
  sessionIndexReset: boolean;
  error?: string;
}

/**
 * Re-create the regenerable index tables a restored database lacks (CP-stm-086 B1).
 *
 * A backup copy drops the session-index and file-index tables (backup.ts), and only migration 1
 * creates them, so a restored database never got them back; an older backup (stamps 1-2) even
 * fails migration 3, which names `project_files`. Startup therefore calls this BEFORE the
 * migrations, on an existing database only (one with `schema_migrations`); every migration
 * tolerates current-shape tables. The common case is one read of `sqlite_master` and no write.
 *
 * Each index is a unit, rebuilt whole: when any of its tables is missing, the ones still present
 * are dropped (their rows are keyed to the missing partner: keyword rows by rowid, chunks by
 * manifest id) and all are created from the constants CORE_DDL interpolates, with migration 2's
 * AUTOINCREMENT key on the two metadata tables. Only these five tables; no other DDL is replayed.
 *
 * Vector ownership: a backup made while sqlite-vec was unavailable keeps the vector tables, and
 * re-created metadata ids would point at the old vectors (the file indexer never clears a vector at
 * a fresh id, and its INSERT OR REPLACE then fails on the collision). Every such vector is an
 * orphan by construction, so when an index is rebuilt and its vector table exists, that table is
 * dropped and re-created empty in the same transaction. Without sqlite-vec on this connection the
 * index is DEFERRED: none of its tables is created, the record says so, and a later window with
 * the extension does the work.
 *
 * When the session index is rebuilt its progress keys go too: the batch cursor is then seeded at 0
 * and the background run re-indexes all history. The file index rescans: its manifest is empty.
 *
 * Concurrency: the check is repeated inside `BEGIN IMMEDIATE`, so of two windows starting together
 * on a restored file one rebuilds and the other changes nothing. A window open before the file was
 * replaced is outside this contract (close every window before a restore). The lock waits up to the
 * connection's busy timeout; this write happens only when schema objects are missing, never on an ordinary
 * start. Never throws: a failure is reported, nothing changes, and the next start tries again.
 * Migration 2 rebuilt project_files without its three query indexes. Repair those in place under
 * the same lock, without resetting sources or publishing a source-table rebuild event.
 */
export function ensureIndexTables(db: Database, options: EnsureIndexTablesOptions = {}): EnsureIndexTablesResult {
  const empty = (): EnsureIndexTablesResult => ({
    outcome: 'present', created: [], deferred: [], dropped: [], vectorTablesRecreated: [], sessionIndexReset: false,
  });
  const result = empty();
  const present = (): Set<string> => new Set(db.query<{ name: string }, []>(
    `SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name IN (
       'schema_migrations', 'vector_attribution', 'session_index_directories',
       'session_message_embeddings', 'session_content_fts', 'project_file_manifest', 'project_files',
       'project_files_fts', 'vec_session_messages', 'vec_project_files',
       'idx_files_file_id', 'idx_files_section', 'idx_files_embedding_status')`,
  ).all().map(row => row.name));
  const incomplete = (names: Set<string>, unit: IndexUnit): boolean => unit.tables.some(table => !names.has(table));
  const fileIndexesMissing = (names: Set<string>): boolean => PROJECT_FILES_INDEX_NAMES.some(name => !names.has(name));
  // CP-stm-094 E3.5: a database stamped with the catalog migration whose catalog table is gone gets
  // an empty one back (its sessions are then reclassified); chunks and vector ownership stay. The
  // stamp counts only under its own NAME: version 16 stamped by another migration is not E's, and
  // the migration runner refuses that slot (sessionScopeMigrationStamp).
  const catalogMissing = (names: Set<string>): boolean => !names.has('session_index_directories')
    && sessionScopeMigrationStamp(db) === 'applied';
  const failed = (err: unknown): EnsureIndexTablesResult =>
    ({ ...empty(), outcome: 'failed', error: err instanceof Error ? err.message : String(err) });
  // CP-stm-094 audit M-E5: this runs BEFORE the migrations, which refuse a foreign stamp at 16.
  // Refuse here first - before any drop, delete or cursor reset - so a database another build
  // migrated is left exactly as it was; the check is repeated under the write lock below.
  // CP-stm-104 Confirmation 6 I1: slot 17 is guarded the same way, so a database another build stamped at 17 keeps
  // its index rows and progress cursor when the migration runner then refuses it.
  const foreignStamp = (): EnsureIndexTablesResult | null => {
    const writeIdStamp = migrationSlotStamp(db, CP104_HISTORY_WRITE_ID_MIGRATION_VERSION);
    if (writeIdStamp && writeIdStamp.name !== CP104_HISTORY_WRITE_ID_MIGRATION_NAME) {
      return { ...empty(), outcome: 'refused', error: migrationSlotConflictMessage(
        CP104_HISTORY_WRITE_ID_MIGRATION_VERSION, CP104_HISTORY_WRITE_ID_MIGRATION_NAME, writeIdStamp) };
    }
    const stamp = sessionScopeSlotStamp(db);
    if (stamp && stamp.name !== SESSION_INDEX_DIRECTORIES_MIGRATION_NAME) {
      return { ...empty(), outcome: 'refused', error: sessionScopeSlotConflictMessage(stamp) };
    }
    const conflict = vectorProvenanceSlotConflict(db);
    if (conflict) return { ...empty(), outcome: 'refused', error: conflict };
    const layoutConflict = fileLayoutSlotConflict(db);
    if (layoutConflict) return { ...empty(), outcome: 'refused', error: layoutConflict };
    const fileObservationConflict = fileObservationSlotConflict(db);
    if (fileObservationConflict) return { ...empty(), outcome: 'refused', error: fileObservationConflict };
    const vectorSwitchConflict = vectorSwitchSlotConflict(db);
    if (vectorSwitchConflict) return { ...empty(), outcome: 'refused', error: vectorSwitchConflict };
    // CP-stm-126: slot 22 likewise (state-model:1460), so a database another build stamped at 22 is left as it was.
    const servedModelConflict = servedModelSlotConflict(db);
    if (servedModelConflict) return { ...empty(), outcome: 'refused', error: servedModelConflict };
    // CP-stm-128: slot 23 likewise, so a database another build stamped at 23 is left as it was.
    const entryLinksConflict = entryLinksSlotConflict(db);
    return entryLinksConflict ? { ...empty(), outcome: 'refused', error: entryLinksConflict } : null;
  };

  const layoutNeedsRepair = (names: Set<string>): boolean => names.has('project_file_manifest') && names.has('project_files')
    && migrationSlotStamp(db, FILE_LAYOUT_MIGRATION_VERSION)?.name === FILE_LAYOUT_MIGRATION_NAME
    && (!fileLayoutColumnsPresent(db) || missingFileLayoutGuards(db).length > 0);

  try {
    const seen = present();
    if (!seen.has('schema_migrations')) return { ...result, outcome: 'fresh' };
    const refused = foreignStamp();
    if (refused) return refused;
    if (!INDEX_UNITS.some(unit => incomplete(seen, unit)) && !catalogMissing(seen) && !layoutNeedsRepair(seen)
      && !fileIndexesMissing(seen)) return result;
    options.beforeLock?.();
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    return failed(err);
  }

  try {
    const refusedUnderLock = foreignStamp();
    if (refusedUnderLock) {
      db.exec('ROLLBACK');
      return refusedUnderLock;
    }
    const names = present();
    const pending = INDEX_UNITS.filter(unit => incomplete(names, unit));
    const restoreCatalog = catalogMissing(names);
    const repairFileLayout = layoutNeedsRepair(names);
    const repairFileIndexes = fileIndexesMissing(names);
    if (pending.length === 0 && !restoreCatalog && !repairFileLayout && !repairFileIndexes) {
      db.exec('ROLLBACK');
      return { ...result, outcome: 'raced' };
    }
    if (restoreCatalog) {
      db.exec(SESSION_INDEX_DIRECTORIES_DDL);
      result.created.push('session_index_directories');
    }
    for (const unit of pending) {
      if (names.has(unit.vecTable) && !options.vecLoaded) {
        result.deferred.push(...unit.tables);
        continue;
      }
      for (const table of unit.dropOrder) {
        if (!names.has(table)) continue;
        db.exec(`DROP TABLE ${table}`);
        result.dropped.push(table);
      }
      if (names.has(unit.vecTable)) {
        db.exec(`DROP TABLE ${unit.vecTable}`);
        db.exec(unit.vecDdl);
        result.vectorTablesRecreated.push(unit.vecTable);
      }
      // Attribution is an ordinary table (migration 12; an older backup may predate it).
      if (names.has('vector_attribution')) {
        db.prepare('DELETE FROM vector_attribution WHERE vec_table = ?').run(unit.vecTable);
      }
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vector_provenance'").get()) {
        db.prepare('DELETE FROM vector_provenance WHERE vec_table = ?').run(unit.vecTable);
      }
      db.exec(unit.ddl);
      if (unit.name === 'file') {
        applyFileLayoutSchema(db);
        resetFileSourceReadiness(db, 'file_index_tables_recreated');
      }
      installProvenanceTriggers(db);
      result.created.push(...unit.tables);
      if (unit.name === 'session') {
        const placeholders = SESSION_INDEX_PROGRESS_KEYS.map(() => '?').join(', ');
        db.prepare(`DELETE FROM project_meta WHERE key IN (${placeholders})`).run(...SESSION_INDEX_PROGRESS_KEYS);
        result.sessionIndexReset = true;
      }
    }
    if (repairFileLayout && !pending.some(unit => unit.name === 'file')) {
      // Old restore/writer left the tables but lost their derived layout contract.
      // Keep source rows physically, withhold certificates until source repair.
      applyFileLayoutSchema(db);
      db.exec('UPDATE project_file_manifest SET layout_version=0 WHERE layout_version<>0');
      installFileKeywordTriggers(db);
      resetFileSourceReadiness(db, 'file_layout_schema_repaired');
    }
    if (repairFileIndexes && !result.deferred.includes('project_files')) db.exec(PROJECT_FILES_INDEX_DDL);
    if (pending.length === 0 && !restoreCatalog && !repairFileLayout) {
      // Only ordinary indexes changed. Keep any earlier, unconsumed source rebuild receipt exact:
      // replacing it (or declaring these source tables rebuilt) would mislead family recovery.
      db.exec('COMMIT');
      return result;
    }
    const event = {
      at: (options.now?.() ?? new Date()).toISOString(),
      created: result.created,
      deferred: result.deferred,
      dropped: result.dropped,
      vector_tables_recreated: result.vectorTablesRecreated,
      session_index_reset: result.sessionIndexReset,
    };
    if (repairFileLayout && pending.length === 0) {
      // A layout-only repair has not rebuilt either source. Do not replace an older build's unseen rebuild signal
      // with its empty table lists or move that rebuild past a later family declaration. A real new source rebuild
      // still writes its own event/time; this merge is only for the later layout/catalog repair.
      const prior = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(INDEX_TABLES_RECREATED_KEY)?.value;
      const seen = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(FAMILY_REBUILD_SEEN_KEY)?.value;
      if (prior && prior !== seen) {
        try {
          const old = JSON.parse(prior);
          if (old && typeof old.at === 'string' && Number.isFinite(Date.parse(old.at))) {
            if (Date.parse(old.at) < Date.parse(event.at)) event.at = old.at;
            for (const key of ['created', 'deferred', 'dropped', 'vector_tables_recreated'] as const) {
              event[key] = [...new Set([...(Array.isArray(old[key]) ? old[key].filter((name: unknown) => typeof name === 'string') : []), ...event[key]])];
            }
            event.session_index_reset ||= old.session_index_reset === true;
          }
        } catch { /* malformed prior records cannot prevent the actual layout repair */ }
      }
    }
    db.prepare(`INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at`).run(
      INDEX_TABLES_RECREATED_KEY,
      JSON.stringify(event),
    );
    db.exec('COMMIT');
    return { ...result, outcome: result.created.length > 0 ? 'recreated' : 'deferred' };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* no transaction left to roll back */ }
    return failed(err);
  }
}

/**
 * Reset all vec0 virtual tables by DROP + recreate.
 *
 * Repair/migration utility: complete vec0 index rebuild via DROP + CREATE.
 *
 * Use cases:
 * - Embedding model change (new model produces different vectors)
 * - Hardware migration (FTS5-only → GPU with vec0 support)
 * - Index corruption recovery
 * - Manual operator-initiated full reindex
 *
 * After calling this, all embedding_status columns are reset to 'pending'
 * so the startup backfill pipeline re-processes everything on next launch.
 *
 * Note: Normal DELETE FROM vec0 tables works correctly since sqlite-vec 0.1.9.
 * This utility is for complete rebuild scenarios, not routine cleanup.
 *
 * Requires sqlite-vec extension loaded on the connection.
 */
export function resetVec0Tables(db: Database): void {
  const vecTables = ['vec_project_files', 'vec_session_messages', 'vec_state_entries', 'vec_state_nodes'];
  const reset = new Set<string>();

  for (const vt of vecTables) {
    try {
      db.exec(`DROP TABLE IF EXISTS "${vt}"`);
      reset.add(vt);
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vector_provenance'").get()) {
        db.prepare('DELETE FROM vector_provenance WHERE vec_table=?').run(vt);
      }
    } catch (err) {
      samsDebug.warn('schema', `Failed to drop ${vt}`, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Recreate with fresh internal state
  applyVecSchema(db);

  // CP-063 §13.1a (I): every vector this utility destroyed is about to be re-embedded, and
  // the binding that produces the replacement is not the binding recorded for the original.
  // Keeping the old rows would turn a full reindex into a corpus of FALSE attributions —
  // strictly worse than the honest `unknown` that row-absence means. Deliberately outside the
  // try/catch below, whose `catch {}` exists for a first-run database where the STATUS tables
  // may not exist yet; a failure to clear attribution must not be swallowed with it.
  try {
    for (const table of reset) db.prepare('DELETE FROM vector_attribution WHERE vec_table=?').run(table);
  } catch (err) {
    samsDebug.warn('schema', 'Failed to clear vector_attribution during vec0 reset', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Reset embedding statuses so backfill re-processes
  try {
    const fileReset = reset.has('vec_project_files')
      ? db.prepare("UPDATE project_files SET embedding_status = 'pending' WHERE embedding_status != 'pending'").run() : { changes: 0 };
    const sessionReset = reset.has('vec_session_messages')
      ? db.prepare("UPDATE session_message_embeddings SET embedding_status = 'pending' WHERE embedding_status != 'pending'").run() : { changes: 0 };
    const stateReset = reset.has('vec_state_entries') ? db.prepare(
      `UPDATE state_entries SET embedding_status = 'pending'
       WHERE embedding_status != 'pending'
         AND invalid_at IS NULL
         AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`
    ).run() : { changes: 0 };
    samsDebug.info('schema', 'Vec0 tables reset', {
      filesReset: fileReset.changes,
      sessionsReset: sessionReset.changes,
      stateEntriesReset: stateReset.changes,
    });
  } catch {
    // Tables may not exist on first run
  }
}

/**
 * Record the binding and path that produced one durable vector (CP-063 §13.1a (I)).
 *
 * Call it in the SAME transaction as the vector insert, with the binding taken from the SAME
 * attributed result as the vector — never from a later `servedBinding()` sample, which can
 * report a binding the broker moved to after the write.
 *
 * ## It never throws, and that is deliberate
 *
 * Every call site sits inside a transaction whose primary product is the vector. An exception
 * here would roll back a perfectly good vector to record a piece of metadata about it —
 * trading the thing for the label. A failed attribution therefore degrades to `unknown`, which
 * is always a truthful reading, and warns.
 *
 * ## `binding === null` writes nothing
 *
 * The caller passes null when the provider did not report a binding, reported one outside
 * {@link EXECUTION_BINDINGS}, or produced no vector. Absence is the only honest record of an
 * unknown binding; a placeholder would be a claim.
 *
 * **Limitation, stated because the database cannot express it:** a row absent because the
 * provider could not report, and a row absent because a vector predates CP-063, read
 * identically. The field test distinguishes them from the outside — §7.2c observable 1
 * requires every NEWLY written vector to carry valid attribution, so a silent skip shows up
 * there rather than in the schema.
 */
export function recordVectorAttribution(
  db: Database,
  table: AttributableVecTable,
  rowid: number,
  binding: ExecutionBinding | null,
  path: EmbeddingPath,
): void {
  if (binding === null) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO vector_attribution (vec_table, vec_rowid, execution_binding, embedding_path)
       VALUES (?, ?, ?, ?)`,
    ).run(table, rowid, binding, path);
  } catch (err) {
    samsDebug.warn('schema', 'vector attribution write failed — vector remains unattributed', {
      table,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Drop the attribution for a vector that is being deleted (CP-063 §13.1a (I)).
 *
 * The sidecar's one structural weakness is that a row can outlive its vector. A rowid that is
 * later re-used by a different vector would then inherit an attribution it never earned — a
 * false claim, which is worse than the `unknown` that absence means. Every site that deletes
 * from a vec0 table calls this; `INSERT OR REPLACE` covers the delete-then-reinsert sites, and
 * this covers the ones that delete and stop.
 *
 * Non-throwing for the same reason as {@link recordVectorAttribution}: the deletion of the
 * vector is the operation that matters.
 */
export function deleteVectorAttribution(
  db: Database,
  table: AttributableVecTable,
  rowid: number,
): void {
  try {
    db.prepare('DELETE FROM vector_attribution WHERE vec_table = ? AND vec_rowid = ?').run(table, rowid);
  } catch (err) {
    samsDebug.warn('schema', 'vector attribution delete failed — a stale row may survive its vector', {
      table,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Expected tables in a complete schema */
const EXPECTED_TABLES = [
  'project_meta', 'effective_config_snapshot', 'state_entries', 'state_history', 'write_audit_log',
  'state_lineage', 'sessions', 'injection_log', 'state_nodes', 'state_edges',
  'coactivation_pairs', 'transition_counts', 'session_agents', 'delegation_events',
  'retrieval_feedback', 'validation_findings', 'project_file_manifest', 'project_files',
  'schema_migrations', 'tool_write_log', 'session_message_embeddings',
  'vector_attribution', 'session_index_directories',
  'vector_spaces', 'vector_table_spaces', 'vector_legacy_provisional', 'vector_legacy_verdicts', 'vector_provenance',
  'vector_consumers', 'vector_family_work',
];

const EXPECTED_FTS_TABLES = [
  'state_entries_fts', 'project_files_fts', 'state_entries_fts_vocab',
  'session_content_fts',
];

const EXPECTED_VEC_TABLES = [
  'vec_state_entries', 'vec_state_nodes', 'vec_project_files',
  'vec_session_messages',
];

const EXPECTED_VIEWS = [
  'agent_task_affinity', 'retrieval_feedback_api', 'validation_findings_api',
];

const EXPECTED_TRIGGERS = [
  'state_entries_fts_insert', 'state_entries_fts_delete', 'state_entries_fts_update',
  'project_files_fts_insert', 'project_files_fts_delete', 'project_files_fts_update',
  'state_entries_update_modified', 'state_entries_archive_on_supersede',
  'trg_validation_confidence_reduce',
  'trg_retrieval_feedback_api_insert', 'trg_validation_findings_api_insert',
];

/**
 * Verify schema completeness — check all expected tables, FTS, vec0, triggers, views.
 */
export function verifySchema(db: Database): SchemaStatus {
  // Get all table names
  const tableRows = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).all();
  const tableNames = new Set(tableRows.map(r => r.name));

  // Get all virtual table names
  const vtableRows = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%VIRTUAL%'"
  ).all();
  // FTS5 and vec0 tables might not show sql LIKE VIRTUAL; check differently
  const allTableLike = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table'"
  ).all();
  const allNames = new Set(allTableLike.map(r => r.name));

  // Get triggers
  const triggerRows = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='trigger'"
  ).all();
  const triggerNames = new Set(triggerRows.map(r => r.name));

  // Get views
  const viewRows = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='view'"
  ).all();
  const viewNames = new Set(viewRows.map(r => r.name));

  // Get indexes
  const indexRows = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"
  ).all();
  const indexNames = indexRows.map(r => r.name);

  const tables_present = EXPECTED_TABLES.filter(t => allNames.has(t));
  const tables_missing = EXPECTED_TABLES.filter(t => !allNames.has(t));
  const fts_tables_present = EXPECTED_FTS_TABLES.filter(t => allNames.has(t));
  // CP-stm-108: consumer-aware. After migration 21 the expected vector tables are vec_state_nodes plus every family a
  // consumer names (a purged legacy table is not expected); the per-space families are listed with their pieces table.
  const named = namedConsumerTables(db);
  const expectedVec = named === null ? EXPECTED_VEC_TABLES : ['vec_state_nodes', ...[...named].flatMap(table => {
    const set = spaceFamilySetForTable(table);
    return set ? [set.lead, ...(set.pieces ? [set.pieces] : [])] : [table];
  })];
  const vec_tables_present = expectedVec.filter(t => allNames.has(t));
  const triggers_present = EXPECTED_TRIGGERS.filter(t => triggerNames.has(t));
  const views_present = EXPECTED_VIEWS.filter(t => viewNames.has(t));

  return {
    tables_present,
    tables_missing,
    fts_tables_present,
    vec_tables_present,
    triggers_present,
    views_present,
    indexes_present: indexNames,
    is_complete: tables_missing.length === 0 &&
      fts_tables_present.length === EXPECTED_FTS_TABLES.length &&
      triggers_present.length >= EXPECTED_TRIGGERS.length && // all triggers are core (non-vec)
      views_present.length === EXPECTED_VIEWS.length,
  };
}
