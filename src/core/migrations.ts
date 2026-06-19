/**
 * SAMS Schema Versioning and Migrations (§3.15)
 * 
 * Migrations are embedded in application code and applied sequentially.
 * Version 1 = initial schema from Appendix A.
 */

import { Database } from 'bun:sqlite';
import type { MigrationResult } from '../types.js';
import { applySchema, applyVecSchema } from './schema.js';
import { setPageSize, loadExtensions } from './database.js';
import { samsDebug } from './debug.js';

interface Migration {
  version: number;
  name: string;
  apply: (db: Database) => void;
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
          INSERT INTO project_files_new SELECT * FROM project_files;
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
];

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
export function runMigrations(db: Database): MigrationResult {
  ensureMigrationsTable(db);
  const currentVersion = getCurrentVersion(db);
  const applied: number[] = [];

  const pendingMigrations = MIGRATIONS.filter(m => m.version > currentVersion);

  for (const migration of pendingMigrations) {
    let inTransaction = false;
    try {
      // CP-046: FK constraints must be OFF before transaction for table-rebuild
      // migrations. SQLite silently ignores PRAGMA foreign_keys changes inside
      // transactions — the pragma must be set before BEGIN.
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;

      migration.apply(db);

      db.query(
        'INSERT INTO schema_migrations (version, name) VALUES (?, ?)'
      ).run(migration.version, migration.name);
      db.exec('COMMIT');
      inTransaction = false;
      applied.push(migration.version);

      // Re-enable FK enforcement and verify no violations were introduced
      db.exec('PRAGMA foreign_keys = ON');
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
    } catch (err) {
      if (inTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* secondary rollback failure — connection state is indeterminate */ }
      }
      db.exec('PRAGMA foreign_keys = ON');
      return {
        applied,
        current_version: currentVersion + applied.length,
        success: false,
        error: `Migration ${migration.version} (${migration.name}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  const finalVersion = currentVersion + applied.length;
  try {
    assertPostV10SchemaInvariants(db, finalVersion);
  } catch (err) {
    return {
      applied,
      current_version: finalVersion,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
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

  return { migrationResult };
}
