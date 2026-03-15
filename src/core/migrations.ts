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
