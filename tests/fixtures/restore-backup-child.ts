/**
 * Child process for tests/lifecycle/restore-backup-script.test.ts.
 *
 * Writes a project database, takes a real compressed backup with performBackup, then changes the
 * live database after the backup point and exits. Doing this in a separate process means no
 * handle on the database survives into the restore, as when an operator restores after closing
 * OpenCode. In the test process, bun:sqlite statements awaiting GC kept the file open, so Windows
 * refused the restore's unlink (EBUSY).
 *
 * Usage: bun tests/fixtures/restore-backup-child.ts <project-dir>
 * Prints one JSON line: { filename, entries, history } (entries/history as of the backup point).
 */

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { performBackup, getDefaultBackupConfig } from '../../src/lifecycle/backup.js';

const projectDir = process.argv[2];
if (!projectDir) throw new Error('usage: restore-backup-child.ts <project-dir>');
mkdirSync(join(projectDir, '.state'), { recursive: true });

const db = new Database(join(projectDir, '.state', 'sams.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA trusted_schema = OFF');
applySchema(db);
// applySchema builds this build's schema; stamp it so, as every database SAMS opens is (restore refuses unstamped).
db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)');
for (const m of getMigrationManifest()) db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
let vecAvailable = false;
try { vecAvailable = loadExtensions(db).vecLoaded; } catch { /* vec0 not available */ }
if (vecAvailable) applyVecSchema(db);

for (const [key, value] of [
  // Release item D, round 13 (review R12-01): a project UUID, as every database SAMS opens has; a default restore
  // installs only a backup carrying the restored project's own one.
  ['project_id', 'restore-test'], ['project_uuid', '7e57c0de-0000-4000-8000-00000000r13'], ['project_name', 'Restore Test'], ['schema_version', '1'],
  ['session_counter', '25'], ['entry_sequence', '100'], ['backup_change_counter', '1'],
  ['backup_count', '0'], ['primary_session_counter', '0'],
] as const) {
  db.query("INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(key, value);
}

function seedEntry(entryId: string, content: string): number {
  db.query(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      epistemic_status, confidence, actor_type, actor_id,
      created_session_index, access_count, retrieval_strength,
      negative_feedback_count, created_at, modified_at, embedding_status
    ) VALUES (?, 'decision', ?, ?, 'decisions', 'asserted', 0.8, 'agent', 'test',
      1, 0, 1.0, 0, datetime('now'), datetime('now'), 'pending')
  `).run(entryId, `Title ${entryId}`, content);
  return (db.query('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId) as { id: number }).id;
}

const first = seedEntry('restore-test:1', 'Probe files stay on ext4 under the test root.');
seedEntry('restore-test:2', 'Backups are Brotli compressed below the size ceiling.');
db.query(`INSERT INTO state_history(state_entry_id, sequence_number, field_changed, old_value, new_value,
  change_reason, actor_type, actor_id) VALUES (?, 1, 'content', 'earlier text', 'Probe files stay on ext4 under the test root.',
  'restore regression', 'agent', 'test')`).run(first);

const result = await performBackup(db, 25, getDefaultBackupConfig(), projectDir, vecAvailable);
if (result === null) throw new Error('performBackup returned null');

const entries = db.query('SELECT * FROM state_entries ORDER BY id').all();
const history = db.query('SELECT * FROM state_history ORDER BY id').all();

seedEntry('restore-test:3', 'Written after the backup point; a restore must remove it.');
db.query("UPDATE state_entries SET content = 'edited after the backup point' WHERE entry_id = 'restore-test:2'").run();
db.close();

console.log(JSON.stringify({ filename: basename(result.path), entries, history }));
