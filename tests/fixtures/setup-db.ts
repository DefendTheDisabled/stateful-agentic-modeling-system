/**
 * Setup Script — Creates the physical SQLite fixture file with golden dataset rows.
 * Run via: bun run tests/fixtures/setup-db.ts
 * 
 * Creates: tests/fixtures/sams-test.db
 */

import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { GOLDEN_ENTRIES } from './sample-entries.js';
import { seedEntries, seedProjectMeta } from './test-helpers.js';

const DB_PATH = join(import.meta.dir, 'sams-test.db');

console.log(`Creating physical test fixture at: ${DB_PATH}`);

// Remove existing file if present
try {
  const file = Bun.file(DB_PATH);
  if (await file.exists()) {
    const { unlinkSync } = await import('node:fs');
    unlinkSync(DB_PATH);
    console.log('Removed existing fixture file.');
  }
} catch {
  // File doesn't exist, proceed
}

const db = new Database(DB_PATH, { create: true });

// Set pragmas
db.exec('PRAGMA page_size = 8192');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA trusted_schema = OFF');

// Apply schema
applySchema(db);

// Seed data
seedProjectMeta(db, 'test-project');
seedEntries(db, GOLDEN_ENTRIES);

// Insert a session record for reference
db.exec(`
  INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
  VALUES ('ses_golden_test', datetime('now'), datetime('now'), 'Principal-Opus', 25)
`);

// Verify
const entryCount = db.query<{ cnt: number }, []>(
  'SELECT COUNT(*) as cnt FROM state_entries'
).get();
const metaCount = db.query<{ cnt: number }, []>(
  'SELECT COUNT(*) as cnt FROM project_meta'
).get();
const tableCount = db.query<{ cnt: number }, []>(
  "SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='table'"
).get();

console.log(`✓ Tables created: ${tableCount!.cnt}`);
console.log(`✓ Entries inserted: ${entryCount!.cnt}`);
console.log(`✓ Meta keys: ${metaCount!.cnt}`);
console.log(`✓ Physical fixture created successfully at ${DB_PATH}`);

db.close();
