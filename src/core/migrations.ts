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
    try {
      db.exec('BEGIN');
      migration.apply(db);
      db.query(
        'INSERT INTO schema_migrations (version, name) VALUES (?, ?)'
      ).run(migration.version, migration.name);
      db.exec('COMMIT');
      applied.push(migration.version);
    } catch (err) {
      db.exec('ROLLBACK');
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

  return {
    applied,
    current_version: currentVersion + applied.length,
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
