/**
 * SAMS Schema Versioning and Migrations (§3.15)
 * 
 * Migrations are embedded in application code and applied sequentially.
 * Version 1 = initial schema from Appendix A.
 */

import { Database } from 'bun:sqlite';
import type { MigrationResult } from '../types.js';
import {
  applySchema,
  applyVecSchema,
  SESSION_AGENTS_TABLE_DDL,
  SESSION_AGENTS_VIEW_DDL,
  SESSION_AGENTS_INDEX_DDL,
  SESSION_AGENTS_ROLE_CONSTRAINT_NAME,
  VECTOR_ATTRIBUTION_DDL,
  SESSION_INDEX_DIRECTORIES_DDL,
  SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION,
  SESSION_INDEX_DIRECTORIES_MIGRATION_NAME,
  SESSION_INDEX_PROGRESS_KEYS,
  applyInjectionLogCarrierSchema,
  applyHistoryWriteIdSchema,
  CP104_HISTORY_WRITE_ID_MIGRATION_VERSION,
  CP104_HISTORY_WRITE_ID_MIGRATION_NAME,
  migrationSlotStamp,
  migrationSlotConflictMessage,
  sessionScopeSlotConflictMessage,
  sessionScopeSlotStamp,
  toStoredDdl,
  VECTOR_PROVENANCE_DDL,
  VECTOR_PROVENANCE_MIGRATION_VERSION,
  VECTOR_PROVENANCE_MIGRATION_NAME,
  UNKNOWN_LEGACY_SPACE_ID,
  VECTOR_SOURCES,
  ATTRIBUTABLE_VEC_TABLES,
  installProvenanceTriggers,
  assertProvenanceTriggers,
  vectorProvenanceSlotConflict,
  vectorProvenancePredecessorConflict,
  installFileKeywordTriggers,
  ensureProjectFileIndexes,
} from './schema.js';
import {
  FILE_LAYOUT_MIGRATION_VERSION, FILE_LAYOUT_MIGRATION_NAME,
  applyFileLayoutSchema, fileLayoutSlotConflict, fileLayoutPredecessorConflict,
} from './file-layout-schema.js';
import { setPageSize, loadExtensions } from './database.js';
import { samsDebug } from './debug.js';
import { SEARCH_RANKING_FAMILY } from '../constants.js';
import { applySearchObservationSchema } from './search-observation-schema.js';
import { installSearchCoverage } from './search-coverage-schema.js';
import { referenceTableDefinition, storedTableDefinition } from './table-definition.js';
import { legacySpaceForBinding, registerVectorSpace } from '../embedding/vector-space.js';
import { forgetJournalImageForm, forgetWriteIdColumn } from '../write/history.js';
import { initialiseFileSourceReadiness } from '../files/source-state.js';
import { applyFileSearchObservationSchema, fileObservationSlotConflict, fileObservationPredecessorConflict,
  FILE_SEARCH_OBSERVATION_MIGRATION_VERSION, FILE_SEARCH_OBSERVATION_MIGRATION_NAME } from './file-search-observation-schema.js';
import { applyVectorSwitchSchema, vectorSwitchPredecessorConflict, vectorSwitchSlotConflict,
  VECTOR_SWITCH_MIGRATION_NAME, VECTOR_SWITCH_MIGRATION_VERSION } from './vector-switch-schema.js';
import { SERVED_MODEL_MIGRATION_VERSION, SERVED_MODEL_MIGRATION_NAME, applyServedModelSchema,
  servedModelPredecessorConflict, servedModelSlotConflict } from './served-model-schema.js';
import { ENTRY_LINKS_MIGRATION_VERSION, ENTRY_LINKS_MIGRATION_NAME, applyEntryLinksSchema,
  entryLinksPredecessorConflict, entryLinksSlotConflict } from './entry-links-schema.js';

export { FILE_LAYOUT_MIGRATION_VERSION, FILE_LAYOUT_MIGRATION_NAME };

interface Migration {
  version: number;
  name: string;
  apply: (db: Database) => void;
}

// ─── CP-068 constants ─────────────────────────────────────────────────────────

/**
 * Version of the CP-068 `session_agents` role migration.
 *
 * ALLOCATED FROM THE MANIFEST at implementation time (§6.8 / DD-13 — "do not hard-code
 * a version" means the CP fixes none; the implementer takes the next free slot). The
 * shipped `MIGRATIONS` array ended at v10, so the next free version is 11. CP-062 Rev15
 * *claims* v11 but is unapproved and unimplemented, so it holds no authoritative slot;
 * whichever lands first takes it and the other is renumbered per §6.8's re-audit
 * checklist.
 *
 * Deliberately a LITERAL, never a value computed from array position: once stamped in
 * any database the version is immutable, and a derived value would silently shift if a
 * migration were later inserted ahead of this one, diverging already-stamped databases.
 * The allocation is enforced instead of computed — T-10 asserts this value is exactly
 * one past the last preceding migration and that no other migration claims the slot, so
 * a collision is caught before merge rather than in production.
 */
export const CP068_MIGRATION_VERSION = 11;

/** Name stamped in `schema_migrations` for the CP-068 migration. */
export const CP068_MIGRATION_NAME = 'cp068_session_agents_partner_role';

// ─── CP-063 constants ─────────────────────────────────────────────────────────

/**
 * Version of the CP-063 per-vector attribution migration (§7.2c pass 3).
 *
 * ALLOCATED FROM THE MANIFEST at implementation time, on the same rule CP-068 established
 * above: the CP fixes no version, the implementer takes the next free slot. The shipped array
 * ended at v11 (`cp068_session_agents_partner_role`), and the live production database
 * confirms stamps 1..11 contiguous with no gap and nothing at 12 (pass-3 read-only preflight,
 * 2026-09-05). CP-062 Rev15 *claims* v11 but is unapproved and unimplemented, so it holds no
 * authoritative slot; whichever lands first takes it and the other is renumbered.
 *
 * A LITERAL, never computed from array position — once stamped in any database the version is
 * immutable, and a derived value would silently shift if a migration were later inserted
 * ahead of this one, diverging already-stamped databases. The manifest test asserts this value
 * is exactly one past the last preceding migration and that no other migration claims it.
 */
export const CP063_MIGRATION_VERSION = 12;

/** Name stamped in `schema_migrations` for the CP-063 attribution migration. */
export const CP063_MIGRATION_NAME = 'cp063_vector_attribution';

// ─── CP-stm-078 constants ─────────────────────────────────────────────────────

/**
 * Version of the CP-stm-078 `injection_log` carrier-columns migration (§4.3).
 *
 * Allocated from the manifest on the CP-068/CP-063 rule: the CP fixes no version, the
 * implementer takes the next free slot. The shipped array ends at v12
 * (`cp063_vector_attribution`), so this is 13. A LITERAL, never computed from array position:
 * once stamped the version is immutable. The manifest test asserts it is exactly one past the
 * previous migration and claimed once.
 */
export const CP087_OBSERVATION_MIGRATION_VERSION = 14;
export const CP087_OBSERVATION_MIGRATION_NAME = 'cp087_search_observations';
export const CP087_COVERAGE_MIGRATION_VERSION = 15;
export const CP087_COVERAGE_MIGRATION_NAME = 'cp087_search_coverage';

export const CP078_MIGRATION_VERSION = 13;

// CP-stm-104 migration 17: its number and name live in schema.ts beside slot 16's (one home; ensureIndexTables
// refuses a foreign stamp in either slot before rebuilding anything). Re-exported here for existing importers.
export { CP104_HISTORY_WRITE_ID_MIGRATION_VERSION, CP104_HISTORY_WRITE_ID_MIGRATION_NAME };

/** Name stamped in `schema_migrations` for the CP-stm-078 migration. */
export const CP078_MIGRATION_NAME = 'cp078_injection_log_carriers';

/** The role value CP-068 retires. */
const CP068_LEGACY_ROLE = 'principal-partner';

/** The role value it maps to. */
const CP068_TARGET_ROLE = 'partner';

/** Role vocabulary admitted by the pre-CP-068 CHECK. */
const CP068_OLD_ROLE_VALUES: readonly string[] = [
  'principal', 'principal-partner', 'associate', 'assistant', 'state-manager', 'acf-explorer',
];

/**
 * Exact pre-CP-068 `session_agents` definition, in the form SQLite persists in
 * `sqlite_master.sql` (no `IF NOT EXISTS`, no trailing `;`).
 *
 * Byte-stable since the initial commit `8144bce` — verified with `git log -L` over the
 * DDL block — so every database created by any shipped SAMS revision carries exactly
 * this text. The one-time classifier (C-03) matches against it, and the DD-12
 * historical-DDL test fixture helper reproduces it.
 */
export const CP068_OLD_SESSION_AGENTS_DDL = `CREATE TABLE session_agents (
    id              INTEGER PRIMARY KEY,
    session_id      TEXT    NOT NULL REFERENCES sessions(id),
    agent_id        TEXT    NOT NULL,
    agent_role      TEXT    CHECK (agent_role IN (
                        'principal','principal-partner','associate',
                        'assistant','state-manager','acf-explorer')),
    task_type       TEXT,
    task_description TEXT,
    quality_rating  TEXT    CHECK (quality_rating IN (
                        'exceptional','excellent','high','good-high',
                        'good','medium-high','medium','low',NULL)),
    notes           TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT`;

/** Guarded temporary name for the old table during the rebuild (§6.2). */
const CP068_TEMP_TABLE = 'session_agents_cp068_old';

/** The sole dependent view. */
const SESSION_AGENTS_VIEW_NAME = 'agent_task_affinity';

/** The three canonical index names, in creation order (parallel to SESSION_AGENTS_INDEX_DDL). */
const SESSION_AGENTS_INDEX_NAMES: readonly string[] = [
  'idx_session_agents_session', 'idx_session_agents_agent', 'idx_session_agents_task',
];

/**
 * A migration slot is already stamped under a different name (C-05 rule 4).
 *
 * Defined here rather than in `errors.ts` on purpose: `src/index.ts` re-exports
 * `core/migrations.js` by NAME but re-exports `errors.js` with `export *`, so putting it
 * there would enlarge the package's public surface, which CP-068 excludes.
 */
export class MigrationSlotConflictError extends Error {
  readonly version: number;
  readonly expected_name: string;
  readonly stamped_name: string;

