#!/usr/bin/env bun
/**
 * One-time migration script: directory-name-based entry IDs → UUID-based entry IDs (CP-028.09).
 *
 * Usage: bun run tests/integration/migrate-project-ids.ts <path-to-sams.db>
 *
 * For each project:
 * 1. Generate UUID v4
 * 2. Read current project_meta.project_id (e.g., "opencode-pr")
 * 3. Store UUID as project_meta.project_uuid
 * 4. Update all entry_id values: "opencode-pr:42" → "{uuid}:42"
 * 5. Update references in coactivation_pairs and transition_counts
 * 6. Store old directory-name as project_meta.project_name (human-readable display)
 * 7. Report: entries updated, references updated, old ID → new UUID
 *
 * NOT permanent code — run once per project, then no longer needed.
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { requireLiveDbConfirmation } from './live-db-guard.js';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('Usage: bun run tests/integration/migrate-project-ids.ts <path-to-sams.db> --i-understand-this-modifies-live-db');
  process.exit(1);
}

requireLiveDbConfirmation('migrate-project-ids.ts');

const absPath = resolve(dbPath);
if (!existsSync(absPath)) {
  console.error(`Database not found: ${absPath}`);
  process.exit(1);
}

const db = new Database(absPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');

// 1. Read current project_id
const projectIdRow = db.query<{ value: string }, [string]>(
  'SELECT value FROM project_meta WHERE key = ?'
).get('project_id');

if (!projectIdRow) {
  console.error('No project_id found in project_meta');
  db.close();
  process.exit(1);
}
const oldProjectId = projectIdRow.value;

// 2. Check if already migrated
const existingUuid = db.query<{ value: string }, [string]>(
  'SELECT value FROM project_meta WHERE key = ?'
).get('project_uuid');

if (existingUuid) {
  console.log(`Project already has UUID: ${existingUuid.value}`);
  console.log('Checking if entry_ids need migration...');

  // Check if any entries still use the old prefix
  const oldPrefixCount = db.query<{ cnt: number }, [string]>(
    'SELECT COUNT(*) as cnt FROM state_entries WHERE entry_id LIKE ? || \':%\''
  ).get(oldProjectId);

  if (!oldPrefixCount || oldPrefixCount.cnt === 0) {
    console.log('All entry_ids already migrated. Nothing to do.');
    db.close();
    process.exit(0);
  }
  console.log(`Found ${oldPrefixCount.cnt} entries with old prefix "${oldProjectId}:" — migrating...`);
}

// 3. Generate UUID
const uuid = existingUuid?.value ?? crypto.randomUUID();

console.log(`\n=== Migration Plan ===`);
console.log(`Database:       ${absPath}`);
console.log(`Old project_id: ${oldProjectId}`);
console.log(`New UUID:       ${uuid}`);

// 4. Count affected entries
const entryCount = db.query<{ cnt: number }, [string]>(
  'SELECT COUNT(*) as cnt FROM state_entries WHERE entry_id LIKE ? || \':%\''
).get(oldProjectId);

const coactCount = db.query<{ cnt: number }, [string, string]>(
  'SELECT COUNT(*) as cnt FROM coactivation_pairs WHERE a_entry_id LIKE ? || \':%\' OR b_entry_id LIKE ? || \':%\''
).get(oldProjectId, oldProjectId);

let transCount = { cnt: 0 };
try {
  const row = db.query<{ cnt: number }, [string, string]>(
    'SELECT COUNT(*) as cnt FROM transition_counts WHERE from_entry_id LIKE ? || \':%\' OR to_entry_id LIKE ? || \':%\''
  ).get(oldProjectId, oldProjectId);
  if (row) transCount = row;
} catch {
  // transition_counts may not exist
}

console.log(`Entries:         ${entryCount?.cnt ?? 0}`);
console.log(`Coactivations:  ${coactCount?.cnt ?? 0}`);
console.log(`Transitions:    ${transCount.cnt}`);
console.log('');

// 5. Perform migration in a transaction
db.exec('BEGIN IMMEDIATE');
try {
  // Store UUID in project_meta
  if (!existingUuid) {
    db.query(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('project_uuid', ?, datetime('now'))"
    ).run(uuid);
  }

  // Store old name as project_name if not already set to something different
  const existingName = db.query<{ value: string }, [string]>(
    'SELECT value FROM project_meta WHERE key = ?'
  ).get('project_name');
  if (!existingName || existingName.value === oldProjectId) {
    db.query(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('project_name', ?, datetime('now'))"
    ).run(oldProjectId);
  }

  // Update entry_ids
  const prefix = `${oldProjectId}:`;
  const newPrefix = `${uuid}:`;
  const prefixLen = prefix.length;

  const updateEntries = db.prepare(
    `UPDATE state_entries SET entry_id = ? || substr(entry_id, ?) WHERE entry_id LIKE ? || '%'`
  ).run(newPrefix, prefixLen + 1, prefix);
  console.log(`Updated ${updateEntries.changes} entry_ids`);

  // Update coactivation_pairs
  const updateCoactA = db.prepare(
    `UPDATE coactivation_pairs SET a_entry_id = ? || substr(a_entry_id, ?) WHERE a_entry_id LIKE ? || '%'`
  ).run(newPrefix, prefixLen + 1, prefix);
  const updateCoactB = db.prepare(
    `UPDATE coactivation_pairs SET b_entry_id = ? || substr(b_entry_id, ?) WHERE b_entry_id LIKE ? || '%'`
  ).run(newPrefix, prefixLen + 1, prefix);
  console.log(`Updated coactivation_pairs: ${updateCoactA.changes} a_entry_id, ${updateCoactB.changes} b_entry_id`);

  // Update transition_counts (if table exists)
  try {
    const updateTransFrom = db.prepare(
      `UPDATE transition_counts SET from_entry_id = ? || substr(from_entry_id, ?) WHERE from_entry_id LIKE ? || '%'`
    ).run(newPrefix, prefixLen + 1, prefix);
    const updateTransTo = db.prepare(
      `UPDATE transition_counts SET to_entry_id = ? || substr(to_entry_id, ?) WHERE to_entry_id LIKE ? || '%'`
    ).run(newPrefix, prefixLen + 1, prefix);
    console.log(`Updated transition_counts: ${updateTransFrom.changes} from, ${updateTransTo.changes} to`);
  } catch {
    console.log('transition_counts table not found — skipped');
  }

  db.exec('COMMIT');
  console.log('\n✓ Migration complete!');
  console.log(`  Old ID: ${oldProjectId}`);
  console.log(`  New UUID: ${uuid}`);
} catch (err) {
  db.exec('ROLLBACK');
  console.error('\n✗ Migration failed — rolled back');
  console.error(err);
  process.exit(1);
} finally {
  db.close();
}
