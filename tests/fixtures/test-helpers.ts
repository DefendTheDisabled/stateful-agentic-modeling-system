/**
 * Test Helpers — DB setup/teardown utilities for SAMS tests.
 */

import { Database } from 'bun:sqlite';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { setPageSize, loadExtensions } from '../../src/core/database.js';
import type { TestEntry } from './sample-entries.js';

/**
 * Create an in-memory database with the full SAMS schema.
 * Sets page_size, applies core DDL, attempts vec0 DDL.
 */
export function createTestDb(): { db: Database; vecAvailable: boolean } {
  const db = new Database(':memory:');

  // Set PRAGMAs
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA trusted_schema = OFF');

  // Apply core schema
  applySchema(db);

  // Attempt to load vec0 extension
  let vecAvailable = false;
  try {
    const result = loadExtensions(db);
    vecAvailable = result.vecLoaded;
    if (vecAvailable) {
      applyVecSchema(db);
    }
  } catch {
    // vec0 not available — proceed without
  }

  return { db, vecAvailable };
}

/**
 * Insert test entries into the database.
 * Maps TestEntry fields to the state_entries table columns.
 */
export function seedEntries(db: Database, entries: TestEntry[]): void {
  const stmt = db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      subject_type, subject_id, epistemic_status, confidence,
      foundational, access_utility_sum, storage_strength, times_derived,
      created_session_index, last_useful_accessed_session_index,
      avg_session_gap, tags, injection_priority,
      actor_type, actor_id, access_count, retrieval_strength,
      negative_feedback_count, created_at, modified_at, content_hash
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?
    )
  `);

  for (const e of entries) {
    stmt.run(
      e.entry_id, e.type, e.title, e.content, e.section,
      e.subject_type, e.subject_id, e.epistemic_status, e.confidence,
      e.foundational, e.access_utility_sum, e.storage_strength, e.times_derived,
      e.created_session_index, e.last_useful_accessed_session_index,
      e.avg_session_gap, e.tags, e.injection_priority,
      e.actor_type, e.actor_id, e.access_count, e.retrieval_strength,
      e.negative_feedback_count, e.created_at, e.modified_at,
      null, // content_hash — computed at write time in production
    );
  }
}

/**
 * Seed project_meta with required keys.
 */
export function seedProjectMeta(db: Database, projectId: string = 'test-project'): void {
  const meta = [
    ['project_id', projectId],
    ['project_name', 'Test Project'],
    ['schema_version', '1'],
    ['embedding_model', 'nomic-embed-text-v1.5'],
    ['embedding_dimensions', '768'],
    ['entry_sequence', '100'],
    ['session_counter', '25'],
    // CP-061: positive fixtures are exact-adopted by default. Lifecycle-negative
    // tests override or delete this row explicitly so suppression tests cannot
    // pass merely because the positive path was never enabled.
    ['migration_status', 'adopted'],
    ['hook_enabled', 'true'],
    // CP-027: Backup tracking keys
    ['backup_change_counter', '0'],
    ['backup_count', '0'],
    ['primary_session_counter', '0'],
  ];

  const stmt = db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of meta) {
    stmt.run(key, value);
  }
}

/**
 * Close database connections cleanly.
 */
export function cleanupDb(db: Database): void {
  try {
    db.close();
  } catch {
    // Ignore close errors in tests
  }
}