  constructor(version: number, expectedName: string, stampedName: string) {
    super(
      `MIGRATION_SLOT_CONFLICT: schema version ${version} is already stamped as ` +
      `'${stampedName}', but this build defines that version as '${expectedName}'. ` +
      `Refusing to apply — resolve the version collision (§6.8) before migrating.`
    );
    this.name = 'MigrationSlotConflictError';
    this.version = version;
    this.expected_name = expectedName;
    this.stamped_name = stampedName;
  }
}

/**
 * A CP-068 contract or guard failure. Always thrown BEFORE `COMMIT`, so the runner
 * rolls the migration's transaction back leaving no logical change and no stamp (§6.6).
 */
export class Cp068ContractError extends Error {
  constructor(message: string) {
    super(`CP-068 CONFLICT: ${message}`);
    this.name = 'Cp068ContractError';
  }
}

/** All registered migrations */
const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    apply: (db: Database) => {
      applySchema(db);
    },
  },
  {
    version: 2,
    name: 'cp025_embedding_in_progress_status',
    apply: (db: Database) => {
      // CP-025: Add 'in_progress' to embedding_status CHECK constraints.
      // SQLite doesn't support ALTER CHECK — must rebuild affected tables.
      // Tables: project_files, session_message_embeddings

      // 1. project_files — rebuild with updated CHECK
      const hasProjectFiles = db.query<{ cnt: number }, []>(
        "SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='table' AND name='project_files'"
      ).get();
      if (hasProjectFiles && hasProjectFiles.cnt > 0) {
        db.exec(`
          CREATE TABLE project_files_new (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            file_id         INTEGER NOT NULL REFERENCES project_file_manifest(id) ON DELETE CASCADE,
            section_key     TEXT    NOT NULL,
            section_hash    TEXT    NOT NULL,
            chunk_index     INTEGER NOT NULL DEFAULT 0,
            chunk_content   TEXT    NOT NULL,
            line_start      INTEGER,
            line_end        INTEGER,
            section_heading TEXT,
            embedding_status TEXT   NOT NULL DEFAULT 'pending'
                            CHECK(embedding_status IN ('pending', 'in_progress', 'complete', 'failed')),
            last_indexed_at TEXT    NOT NULL DEFAULT (datetime('now')),
            UNIQUE(file_id, section_key, chunk_index)
          ) STRICT;
          -- Fresh/current restore DDL can already have later additive file columns.
          -- Migration2 owns these historical columns only; 19 reinstalls its source contract.
          INSERT INTO project_files_new(id,file_id,section_key,section_hash,chunk_index,chunk_content,
            line_start,line_end,section_heading,embedding_status,last_indexed_at)
          SELECT id,file_id,section_key,section_hash,chunk_index,chunk_content,
            line_start,line_end,section_heading,embedding_status,last_indexed_at FROM project_files;
          DROP TABLE project_files;
          ALTER TABLE project_files_new RENAME TO project_files;
        `);
        // Re-create FTS5 triggers (dropped with old table)
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS project_files_fts_insert AFTER INSERT ON project_files BEGIN
              INSERT INTO project_files_fts(rowid, chunk_content, section_heading)
              VALUES (new.id, new.chunk_content, COALESCE(new.section_heading, ''));
          END;
          CREATE TRIGGER IF NOT EXISTS project_files_fts_delete AFTER DELETE ON project_files BEGIN
              INSERT INTO project_files_fts(project_files_fts, rowid, chunk_content, section_heading)
              VALUES ('delete', old.id, old.chunk_content, COALESCE(old.section_heading, ''));
          END;
          DROP TRIGGER IF EXISTS project_files_fts_update;
          CREATE TRIGGER project_files_fts_update AFTER UPDATE OF chunk_content, section_heading ON project_files BEGIN
              INSERT INTO project_files_fts(project_files_fts, rowid, chunk_content, section_heading)
              VALUES ('delete', old.id, old.chunk_content, COALESCE(old.section_heading, ''));
              INSERT INTO project_files_fts(rowid, chunk_content, section_heading)
              VALUES (new.id, new.chunk_content, COALESCE(new.section_heading, ''));
          END;
        `);
      }

      // 2. session_message_embeddings — rebuild with updated CHECK
      const hasSME = db.query<{ cnt: number }, []>(
        "SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='table' AND name='session_message_embeddings'"
      ).get();
      if (hasSME && hasSME.cnt > 0) {
        db.exec(`
          CREATE TABLE session_message_embeddings_new (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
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
          INSERT INTO session_message_embeddings_new SELECT * FROM session_message_embeddings;
          DROP TABLE session_message_embeddings;
          ALTER TABLE session_message_embeddings_new RENAME TO session_message_embeddings;
          CREATE INDEX IF NOT EXISTS idx_session_msg_embed_status ON session_message_embeddings(embedding_status);
          CREATE INDEX IF NOT EXISTS idx_session_msg_embed_session ON session_message_embeddings(session_id);
        `);
      }
      installProvenanceTriggers(db);
    },
  },
  {
    version: 3,
    name: 'project_files_fts_update_content_only',
    apply: (db: Database) => {
      db.exec(`
        DROP TRIGGER IF EXISTS project_files_fts_update;
        CREATE TRIGGER project_files_fts_update AFTER UPDATE OF chunk_content, section_heading ON project_files BEGIN
            INSERT INTO project_files_fts(project_files_fts, rowid, chunk_content, section_heading)
            VALUES ('delete', old.id, old.chunk_content, COALESCE(old.section_heading, ''));
            INSERT INTO project_files_fts(rowid, chunk_content, section_heading)
            VALUES (new.id, new.chunk_content, COALESCE(new.section_heading, ''));
        END;
      `);
    },
  },
  {
    version: 4,
    name: 'state_entries_embedding_status',
    apply: (db: Database) => {
      // Add embedding_status column to state_entries for first-class embedding queue state.
      // Default 'complete' because existing entries with vec0 rows are already embedded.
      // SQLite ALTER TABLE ADD COLUMN does NOT support inline CHECK constraints.
      // Enforce valid values at application level only.
      //
      // On fresh databases, CORE_DDL already includes this column (default 'pending').
      // The migration default is 'complete' because existing entries are assumed embedded.
      // Wrap in try/catch to handle "duplicate column name" on fresh DBs.
      try {
        db.exec(`ALTER TABLE state_entries ADD COLUMN embedding_status TEXT DEFAULT 'complete'`);
      } catch (err) {
        // Column already exists (fresh DB with updated CORE_DDL) — this is expected
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('duplicate column')) {
          throw err; // Re-throw unexpected errors
        }
      }

      // Mark entries WITHOUT vec0 rows as 'pending' so backfill picks them up.
      // Wrapped in try/catch because vec_state_entries may not exist if sqlite-vec is unavailable.
      try {
        db.exec(`
          UPDATE state_entries SET embedding_status = 'pending'
          WHERE invalid_at IS NULL
            AND id NOT IN (SELECT rowid FROM vec_state_entries)
        `);
      } catch {
        // vec_state_entries doesn't exist — all entries are effectively pending
        // but without vec0 there's nothing to backfill into, so leave as 'complete'
      }

      // Partial index for efficient backfill queries
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_entries_embedding_status
        ON state_entries(embedding_status)
        WHERE embedding_status IN ('pending', 'in_progress')
      `);
    },
  },
  {
    version: 5,
    name: 'state_entries_embedding_status_check',
    apply: (db: Database) => {
      // CP-031.04: Add CHECK constraint to state_entries.embedding_status.
      // SQLite ALTER TABLE cannot add CHECK constraints — requires table rebuild.

      // Step 0: Clean up orphaned temp table from any prior failed attempt.
      // If a previous run partially executed (DDL auto-commit on older SQLite),
      // state_entries_new may exist and block CREATE TABLE below.
      db.exec('DROP TABLE IF EXISTS state_entries_new');

      // Step 1: Pre-validate — check for invalid values
      const invalidRows = db.query<{ cnt: number }, []>(
        `SELECT COUNT(*) AS cnt FROM state_entries
         WHERE embedding_status NOT IN ('pending', 'in_progress', 'complete', 'failed')`
      ).get();

      if (invalidRows && invalidRows.cnt > 0) {
        // Fix invalid values before rebuild — default to 'pending'
        db.run(
          `UPDATE state_entries SET embedding_status = 'pending'
           WHERE embedding_status NOT IN ('pending', 'in_progress', 'complete', 'failed')`
        );
      }

      // Step 2: Get pre-migration row count for verification
      const preCount = db.query<{ cnt: number }, []>(
        'SELECT COUNT(*) AS cnt FROM state_entries'
      ).get()?.cnt ?? 0;

      // Step 3: Check if CHECK constraint already exists (fresh DB from updated CORE_DDL)
      const tableInfo = db.query<{ sql: string }, [string]>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
      ).get('state_entries');

      if (tableInfo?.sql?.includes("CHECK(embedding_status IN")) {
        // Already has the CHECK constraint — skip rebuild
        return;
      }

      // Step 4: Rebuild table with CHECK constraint.
      // Get column list from pragma for safe rebuild
      const columns = db.query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('state_entries')"
      ).all().map(r => r.name);

      const columnList = columns.join(', ');

      // Create new table with CHECK constraint
      // We need the full DDL — extract from CORE_DDL pattern
      // Physical compatibility note (CP-070): this migration SQL intentionally retains the
      // retired `context_consolidated` CHECK value. Active semantic interfaces do not support
      // it; the byte-exact body remains only to avoid migration divergence and may change only
      // during an independently required and authorized table rebuild.
      db.exec(`
        CREATE TABLE state_entries_new (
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
          source_session_id       TEXT,
          authoring_session_id    TEXT,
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
        ) STRICT
      `);

      // Step 5: Copy data
      db.exec(`INSERT INTO state_entries_new (${columnList}) SELECT ${columnList} FROM state_entries`);

      // Step 5b: Save and drop external objects that reference state_entries.
      // SQLite 3.25+ validates ALL triggers AND views during ALTER TABLE RENAME.
      // Objects on other tables/views that reference state_entries in their body
      // cause "no such table: main.state_entries" errors if not temporarily removed.
      // Drop order: triggers first (may be on views), then views.
      const externalTriggers = db.query<{ name: string; sql: string }, []>(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'trigger'
           AND tbl_name != 'state_entries'
           AND sql LIKE '%state_entries%'`
      ).all();

      const externalViews = db.query<{ name: string; sql: string }, []>(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'view'
           AND sql LIKE '%state_entries%'`
      ).all();

      // Drop triggers on views first, then views
      for (const trigger of externalTriggers) {
        db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
      }
      for (const view of externalViews) {
        db.exec(`DROP VIEW IF EXISTS ${view.name}`);
      }

      // Step 6: Drop old, rename new
      db.exec('DROP TABLE state_entries');
      db.exec('ALTER TABLE state_entries_new RENAME TO state_entries');
      installProvenanceTriggers(db);

      // Step 6b: Restore external views and triggers (views first — triggers may be on views)
      for (const view of externalViews) {
        db.exec(view.sql);
      }
      for (const trigger of externalTriggers) {
        db.exec(trigger.sql);
      }

      // Step 7: Re-create triggers (dropped with old table)
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS state_entries_fts_insert AFTER INSERT ON state_entries BEGIN
            INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
            VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
        END;
        CREATE TRIGGER IF NOT EXISTS state_entries_fts_delete AFTER DELETE ON state_entries BEGIN
            INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
            VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
        END;
        CREATE TRIGGER IF NOT EXISTS state_entries_fts_update AFTER UPDATE ON state_entries BEGIN
            INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
            VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
            INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
            VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
        END;
        CREATE TRIGGER IF NOT EXISTS state_entries_update_modified
        AFTER UPDATE ON state_entries
        FOR EACH ROW
        WHEN NEW.modified_at = OLD.modified_at
        BEGIN
            UPDATE state_entries SET modified_at = datetime('now') WHERE id = NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS state_entries_archive_on_supersede
        AFTER UPDATE OF invalid_at ON state_entries
        WHEN NEW.invalid_at IS NOT NULL
        BEGIN
            UPDATE state_entries SET injection_priority = 'ARCHIVE'
            WHERE id = NEW.id AND injection_priority != 'ARCHIVE';
        END;
      `);

      // Step 8: Re-create indexes
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_entries_current_type ON state_entries(type, section) WHERE invalid_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_current_section ON state_entries(section) WHERE invalid_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_injection_current ON state_entries(injection_priority, type) WHERE invalid_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_temporal ON state_entries(valid_at, invalid_at);
        CREATE INDEX IF NOT EXISTS idx_entries_source_session ON state_entries(source_session_id) WHERE source_session_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_authoring_session ON state_entries(authoring_session_id) WHERE authoring_session_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_actor ON state_entries(actor_type, actor_id);
        CREATE INDEX IF NOT EXISTS idx_entries_supersedes ON state_entries(supersedes_id) WHERE supersedes_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_modified ON state_entries(modified_at DESC);
        CREATE INDEX IF NOT EXISTS idx_entries_accessibility ON state_entries(retrieval_strength DESC, storage_strength DESC) WHERE invalid_at IS NULL AND injection_priority = 'SEARCH_AVAILABLE';
        CREATE INDEX IF NOT EXISTS idx_entries_content_hash ON state_entries(content_hash) WHERE content_hash IS NOT NULL AND invalid_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_subject ON state_entries(subject_type, subject_id) WHERE subject_type IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_subject_current ON state_entries(subject_type, subject_id, type) WHERE subject_type IS NOT NULL AND invalid_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_entries_embedding_status ON state_entries(embedding_status) WHERE embedding_status IN ('pending', 'in_progress');
      `);

      // Step 9: Post-migration verification
      const postCount = db.query<{ cnt: number }, []>(
        'SELECT COUNT(*) AS cnt FROM state_entries'
      ).get()?.cnt ?? 0;

      if (postCount !== preCount) {
        throw new Error(
          `Migration 5 row count mismatch: pre=${preCount}, post=${postCount}. ` +
          `Table rebuild may have lost data.`
        );
      }
    },
  },
  {
    version: 6,
    name: 'cp042_utility_decay_twu_twem',
    apply: (db: Database) => {
      // CP-042: Add TWU/TWEM columns for time-weighted utility decay.
      // Order matters:
      // 1. Add columns
      // 2. Scope the modified_at trigger (BEFORE backfill — old trigger would corrupt modified_at)
      // 3. Compute max session index
      // 4. Backfill TWU/TWEM from retrieval_feedback

      // Step 1: Add columns (wrap in try/catch for fresh DBs that already have them)
      for (const stmt of [
        `ALTER TABLE state_entries ADD COLUMN twu REAL NOT NULL DEFAULT 0.0`,
        `ALTER TABLE state_entries ADD COLUMN twem REAL NOT NULL DEFAULT 0.0`,
        `ALTER TABLE state_entries ADD COLUMN last_twu_session_index INTEGER`,
      ]) {
        try {
          db.exec(stmt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('duplicate column')) throw err;
        }
      }

      // Step 2: Scope the modified_at trigger BEFORE backfill (Change 5)
      // Must happen first — otherwise the old unscoped trigger fires on the
      // backfill UPDATE, overwriting modified_at on every valid entry.
      // Substantive columns (bump modified_at): content, metadata, lifecycle, classification
      // Scoring-only columns (DO NOT bump): twu, twem, storage_strength, access_count, etc.
      db.exec(`DROP TRIGGER IF EXISTS state_entries_update_modified`);
      db.exec(`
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
        END
      `);

      // Step 3: Compute max session index for decay calculation (no session during startup)
      const maxRow = db.query<{ max_idx: number | null }, []>(
        `SELECT MAX(session_index) AS max_idx FROM sessions`
      ).get();
      const currentSession = maxRow?.max_idx ?? 1;

      // Step 4: Backfill from retrieval_feedback using joined CTE (avoids correlated subquery)
      db.query(`
        WITH rating_ages AS (
          SELECT rf.state_entry_id, rf.useful_score,
            CASE
              WHEN s.session_index IS NOT NULL THEN MAX(0, ?1 - s.session_index)
              ELSE MAX(0, CAST((julianday('now') - julianday(rf.created_at)) AS INTEGER) + 1)
            END AS age
          FROM retrieval_feedback rf
          LEFT JOIN sessions s ON s.id = rf.session_id
          WHERE rf.useful_score >= 0.1
        )
        UPDATE state_entries SET
          twu = COALESCE((SELECT SUM(ra.useful_score * EXP(-0.04 * ra.age)) FROM rating_ages ra WHERE ra.state_entry_id = state_entries.id), 0.0),
          twem = COALESCE((SELECT SUM(EXP(-0.02 * ra.age)) FROM rating_ages ra WHERE ra.state_entry_id = state_entries.id), 0.0),
          last_twu_session_index = ?1
        WHERE invalid_at IS NULL
      `).run(currentSession);
    },
  },
  {
    version: 7,
    name: 'cp042_audit_modified_at_trigger_columns',
    apply: (db: Database) => {
      // CP-042 audit fix: Expand modified_at trigger to include all substantive
      // lifecycle columns (metadata, valid_at, invalid_at, expired_at,
      // supersedes_id, supersession_reason) that were missed in migration 6.
      // Substantive columns (bump modified_at): content, metadata, lifecycle, classification
      // Scoring-only columns (DO NOT bump): twu, twem, storage_strength, access_count, etc.
      db.exec(`DROP TRIGGER IF EXISTS state_entries_update_modified`);
      db.exec(`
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
        END
      `);
    },
  },
  {
    version: 8,
    name: 'cp050_effective_config_snapshot',
    apply: (db: Database) => {
      // CP-050 Change 2: Create the effective_config_snapshot table for existing DBs.
      // ADDITIVE / CREATE-only — safe to run ahead of the rest of CP-050.
      //
      // The cleanup-DELETE of dead CONFIG rows from project_meta is NOT here. It is a
      // step in initializePlugin that runs AFTER writeEffectiveConfigSnapshot (so the
      // snapshot exists before legacy rows are removed) and AFTER the seed-strip (so the
      // deleted rows are not re-seeded the same startup) — DD-N4 sequencing. Putting the
      // DELETE here would run it at migration time (before the snapshot write and the
      // seed-strip), reopening the crash window and the same-startup re-seed.
      //
      // On fresh DBs CORE_DDL already includes this table; IF NOT EXISTS is idempotent.
      db.exec(`
        CREATE TABLE IF NOT EXISTS effective_config_snapshot (
            key            TEXT PRIMARY KEY,
            value          TEXT NOT NULL,
            regenerated_at TEXT NOT NULL DEFAULT (datetime('now'))
        ) STRICT;
      `);
    },
  },
  {
    version: 9,
    name: 'cp052_fts_update_trigger_column_scope',
    apply: (db: Database) => {
      // CP-052 C-04: column-scope state_entries_fts_update so it fires ONLY on the
      // FTS-indexed columns. The unqualified `AFTER UPDATE ON state_entries` trigger
      // fires on every column change (incl. provenance/scoring), and bun:sqlite throws
      // SQLITE_CORRUPT_VTAB when an FTS content-sync trigger fires on UPDATE. Mirrors
      // the already-column-scoped project_files_fts_update and the migration-7 pattern.
      db.exec(`DROP TRIGGER IF EXISTS state_entries_fts_update`);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS state_entries_fts_update
        AFTER UPDATE OF title, content, section, tags, triggers ON state_entries BEGIN
            INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
            VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
            INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
            VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
        END
      `);
    },
  },
  {
    version: 10,
    name: 'cp053_rename_executor_director_session',
    apply: (db: Database) => {
      // CP-053 C-02: rename state_entries provenance columns to self-documenting names —
      //   source_session_id    -> executor_session_id  (session that RAN the write)
      //   authoring_session_id -> director_session_id  (session ON WHOSE BEHALF authored)
      // Guarded via PRAGMA table_info so it is safe on BOTH fresh DBs (CORE_DDL already has
      // the new names) and existing DBs (old names present). Data-preserving.
      // state_lineage.source_session_id is deliberately LEFT untouched (CP-053 DD-9).
      const cols = new Set(
        db.query<{ name: string }, []>(`PRAGMA table_info(state_entries)`).all().map(c => c.name)
      );
      // Drop the old partial indexes first to avoid any RENAME-COLUMN interaction.
      db.exec(`DROP INDEX IF EXISTS idx_entries_source_session`);
      db.exec(`DROP INDEX IF EXISTS idx_entries_authoring_session`);
      if (cols.has('source_session_id')) {
        db.exec(`ALTER TABLE state_entries RENAME COLUMN source_session_id TO executor_session_id`);
      }
      if (cols.has('authoring_session_id')) {
        db.exec(`ALTER TABLE state_entries RENAME COLUMN authoring_session_id TO director_session_id`);
      }
      // Recreate the partial indexes under the new names/columns.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_entries_executor_session ON state_entries(executor_session_id) WHERE executor_session_id IS NOT NULL`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_entries_director_session ON state_entries(director_session_id) WHERE director_session_id IS NOT NULL`);
    },
  },
  {
    version: CP068_MIGRATION_VERSION,
    name: CP068_MIGRATION_NAME,
    apply: (db: Database) => {
      // CP-068 C-02: normalize session_agents.agent_role — replace the role CHECK with
      // the named canonical constraint and map every stored 'principal-partner' cell to
      // 'partner', atomically (§1.3: SQLite cannot alter a CHECK in place, so removing
      // the value and mapping the data are ONE operation).
      applyCp068PartnerRoleMigration(db);
    },
  },
  {
    version: CP063_MIGRATION_VERSION,
    name: CP063_MIGRATION_NAME,
    apply: (db: Database) => {
      // CP-063 §7.2c pass 3 / §13.1a (I): create the per-vector attribution sidecar.
      //
      // CREATE-ONLY, and that is the whole design. This statement names no vec0 table, no
      // existing table, no index and no trigger, so the 75,687 production vectors are outside
      // its blast radius by construction rather than by care. It writes no attribution row:
      // every historical vector stays `unknown` through row-absence, which is the maximum
      // truthful attribution available (§13.1a (I) — "a migration cannot invent missing
      // provenance"). There is deliberately no backfill and no re-embed.
      //
      // The three alternatives were measured, not assumed, on pinned sqlite-vec v0.1.9 —
      // see VECTOR_ATTRIBUTION_DDL's note in core/schema.ts and the design record at
      // Artifacts_Agents/evidence/cp063/phase-d/migration/.
      //
      // On fresh databases CORE_DDL already contains this table (migration 1); IF NOT EXISTS
      // makes this a no-op there, exactly as migration 8 does for effective_config_snapshot.
      // Both paths consume the SAME constant, so fresh and migrated cannot diverge.
      db.exec(VECTOR_ATTRIBUTION_DDL);
    },
  },
  {
    version: CP078_MIGRATION_VERSION,
    name: CP078_MIGRATION_NAME,
    apply: (db: Database) => {
      // CP-stm-078 §4.3: four nullable injection_log columns and two partial indexes.
      //
      // ADDITIVE ONLY. `ALTER TABLE … ADD COLUMN` with no default writes no row and rewrites
      // no row; every existing delivery keeps NULL in all four, which is exactly "a row written
      // before this change — keeps today's meaning". No backfill: a migration cannot know what
      // carried an earlier delivery.
      //
      // Fresh databases get the same columns from applySchema, which calls this same function
      // after CORE_DDL, so this is a no-op there and fresh and migrated stored DDL are identical
      // (SQLite appends added columns to the stored CREATE text; writing them into CORE_DDL's
      // CREATE would have made the two differ).
      applyInjectionLogCarrierSchema(db);
    },
  },
  {
    version: CP087_OBSERVATION_MIGRATION_VERSION,
    name: CP087_OBSERVATION_MIGRATION_NAME,
    apply: (db: Database) => {
      // CP-stm-087 A2: search/fetch observation table, its O(1) counters and the derived route view.
      // CREATE-ONLY: names no existing table, writes no source row. Ships with every ranking family.
      applySearchObservationSchema(db);
    },
  },
  // CP-stm-087 BD2: the word-coverage store exists only in a release whose compiled family is B2c. Installation
  // is schema + marker hooks + integer seeding (every row pending); token postings are built by the explicit
  // external CLI, never here. A database stamped 15 is newer than an L1/R0 variant's manifest (BD8).
  ...(SEARCH_RANKING_FAMILY === 'b2c' ? [{
    version: CP087_COVERAGE_MIGRATION_VERSION,
    name: CP087_COVERAGE_MIGRATION_NAME,
    apply: (db: Database) => { installSearchCoverage(db); },
  }] : []),
  {
    version: SESSION_INDEX_DIRECTORIES_MIGRATION_VERSION,
    name: SESSION_INDEX_DIRECTORIES_MIGRATION_NAME,
    apply: (db: Database) => {
      // CP-stm-094 E2/E3.5: the admitted-own/source catalog, then ONE reset of the session batch
      // cursor (and its tie companion) and the run/full-run summaries for the changed domain.
      // CREATE-ONLY for the table: no existing row is rewritten, no chunk/FTS/vector row is touched.
      // The background run then classifies the indexed sessions and replays history through the
      // already-indexed skip path (no re-embedding). On a fresh database CORE_DDL already holds
      // the table and there is no cursor yet: a no-op.
      db.exec(SESSION_INDEX_DIRECTORIES_DDL);
      // Audit S-E1: CREATE IF NOT EXISTS keeps whatever table is already there. An existing table
      // with another definition (not STRICT, no CHECK, other columns) refuses the migration -
      // before the reset, so neither the stamp nor the cursor reset happens - rather than be used.
      if (storedTableDefinition(db, 'session_index_directories')
        !== referenceTableDefinition(SESSION_INDEX_DIRECTORIES_DDL, 'session_index_directories')) {
        throw new Error('session_index_directories exists with an incompatible definition; migration 16 refused (no cursor reset, not stamped)');
      }
      const placeholders = SESSION_INDEX_PROGRESS_KEYS.map(() => '?').join(', ');
      db.prepare(`DELETE FROM project_meta WHERE key IN (${placeholders})`).run(...SESSION_INDEX_PROGRESS_KEYS);
    },
  },
  {
    version: CP104_HISTORY_WRITE_ID_MIGRATION_VERSION,
    name: CP104_HISTORY_WRITE_ID_MIGRATION_NAME,
    apply: (db: Database) => {
      // CP-104 owns slot 17. The nullable column is additive; historical rows keep NULL.
      applyHistoryWriteIdSchema(db);
      forgetWriteIdColumn(db);
    },
  },
  {
    version: VECTOR_PROVENANCE_MIGRATION_VERSION,
    name: VECTOR_PROVENANCE_MIGRATION_NAME,
    apply: applyVectorProvenanceMigration,
  },
  {
    version: FILE_LAYOUT_MIGRATION_VERSION,
    name: FILE_LAYOUT_MIGRATION_NAME,
    apply: (db: Database) => {
      const predecessor = fileLayoutPredecessorConflict(db);
      if (predecessor) throw new Error(predecessor);
      applyFileLayoutSchema(db);
      installFileKeywordTriggers(db);
      initialiseFileSourceReadiness(db);
    },
  },
  {
    version: FILE_SEARCH_OBSERVATION_MIGRATION_VERSION,
    name: FILE_SEARCH_OBSERVATION_MIGRATION_NAME,
    apply: (db: Database) => {
      const conflict = fileObservationPredecessorConflict(db);
      if (conflict) throw new Error(conflict);
      applyFileSearchObservationSchema(db);
    },
  },
  {
    // CP-stm-108: schema and seed only. No inference, model files or sqlite-vec; every legacy space identity unchanged.
    version: VECTOR_SWITCH_MIGRATION_VERSION,
    name: VECTOR_SWITCH_MIGRATION_NAME,
    apply: (db: Database) => {
      const conflict = vectorSwitchPredecessorConflict(db);
      if (conflict) throw new Error(conflict);
      applyVectorSwitchSchema(db);
    },
  },
  {
    // CP-stm-126 C1: four nullable session_agents columns and a partial index; no existing value changes. Slot 22,
    // registered by number and name (ISC 16470; state-model:1460), carried only on the v2 line.
    version: SERVED_MODEL_MIGRATION_VERSION,
    name: SERVED_MODEL_MIGRATION_NAME,
    apply: (db: Database) => {
      const conflict = servedModelPredecessorConflict(db);
      if (conflict) throw new Error(conflict);
      applyServedModelSchema(db);
    },
  },
  {
    // CP-stm-128 C1: the `links` column of state_entries (NULL on every existing row) and a partial index on the
    // current entries that hold links. Slot 23, assigned by the sams-3.x custodian (ISC 18352), bound by number and name.
    version: ENTRY_LINKS_MIGRATION_VERSION,
    name: ENTRY_LINKS_MIGRATION_NAME,
    apply: (db: Database) => {
      const conflict = entryLinksPredecessorConflict(db);
      if (conflict) throw new Error(conflict);
      applyEntryLinksSchema(db);
      forgetJournalImageForm(db);
    },
  },
];

/**
 * CP-stm-106: set-based legacy classification. Needs neither mode, model files nor sqlite-vec.
 * Every check is inside the runner's transaction; no source text or vector is rewritten.
 */
export function applyVectorProvenanceMigration(db: Database): void {
  const predecessorConflict = vectorProvenancePredecessorConflict(db);
  if (predecessorConflict) throw new Error(predecessorConflict);
  const tables = new Set(db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table'",
  ).all().map(row => row.name));
  if (Object.values(VECTOR_SOURCES).some(source => !tables.has(source.table))
    || !tables.has('session_content_fts') || !tables.has('project_file_manifest')) {
    throw new Error('CP106_INDEX_TABLES_MISSING: index_tables_missing; open in its own project to rebuild derived units before a routed write');
  }
  if (!tables.has('vector_attribution')) throw new Error('CP106_ATTRIBUTION_TABLE_MISSING: migration 12 schema is required');
  db.exec(VECTOR_PROVENANCE_DDL);
  for (const table of ['vector_spaces', 'vector_table_spaces', 'vector_legacy_provisional', 'vector_legacy_verdicts', 'vector_provenance']) {
    if (storedTableDefinition(db, table) !== referenceTableDefinition(VECTOR_PROVENANCE_DDL, table)) {
      throw new Error(`CP106_PROVENANCE_SCHEMA_CONFLICT: ${table}`);
    }
  }
  db.query(`INSERT OR IGNORE INTO vector_spaces
    (space_id,kind,label,model_id,weights_file,model_manifest,tokenizer_manifest,dimensions,text_preparation,recorded_at)
    VALUES (?,'legacy-unknown',NULL,NULL,NULL,NULL,NULL,NULL,NULL,datetime('now'))`).run(UNKNOWN_LEGACY_SPACE_ID);
  const known = ['webgpu/fp16', 'cpu/q8'].map(binding => ({ binding, space: legacySpaceForBinding(binding)! }));
  // The fp16 identity also exists for an entirely unattributed database, but receives no permission.
  for (const { space } of known) registerVectorSpace(db, space);
  for (const table of ATTRIBUTABLE_VEC_TABLES) {
    const source = VECTOR_SOURCES[table];
    db.query('INSERT OR IGNORE INTO vector_table_spaces(vec_table,space_id) VALUES (?,NULL)').run(table);
    const counts = db.query<{ execution_binding: string; count: number }, [string]>(`
      SELECT a.execution_binding,count(*) AS count FROM vector_attribution a
      JOIN ${source.table} s ON s.id=a.vec_rowid AND s.embedding_status='complete'
      WHERE a.vec_table=? GROUP BY a.execution_binding`).all(table);
    const homogeneous = counts.length === 1 && counts[0].count > 0
      ? known.find(item => item.binding === counts[0].execution_binding) : undefined;
    const fallback = homogeneous?.space.spaceId ?? UNKNOWN_LEGACY_SPACE_ID;
    const unattributed = db.query<{ count: number }, [string]>(`
      SELECT count(*) AS count FROM ${source.table} s LEFT JOIN vector_attribution a
      ON a.vec_table=? AND a.vec_rowid=s.id WHERE s.embedding_status='complete' AND a.vec_rowid IS NULL`).get(table)?.count ?? 0;
    const classification = `CASE a.execution_binding WHEN 'webgpu/fp16' THEN '${known[0].space.spaceId}'
      WHEN 'cpu/q8' THEN '${known[1].space.spaceId}' ELSE '${fallback}' END`;
    db.query(`INSERT INTO vector_provenance
      (vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      SELECT ?,s.id,${classification},a.execution_binding,a.embedding_path,NULL,'legacy'
      FROM ${source.table} s LEFT JOIN vector_attribution a ON a.vec_table=? AND a.vec_rowid=s.id
      WHERE s.embedding_status='complete'`).run(table, table);
    db.query('UPDATE vector_table_spaces SET legacy_label=? WHERE vec_table=? AND space_id IS NULL')
      .run(homogeneous?.space.label ?? null, table);
    if (homogeneous) db.query(`INSERT INTO vector_legacy_provisional
      (vec_table,legacy_space_id,label,basis,decided_at) VALUES (?,?,?,?,datetime('now'))`).run(
      table, homogeneous.space.spaceId, homogeneous.space.label,
      JSON.stringify({ attributed: counts, unattributed, inference: 'this database has one attributed binding',
        census: 'report80; seven frozen projects 2026-10-23; sampled cohort, not every row' }),
    );
    const expected = db.query<{ count: number }, []>(
      `SELECT count(*) AS count FROM ${source.table} WHERE embedding_status='complete'`,
    ).get()?.count ?? 0;
    const actual = db.query<{ count: number }, [string]>(
      'SELECT count(*) AS count FROM vector_provenance WHERE vec_table=?',
    ).get(table)?.count ?? 0;
    const wrong = db.query<{ count: number }, [string, string]>(`
      SELECT count(*) AS count FROM vector_provenance p JOIN ${source.table} s ON s.id=p.vec_rowid
      LEFT JOIN vector_attribution a ON a.vec_table=? AND a.vec_rowid=s.id
      WHERE p.vec_table=? AND (p.space_id IS NOT (${classification}) OR p.basis!='legacy'
        OR p.execution_binding IS NOT a.execution_binding OR p.embedding_path IS NOT a.embedding_path
        OR p.input_sha256 IS NOT NULL OR s.embedding_status!='complete')`).get(table, table)?.count ?? 0;
    if (expected !== actual || wrong) throw new Error(`CP106_PROVENANCE_MAPPING: ${table}; migration rolled back`);
  }
  if (db.query(`SELECT 1 FROM vector_provenance p LEFT JOIN vector_spaces s ON s.space_id=p.space_id
    WHERE p.space_id IS NULL OR s.space_id IS NULL LIMIT 1`).get()
    || db.query(`SELECT 1 FROM vector_legacy_verdicts v LEFT JOIN vector_spaces s ON s.space_id=v.legacy_space_id
      LEFT JOIN vector_spaces q ON q.space_id=v.space_id WHERE s.space_id IS NULL OR q.space_id IS NULL LIMIT 1`).get()
    || db.query<{ count: number }, []>("SELECT count(*) AS count FROM vector_spaces WHERE kind='legacy-unknown'").get()?.count !== 1
    || db.query('SELECT 1 FROM vector_legacy_provisional WHERE legacy_space_id=?').get(UNKNOWN_LEGACY_SPACE_ID)) {
    throw new Error('CP106_PROVENANCE_REFERENCES: unresolved or provisionally admitted unknown space');
  }
  installProvenanceTriggers(db);
  assertProvenanceTriggers(db);
}

/**
 * Detached, immutable, ordered read-only view of the migration manifest.
 *
 * `MIGRATIONS` is a private `const` and stays private and unmutated; this is the
 * supported in-package accessor (C-23, T-10). Not root-exported — `src/index.ts`
 * re-exports this module by name, so the package's public surface is unchanged.
 */
export function getMigrationManifest(): readonly Readonly<{ version: number; name: string }>[] {
  return Object.freeze(
    MIGRATIONS.map(m => Object.freeze({ version: m.version, name: m.name })),
  );
}

/**
 * The step `runMigrations` would take on this connection: from MAX(version) to this build's last migration (it
 * applies every manifest migration above MAX), or null when the database is already at the last migration.
 *
 * A database without stamps: by default null, as for a new database. With `unstamped: 'step'` (the operator CLI),
 * one that has tables is a step from 0 (release item D, review D-01). The cross-project write path keeps the
 * default: every database SAMS has opened is stamped, so an unstamped target is not one SAMS made (residual noted
 * in the item D report). Read-only; finalizes its statements, so it is safe on a short-lived connection.
 */
export function pendingMigrationStep(db: Database, options: { unstamped?: 'skip' | 'step' } = {}):
  { fromVersion: number; toVersion: number } | null {
  const read = <T>(sql: string): T | null => {
    const statement = db.prepare(sql);
    try { return statement.get() as T | null; } finally { statement.finalize(); }
  };
  const stamped = !!read("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  const from = stamped ? read<{ version: number | null }>('SELECT MAX(version) AS version FROM schema_migrations')?.version ?? 0 : 0;
  const to = MIGRATIONS.at(-1)!.version;
  if (from >= to) return null;
  if (from === 0 && (options.unstamped !== 'step'
    || !read("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' LIMIT 1"))) {
    return null;
  }
  return { fromVersion: from, toVersion: to };
}

/**
 * Ensure the schema_migrations table exists.
 */
function ensureMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        applied_at TEXT    NOT NULL DEFAULT (datetime('now')),
        checksum   TEXT
    ) STRICT;
  `);
}

/**
 * Get the current schema version from the migrations table.
 */
function getCurrentVersion(db: Database): number {
  const row = db.query<{ version: number }, []>(
    'SELECT MAX(version) as version FROM schema_migrations'
  ).get();
  return row?.version ?? 0;
}

/**
 * Verify schema invariants that application code relies on after migration v10.
 * This catches stamped or mixed schemas where schema_migrations says v10+ but
 * state_entries still has the pre-CP-053 attribution columns.
 */
export function assertPostV10SchemaInvariants(db: Database, version: number): void {
  if (version < 10) return;

  const hasStateEntries = db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name='state_entries'"
  ).get()?.cnt ?? 0;
  if (hasStateEntries === 0) return;

  const cols = new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(state_entries)`).all().map(c => c.name)
  );
  const missing = ['executor_session_id', 'director_session_id'].filter(col => !cols.has(col));
  const forbidden = ['source_session_id', 'authoring_session_id'].filter(col => cols.has(col));
  if (missing.length > 0 || forbidden.length > 0) {
    throw new Error(
      `Post-v10 state_entries schema invariant failed: missing [${missing.join(', ') || 'none'}], forbidden present [${forbidden.join(', ') || 'none'}]`
    );
  }
}

/**
 * CP-068 C-04 — minimal FORWARD-TOLERANT post-version invariant for `session_agents`.
 *
 * Split deliberately from the one-time exact classifier (C-03 / DD-10). This detector is
 * persistent: it runs after every migration run, for the rest of the schema's life. It
 * therefore checks ONLY the enduring role invariant —
 *
 *   - the named role constraint is present as designed,
 *   - `partner` is admitted,
 *   - `principal-partner` is rejected,
 *
 * and pins neither the exact column set, nor the indexes, nor the topology. A permanent
 * exact-structure assertion here would break every later legitimate schema change.
 *
 * ⚠ A FUTURE CP THAT ALTERS THE ROLE INVARIANT MUST UPDATE OR SUPERSEDE THIS DETECTOR.
 *
 * This is DETECTION, NOT ROLLBACK (§6.7): it runs after the loop, by which point the
 * migration has committed, so it can report a stamped-but-wrong schema but cannot undo
 * one. Enforcement is the in-transaction guards G1–G9, all of which throw before COMMIT.
 */
export function assertPostCp068RoleInvariant(db: Database, version: number): void {
  if (version < CP068_MIGRATION_VERSION) return;

  const row = db.query<{ sql: string | null }, []>(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
  ).get();
  // An absent table is left to schema verification (EXPECTED_TABLES), mirroring
  // assertPostV10SchemaInvariants' tolerance above. The migration's own step-0 guard
  // (DD-08) fails closed on absence before anything can be stamped.
  if (!row?.sql) return;

  const check = new RegExp(
    `CONSTRAINT\\s+${SESSION_AGENTS_ROLE_CONSTRAINT_NAME}\\s+CHECK\\s*\\(\\s*agent_role\\s+IN\\s*\\(([^)]*)\\)`,
    'i',
  ).exec(row.sql);

  if (!check) {
    throw new Error(
      `Post-CP-068 session_agents role invariant failed: the named role constraint ` +
      `${SESSION_AGENTS_ROLE_CONSTRAINT_NAME} is absent from the stored definition.`
    );
  }

  const admitted = [...check[1]!.matchAll(/'([^']*)'/g)].map(m => m[1]!);
  const targetMissing = !admitted.includes(CP068_TARGET_ROLE);
  const legacyRetained = admitted.includes(CP068_LEGACY_ROLE);

  if (targetMissing || legacyRetained) {
    throw new Error(
      `Post-CP-068 session_agents role invariant failed: ` +
      `'${CP068_TARGET_ROLE}' is ${targetMissing ? 'NOT admitted' : 'admitted'} and ` +
      `'${CP068_LEGACY_ROLE}' is ${legacyRetained ? 'STILL admitted' : 'rejected'}. ` +
      `Admitted vocabulary: [${admitted.join(', ')}].`
    );
  }
}

/**
 * Run all pending migrations (§3.15).
 * 
 * Application logic:
 * 1. Open database, set PRAGMAs (already done by caller)
 * 2. CREATE TABLE IF NOT EXISTS schema_migrations
 * 3. SELECT MAX(version) → current_version
 * 4. For each migration where version > current_version:
 *    BEGIN → execute SQL → INSERT INTO schema_migrations → COMMIT
 * 5. On failure: ROLLBACK, report error, halt
 */
function restoreForeignKeys(db: Database): string | null {
  try {
    db.exec('PRAGMA foreign_keys = ON');
    const row = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get();
    if (!row || row.foreign_keys !== 1) {
      return `PRAGMA foreign_keys read back as ${row ? row.foreign_keys : 'no row'} after restoration`;
    }
    return null;
  } catch (err) {
    return `PRAGMA foreign_keys restoration failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export function runMigrations(db: Database): MigrationResult {
  ensureMigrationsTable(db);
  const applied: number[] = [];

  // The pending list is still computed before any lock. What CP-068 C-05 changes is that
  // the list is no longer AUTHORITATIVE: each migration re-reads its own stamp row under
  // the write lock below, so two concurrent starts can no longer both select the same
  // migration and have the second re-apply it and then fail the primary-key insert (F-11).
  const startVersion = getCurrentVersion(db);
  const pendingMigrations = MIGRATIONS.filter(m => m.version > startVersion);

  // CP-stm-094 E (2026-10-21, after the CP-093 C1 slot-16 collision): the pending list is chosen
  // by version only, so a database stamped 16 by another migration - and therefore past it - would
  // never reach rule 4 below and would pass as having run E's catalog migration. That slot is
  // bound to its name here, whatever the max version: a foreign stamp refuses the run (typed, no
  // application), exactly as rule 4 does for a pending slot.
  // The message names the owner and the safe recovery (audit S-E3), shared with B1's refusal.
  const sessionScopeSlot = sessionScopeSlotStamp(db);
  if (sessionScopeSlot && sessionScopeSlot.name !== SESSION_INDEX_DIRECTORIES_MIGRATION_NAME) {
    return { applied, current_version: startVersion, success: false, error: sessionScopeSlotConflictMessage(sessionScopeSlot) };
  }
  // CP-stm-104: slot 17 is bound to its name the same way (a test or scratch database stamped 17 by an earlier C1 build
  // must not pass as having the write_id column).
  const writeIdSlot = migrationSlotStamp(db, CP104_HISTORY_WRITE_ID_MIGRATION_VERSION);
  if (writeIdSlot && writeIdSlot.name !== CP104_HISTORY_WRITE_ID_MIGRATION_NAME) {
    return { applied, current_version: startVersion, success: false,
      error: migrationSlotConflictMessage(CP104_HISTORY_WRITE_ID_MIGRATION_VERSION, CP104_HISTORY_WRITE_ID_MIGRATION_NAME, writeIdSlot) };
  }
  // Keep each earlier slot's specific owner/refusal message, then enforce CP-106's
  // own identity and all required predecessors before the first migration transaction.
  const provenanceConflict = vectorProvenanceSlotConflict(db);
  if (provenanceConflict) return { applied, current_version: startVersion, success: false, error: provenanceConflict };
  const fileLayoutConflict = fileLayoutSlotConflict(db);
  if (fileLayoutConflict) return { applied, current_version: startVersion, success: false, error: fileLayoutConflict };
  const fileObservationConflict = fileObservationSlotConflict(db);
  if (fileObservationConflict) return { applied, current_version: startVersion, success: false, error: fileObservationConflict };
  const vectorSwitchConflict = vectorSwitchSlotConflict(db);
  if (vectorSwitchConflict) return { applied, current_version: startVersion, success: false, error: vectorSwitchConflict };
  const servedModelConflict = servedModelSlotConflict(db);
  if (servedModelConflict) return { applied, current_version: startVersion, success: false, error: servedModelConflict };
  const entryLinksConflict = entryLinksSlotConflict(db);
  if (entryLinksConflict) return { applied, current_version: startVersion, success: false, error: entryLinksConflict };


  for (const migration of pendingMigrations) {
    let inTransaction = false;
    let failure: string | null = null;

    try {
      // CP-046: FK constraints must be OFF before transaction for table-rebuild
      // migrations. SQLite silently ignores PRAGMA foreign_keys changes inside
      // transactions — the pragma must be set before BEGIN.
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;

      // C-05 rules 1–4: re-read the FULL stamp row (version AND name) under the write lock.
      const fileConflict = fileObservationSlotConflict(db);
      if (fileConflict) throw new Error(fileConflict);
      const switchConflict = vectorSwitchSlotConflict(db);
      if (switchConflict) throw new Error(switchConflict);
      const servedConflict = servedModelSlotConflict(db);
      if (servedConflict) throw new Error(servedConflict);
      const linksConflict = entryLinksSlotConflict(db);
      if (linksConflict) throw new Error(linksConflict);
      const stamp = db.query<{ version: number; name: string }, [number]>(
        'SELECT version, name FROM schema_migrations WHERE version = ?'
      ).get(migration.version);

      if (stamp && stamp.name !== migration.name) {
        // Rule 4 — a stamp under another name is NOT this migration. Typed, no application.
        throw new MigrationSlotConflictError(migration.version, migration.name, stamp.name);
      }

      if (stamp) {
        // Rule 3 — exact skip. End the read-only transaction; FK restoration and its
        // read-back happen in the finally-equivalent path below, which covers this path.
        db.exec('ROLLBACK');
        inTransaction = false;
      } else {
        // Rule 2 — absent: apply and stamp, atomically.
        migration.apply(db);

        db.query(
          'INSERT INTO schema_migrations (version, name) VALUES (?, ?)'
        ).run(migration.version, migration.name);
        db.exec('COMMIT');
        inTransaction = false;
        applied.push(migration.version);

        // Diagnostic only — PRAGMA foreign_key_check runs regardless of the enforcement
        // setting, so it is valid here even before FK enforcement is restored below.
        const fkViolations = db.query<
          { table: string; rowid: number; parent: string; fkid: number },
          []
        >('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          samsDebug.warn('migrations', `FK violations detected after migration ${migration.version}`, {
            count: fkViolations.length,
            tables: Array.from(new Set(fkViolations.map(v => v.table))),
          });
        }
      }
    } catch (err) {
      if (inTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* secondary rollback failure — connection state is indeterminate */ }
        inTransaction = false;
      }
      failure = `Migration ${migration.version} (${migration.name}) failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
    } finally {
      // C-05 rule 5 — ONE restoration path covering successful apply, exact skip,
      // SQLITE_BUSY, and apply failure. A restoration problem is surfaced only when it is
      // not masking an earlier, more informative error.
      const restoreError = restoreForeignKeys(db);
      if (restoreError !== null && failure === null) failure = restoreError;
    }

    if (failure !== null) {
      // C-05 rule 6 — version derived from the database, never `currentVersion + applied.length`.
      return { applied, current_version: getCurrentVersion(db), success: false, error: failure };
    }
  }

  // §6.7 — the post-version invariants DETECT a stamped-but-wrong schema; by this point
  // everything has committed, so they cannot undo one. Enforcement is the in-transaction
  // guards, which all throw before COMMIT.
  const finalVersion = getCurrentVersion(db);
  let detectorError: string | null = null;
  try {
    assertPostV10SchemaInvariants(db, finalVersion);
    assertPostCp068RoleInvariant(db, finalVersion);
  } catch (err) {
    detectorError = err instanceof Error ? err.message : String(err);
  } finally {
    // C-05 rule 5 — restoration also covers detector failure.
    const restoreError = restoreForeignKeys(db);
    if (restoreError !== null && detectorError === null) detectorError = restoreError;
  }

  if (detectorError !== null) {
    return { applied, current_version: finalVersion, success: false, error: detectorError };
  }

  return {
    applied,
    current_version: finalVersion,
    success: true,
  };
}

/**
 * Initialize a fresh project database.
 * Sets page_size (before any tables), runs migrations, optionally loads vec0.
 * 
 * @param dbPath Path to the .state/sams.db file
 * @returns Object with the database and vec availability status
 */
export function initializeProjectDatabase(db: Database): {
  migrationResult: MigrationResult;
} {
  // page_size must be set before first schema creation
  const hasTablesRow = db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='table' AND name != 'sqlite_sequence'"
  ).get();
  const hasTables = (hasTablesRow?.cnt ?? 0) > 0;

  if (!hasTables) {
    setPageSize(db);
  }

  const migrationResult = runMigrations(db);
  // A run that applied migration 2 (every fresh database does) leaves project_files without its query indexes.
  if (migrationResult.success && migrationResult.applied.includes(2)) ensureProjectFileIndexes(db);

  return { migrationResult };
}

// ─── CP-068 C-03/C-02: session_agents contract classifier and role migration ──

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden: number;
}

interface TableListRow {
  schema: string;
  name: string;
  type: string;
  ncol: number;
  wr: number;
  strict: number;
}

interface ForeignKeyRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
  on_update: string;
  on_delete: string;
  match: string;
}

/**
 * Expected `PRAGMA table_xinfo(session_agents)`, in full — including `cid` and `hidden`
 * (§6.3). Identical for the OLD and NEW contracts: CP-068 changes only a CHECK, and a
 * CHECK is invisible to `table_xinfo`, so this is the shared structural half of both.
 */
const CP068_EXPECTED_COLUMNS: readonly ColumnInfo[] = [
  { cid: 0, name: 'id',               type: 'INTEGER', notnull: 0, dflt_value: null,               pk: 1, hidden: 0 },
  { cid: 1, name: 'session_id',       type: 'TEXT',    notnull: 1, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 2, name: 'agent_id',         type: 'TEXT',    notnull: 1, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 3, name: 'agent_role',       type: 'TEXT',    notnull: 0, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 4, name: 'task_type',        type: 'TEXT',    notnull: 0, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 5, name: 'task_description', type: 'TEXT',    notnull: 0, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 6, name: 'quality_rating',   type: 'TEXT',    notnull: 0, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 7, name: 'notes',            type: 'TEXT',    notnull: 0, dflt_value: null,               pk: 0, hidden: 0 },
  { cid: 8, name: 'created_at',       type: 'TEXT',    notnull: 1, dflt_value: "datetime('now')",  pk: 0, hidden: 0 },
];

/** Expected complete `PRAGMA foreign_key_list(session_agents)` tuple (§6.3). */
const CP068_EXPECTED_FOREIGN_KEY: ForeignKeyRow = {
  id: 0, seq: 0, table: 'sessions', from: 'session_id', to: 'id',
  on_update: 'NO ACTION', on_delete: 'NO ACTION', match: 'NONE',
};

function cp068Conflict(message: string): never {
  throw new Cp068ContractError(message);
}

/** Collapse whitespace runs so a stored definition is compared exactly on CONTENT. */
function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function storedObjectSql(db: Database, type: string, name: string): string | null {
  const row = db.query<{ sql: string | null }, [string, string]>(
    'SELECT sql FROM sqlite_master WHERE type = ? AND name = ?'
  ).get(type, name);
  return row?.sql ?? null;
}

/**
 * Complete topology check (§6.3): exactly one dependent view and three indexes, no
 * triggers on `session_agents`, no other view or trigger whose SQL references it, and no
 * inbound foreign key from any table.
 *
 * This is what makes rename-old safe (§6.2): with no inbound reference and no unexpected
 * dependent object proven, renaming the table cannot orphan anything. Fail closed on
 * anything unexpected — replaying unknown objects correctly is unbounded, and silently
 * dropping them is worse (DD-07).
 */
function sessionAgentsTopologyMismatches(db: Database): string[] {
  const problems: string[] = [];

  const indexes = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_agents' ORDER BY name"
  ).all().map(r => r.name).sort();
  const expectedIndexes = [...SESSION_AGENTS_INDEX_NAMES].sort();
  if (indexes.join('|') !== expectedIndexes.join('|')) {
    problems.push(
      `indexes on session_agents are [${indexes.join(', ')}], expected exactly [${expectedIndexes.join(', ')}]`
    );
  }

  const triggers = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' " +
    "AND (tbl_name = 'session_agents' OR sql LIKE '%session_agents%') ORDER BY name"
  ).all().map(r => r.name);
  if (triggers.length > 0) {
    problems.push(`unexpected trigger(s) on or referencing session_agents: [${triggers.join(', ')}]`);
  }

  const views = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'view' AND sql LIKE '%session_agents%' ORDER BY name"
  ).all().map(r => r.name);
  if (views.length !== 1 || views[0] !== SESSION_AGENTS_VIEW_NAME) {
    problems.push(
      `views referencing session_agents are [${views.join(', ')}], expected exactly [${SESSION_AGENTS_VIEW_NAME}]`
    );
  }

  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(r => r.name);
  const inbound: string[] = [];
  for (const table of tables) {
    if (table === 'session_agents') continue;
    const refs = db.query<{ parent: string }, []>(
      `SELECT "table" AS parent FROM pragma_foreign_key_list(${sqlLiteral(table)})`
    ).all();
    if (refs.some(r => r.parent === 'session_agents')) inbound.push(table);
  }
  if (inbound.length > 0) {
    problems.push(`inbound foreign key(s) into session_agents from [${inbound.join(', ')}]`);
  }

  return problems;
}

/**
 * The structural half of the contract — everything except the role CHECK, which is the
 * only thing that distinguishes OLD from NEW.
 */
function sessionAgentsStructuralMismatches(db: Database): string[] {
  const problems: string[] = [];

  const columns = db.query<ColumnInfo, []>(
    "SELECT * FROM pragma_table_xinfo('session_agents')"
  ).all();
  if (columns.length !== CP068_EXPECTED_COLUMNS.length) {
    problems.push(`column count ${columns.length}, expected ${CP068_EXPECTED_COLUMNS.length}`);
  } else {
    for (const [i, expected] of CP068_EXPECTED_COLUMNS.entries()) {
      const actual = columns[i]!;
      for (const key of ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk', 'hidden'] as const) {
        if (actual[key] !== expected[key]) {
          problems.push(
            `column[${i}].${key} = ${JSON.stringify(actual[key])}, expected ${JSON.stringify(expected[key])}`
          );
        }
      }
    }
  }

  const tableList = db.query<TableListRow, []>(
    "SELECT * FROM pragma_table_list WHERE schema = 'main' AND name = 'session_agents'"
  ).all();
  if (tableList.length !== 1) {
    problems.push(`pragma_table_list returned ${tableList.length} row(s) for session_agents, expected 1`);
  } else {
    const t = tableList[0]!;
    if (t.type !== 'table') problems.push(`table_list.type = ${t.type}, expected 'table'`);
    if (t.ncol !== 9) problems.push(`table_list.ncol = ${t.ncol}, expected 9`);
    if (t.wr !== 0) problems.push(`table_list.wr = ${t.wr}, expected 0 (rowid table)`);
    if (t.strict !== 1) problems.push(`table_list.strict = ${t.strict}, expected 1 (STRICT)`);
  }

  const fks = db.query<ForeignKeyRow, []>(
    "SELECT * FROM pragma_foreign_key_list('session_agents')"
  ).all();
  if (fks.length !== 1) {
    problems.push(`foreign_key_list returned ${fks.length} row(s), expected exactly 1`);
  } else {
    const fk = fks[0]!;
    for (const key of ['id', 'seq', 'table', 'from', 'to', 'on_update', 'on_delete', 'match'] as const) {
      if (fk[key] !== CP068_EXPECTED_FOREIGN_KEY[key]) {
        problems.push(
          `foreign_key_list.${key} = ${JSON.stringify(fk[key])}, expected ${JSON.stringify(CP068_EXPECTED_FOREIGN_KEY[key])}`
        );
      }
    }
  }

  const viewSql = storedObjectSql(db, 'view', SESSION_AGENTS_VIEW_NAME);
  if (viewSql === null) {
    problems.push(`dependent view ${SESSION_AGENTS_VIEW_NAME} is absent`);
  } else if (normalizeSql(viewSql) !== normalizeSql(toStoredDdl(SESSION_AGENTS_VIEW_DDL))) {
    problems.push(`view ${SESSION_AGENTS_VIEW_NAME} is not the canonical definition`);
  }

  for (const [i, name] of SESSION_AGENTS_INDEX_NAMES.entries()) {
    const sql = storedObjectSql(db, 'index', name);
    if (sql === null) {
      problems.push(`index ${name} is absent`);
    } else if (normalizeSql(sql) !== normalizeSql(toStoredDdl(SESSION_AGENTS_INDEX_DDL[i]!))) {
      problems.push(`index ${name} is not the canonical definition`);
    }
  }

  problems.push(...sessionAgentsTopologyMismatches(db));
  return problems;
}

function oldContractMismatches(db: Database): string[] {
  const problems = sessionAgentsStructuralMismatches(db);
  const sql = storedObjectSql(db, 'table', 'session_agents');
  if (sql === null) {
    problems.push('session_agents definition is absent');
  } else if (normalizeSql(sql) !== normalizeSql(CP068_OLD_SESSION_AGENTS_DDL)) {
    problems.push('session_agents definition does not match the exact pre-CP-068 contract');
  }
  return problems;
}

function newContractMismatches(db: Database): string[] {
  const problems = sessionAgentsStructuralMismatches(db);
  const sql = storedObjectSql(db, 'table', 'session_agents');
  if (sql === null) {
    problems.push('session_agents definition is absent');
  } else if (normalizeSql(sql) !== normalizeSql(toStoredDdl(SESSION_AGENTS_TABLE_DDL))) {
    problems.push('session_agents definition does not match the canonical post-CP-068 contract');
  }
  return problems;
}

/**
 * C-03 — the ONE-TIME EXACT classifier. Used by the CP-068 migration only.
 *
 * Recognizes exactly two states: the exact OLD contract and the canonical NEW contract.
 * Missing, transitional (a CHECK admitting BOTH values), or malformed is CONFLICT.
 * Deliberately NOT the persistent detector — that is `assertPostCp068RoleInvariant`
 * (C-04), which is forward-tolerant so later schema evolution is not frozen (DD-10).
 */
function classifySessionAgents(db: Database): 'OLD' | 'NEW' {
  const oldProblems = oldContractMismatches(db);
  if (oldProblems.length === 0) return 'OLD';

  const newProblems = newContractMismatches(db);
  if (newProblems.length === 0) return 'NEW';

  cp068Conflict(
    'session_agents matches neither the exact pre-CP-068 contract nor the canonical ' +
    'post-CP-068 contract. A missing, transitional, or malformed schema is CONFLICT (§6.3). ' +
    `Against OLD: ${oldProblems.join('; ')}. Against NEW: ${newProblems.join('; ')}.`
  );
}

/** G9 — the NEW contract in full, including the named constraint and the verbatim CHECK. */
function assertNewSessionAgentsContract(db: Database, label: string): void {
  const problems = newContractMismatches(db);
  if (problems.length > 0) {
    cp068Conflict(`G9 (${label}) NEW contract check failed: ${problems.join('; ')}`);
  }
}

interface Cp068RoleCounts {
  total: number;
  legacyBinary: number;
  legacyNocase: number;
  targetRole: number;
  nullRoles: number;
  byRole: Map<string, number>;
}

function countScalar(db: Database, sql: string): number {
  return db.query<{ cnt: number }, []>(sql).get()?.cnt ?? -1;
}

function captureRoleCounts(db: Database, table: string): Cp068RoleCounts {
  const t = `"${table}"`;
  const byRole = new Map<string, number>();
  for (const row of db.query<{ role: string; cnt: number }, []>(
    `SELECT agent_role AS role, COUNT(*) AS cnt FROM ${t} WHERE agent_role IS NOT NULL GROUP BY agent_role`
  ).all()) {
    byRole.set(row.role, row.cnt);
  }
  return {
    total: countScalar(db, `SELECT COUNT(*) AS cnt FROM ${t}`),
    legacyBinary: countScalar(db, `SELECT COUNT(*) AS cnt FROM ${t} WHERE agent_role = 'principal-partner' COLLATE BINARY`),
    legacyNocase: countScalar(db, `SELECT COUNT(*) AS cnt FROM ${t} WHERE agent_role = 'principal-partner' COLLATE NOCASE`),
    targetRole: countScalar(db, `SELECT COUNT(*) AS cnt FROM ${t} WHERE agent_role = 'partner' COLLATE BINARY`),
    nullRoles: countScalar(db, `SELECT COUNT(*) AS cnt FROM ${t} WHERE agent_role IS NULL`),
    byRole,
  };
}

/** `agent_id` multiset difference, one direction. Zero both ways proves M' = M (G4). */
function agentIdMultisetDifference(db: Database, left: string, right: string): number {
  return countScalar(db, `
    SELECT COUNT(*) AS cnt FROM (
      SELECT agent_id, COUNT(*) AS c FROM "${left}" GROUP BY agent_id
      EXCEPT
      SELECT agent_id, COUNT(*) AS c FROM "${right}" GROUP BY agent_id
    )
  `);
}

/**
 * NULL-safe anti-join on `id` over the eight non-role columns, one direction (G5).
 * `IS NOT` is SQLite's NULL-safe inequality, so a NULL on either side compares correctly
 * rather than yielding NULL.
 */
function nonRoleColumnDifference(db: Database, left: string, right: string): number {
  return countScalar(db, `
    SELECT COUNT(*) AS cnt
    FROM "${left}" l
    LEFT JOIN "${right}" r ON l.id = r.id
    WHERE r.id IS NULL
       OR l.session_id       IS NOT r.session_id
       OR l.agent_id         IS NOT r.agent_id
       OR l.task_type        IS NOT r.task_type
       OR l.task_description IS NOT r.task_description
       OR l.quality_rating   IS NOT r.quality_rating
       OR l.notes            IS NOT r.notes
       OR l.created_at       IS NOT r.created_at
  `);
}

/**
 * CP-068 C-02 — the migration body. Runs inside the runner's `PRAGMA foreign_keys = OFF`
 * + `BEGIN IMMEDIATE`, under C-05's stamp contract. EVERY guard throws, and every guard
 * runs BEFORE `COMMIT`, so a failure leaves no logical change and no stamp (§6.6, §12.3).
 *
 * The migration is IDENTITY-BLIND: no predicate anywhere references `agent_id`; it is
 * read only to be copied. The stored role is the sole authority for the mapping — no
 * roster, no configured agent list, no inference from the identity string (DD-25).
 */
function applyCp068PartnerRoleMigration(db: Database): void {
  // ── Step 0 — absence is CONFLICT (DD-08) ──
  const tablePresent = countScalar(
    db, "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'session_agents'"
  );
  if (tablePresent === 0) {
    cp068Conflict(
      'session_agents is absent. It is in EXPECTED_TABLES, so its absence at this version ' +
      'indicates a corrupt or foreign schema; silently stamping success would hide that (DD-08).'
    );
  }

  // ── Step 1 — classify (§6.3) ──
  if (classifySessionAgents(db) === 'NEW') {
    // Fresh path: CORE_DDL already built the canonical table from the shared constant.
    // Nothing to rebuild — run G9 only and return (§6.6 step 1).
    assertNewSessionAgentsContract(db, 'fresh path');
    return;
  }

  // ── Step 2 — capture prestate; G1, G2, G3 ──
  const pre = captureRoleCounts(db, 'session_agents');
  const capturedObjects = [
    { type: 'view' as const, name: SESSION_AGENTS_VIEW_NAME, sql: storedObjectSql(db, 'view', SESSION_AGENTS_VIEW_NAME) },
    ...SESSION_AGENTS_INDEX_NAMES.map(name => ({
      type: 'index' as const, name, sql: storedObjectSql(db, 'index', name),
    })),
  ];

  // G1 — NOCASE completeness gate (§6.4): a case variant the BINARY predicate would miss.
  if (pre.legacyNocase !== pre.legacyBinary) {
    cp068Conflict(
      `G1 NOCASE completeness gate: ${pre.legacyNocase} case-insensitive matches for ` +
      `'${CP068_LEGACY_ROLE}' but ${pre.legacyBinary} exact matches — an unexpected case ` +
      'variant is present. The mapping would leave a row the new CHECK rejects.'
    );
  }

  // G2 — the old CHECK cannot admit 'partner', so any such row means a foreign schema.
  if (pre.targetRole !== 0) {
    cp068Conflict(
      `G2 prestate admissibility: ${pre.targetRole} row(s) already carry '${CP068_TARGET_ROLE}', ` +
      'which the pre-CP-068 CHECK cannot admit (§6.5).'
    );
  }

  // G3 — every non-NULL role must be in the old vocabulary.
  const unexpectedRoles = [...pre.byRole.keys()].filter(v => !CP068_OLD_ROLE_VALUES.includes(v));
  if (unexpectedRoles.length > 0) {
    cp068Conflict(
      'G3 prestate admissibility: non-NULL role value(s) outside the pre-CP-068 vocabulary: ' +
      unexpectedRoles.map(v => JSON.stringify(v)).join(', ')
    );
  }

  // ── Step 3 — drop the expected dependent objects; rename old to a GUARDED temp name ──
  const tempClash = countScalar(db, `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE name = ${sqlLiteral(CP068_TEMP_TABLE)}`);
  if (tempClash > 0) {
    cp068Conflict(
      `the guarded temporary name ${CP068_TEMP_TABLE} is already in use — a previous run may ` +
      'have aborted mid-rebuild. Triage that object before retrying (§6.2).'
    );
  }

  db.exec(`DROP VIEW ${SESSION_AGENTS_VIEW_NAME}`);
  for (const name of SESSION_AGENTS_INDEX_NAMES) db.exec(`DROP INDEX ${name}`);
  // ALTER TABLE ... RENAME re-parses schema objects; the dependent view is already gone
  // and the topology guard proved there is nothing else to re-parse or orphan (§6.2).
  db.exec(`ALTER TABLE session_agents RENAME TO ${CP068_TEMP_TABLE}`);

  // ── Step 4 — create the canonical table from the SHARED constant (C-01) ──
  db.exec(SESSION_AGENTS_TABLE_DDL);

  // ── Step 5 — copy with an explicit column list and the §6.4 mapping ──
  // Explicit columns, never SELECT * (DD-05: SELECT * binds to column order).
  // `id` is named explicitly so rowid values are preserved exactly, not renumbered.
  db.exec(`
    INSERT INTO session_agents
      (id, session_id, agent_id, agent_role, task_type, task_description,
       quality_rating, notes, created_at)
    SELECT
      id, session_id, agent_id,
      CASE WHEN agent_role = 'principal-partner' COLLATE BINARY THEN 'partner' ELSE agent_role END,
      task_type, task_description, quality_rating, notes, created_at
    FROM ${CP068_TEMP_TABLE}
  `);

  // ── Step 6 — G4, G5, G6 (while the old table is still present to compare against) ──
  const post = captureRoleCounts(db, 'session_agents');

  // G4 — row count and agent_id multiset equality.
  if (post.total !== pre.total) {
    cp068Conflict(`G4 row count: ${post.total} after rebuild, expected ${pre.total}`);
  }
  const forward = agentIdMultisetDifference(db, 'session_agents', CP068_TEMP_TABLE);
  const reverse = agentIdMultisetDifference(db, CP068_TEMP_TABLE, 'session_agents');
  if (forward !== 0 || reverse !== 0) {
    cp068Conflict(
      `G4 agent_id multiset equality: ${forward} new-only and ${reverse} old-only (agent_id, count) ` +
      'group(s); every agent_id must survive byte-exactly with the same multiplicity.'
    );
  }

  // G5 — NULL-safe anti-join over the eight non-role columns, zero rows BOTH directions.
  const forwardRows = nonRoleColumnDifference(db, 'session_agents', CP068_TEMP_TABLE);
  const reverseRows = nonRoleColumnDifference(db, CP068_TEMP_TABLE, 'session_agents');
  if (forwardRows !== 0 || reverseRows !== 0) {
    cp068Conflict(
      `G5 non-role column equality: ${forwardRows} new-side and ${reverseRows} old-side row(s) ` +
      'differ on id or one of the eight non-role columns.'
    );
  }

  // G6 — the §6.5 poststate equations.
  if (post.legacyBinary !== 0 || post.legacyNocase !== 0) {
    cp068Conflict(
      `G6 poststate: S'=${post.legacyBinary}, S'_ci=${post.legacyNocase}, both must be 0`
    );
  }
  if (post.targetRole !== pre.legacyBinary) {
    cp068Conflict(`G6 poststate: P'=${post.targetRole}, expected S=${pre.legacyBinary}`);
  }
  if (post.nullRoles !== pre.nullRoles) {
    cp068Conflict(`G6 poststate: N'=${post.nullRoles}, expected N=${pre.nullRoles}`);
  }
  for (const [role, count] of pre.byRole) {
    if (role === CP068_LEGACY_ROLE) continue;
    const now = post.byRole.get(role) ?? 0;
    if (now !== count) {
      cp068Conflict(`G6 poststate: V'(${JSON.stringify(role)})=${now}, expected ${count}`);
    }
  }
  for (const role of post.byRole.keys()) {
    if (role === CP068_TARGET_ROLE) continue;
    if (!pre.byRole.has(role)) {
      cp068Conflict(`G6 poststate: unexpected new role value ${JSON.stringify(role)} after rebuild`);
    }
  }

  // ── Step 7 — drop the old table; recreate the canonical view and indexes ──
  db.exec(`DROP TABLE ${CP068_TEMP_TABLE}`);
  db.exec(SESSION_AGENTS_VIEW_DDL);
  for (const ddl of SESSION_AGENTS_INDEX_DDL) db.exec(ddl);

  // ── Step 8 — G7, G8, G9 ──

  // G7 — whole-database foreign_key_check must be empty. The runner disabled FK
  // enforcement before BEGIN, so this is the check that the rebuild did not orphan the
  // session_agents -> sessions reference. foreign_key_check is a diagnostic and runs
  // regardless of the enforcement setting.
  const fkViolations = db.query<{ table: string; rowid: number; parent: string; fkid: number }, []>(
    'PRAGMA foreign_key_check'
  ).all();
  if (fkViolations.length > 0) {
    cp068Conflict(
      `G7 foreign_key_check: ${fkViolations.length} violation(s) across ` +
      `[${Array.from(new Set(fkViolations.map(v => v.table))).join(', ')}]`
    );
  }

  // G8 — the dependent objects are restored as CANONICAL objects, and are unchanged in
  // content from what was captured before the rebuild.
  const expectedObjectSql = new Map<string, string>([
    [SESSION_AGENTS_VIEW_NAME, toStoredDdl(SESSION_AGENTS_VIEW_DDL)],
    ...SESSION_AGENTS_INDEX_NAMES.map((name, i) =>
      [name, toStoredDdl(SESSION_AGENTS_INDEX_DDL[i]!)] as [string, string]),
  ]);
  for (const captured of capturedObjects) {
    const nowSql = storedObjectSql(db, captured.type, captured.name);
    const canonical = expectedObjectSql.get(captured.name)!;
    if (nowSql !== canonical) {
      cp068Conflict(`G8 object ${captured.name} was not restored to its canonical definition`);
    }
    if (captured.sql === null || normalizeSql(captured.sql) !== normalizeSql(canonical)) {
      cp068Conflict(`G8 object ${captured.name} differs in content from the captured prestate definition`);
    }
  }

  // G9 — the NEW contract in full.
  assertNewSessionAgentsContract(db, 'post-rebuild');
}
