/**
 * Test helper for release item D's migration gate (src/core/migration-gate.ts): what the host does before
 * initializePlugin upgrades an older database, for tests whose subject is not the backup (a restored old backup's
 * startup, say): a stand-in backup file, the record a real pre-migration backup writes into the database, and the
 * receipt. The gate's own tests use real backups.
 *
 * A write target made with `applySchema` alone has this build's tables but no stamps, which no SAMS database has, and
 * the gate refuses it. Prefer making a target with `initializeProjectDatabase`. Where a shared fixture builds it with
 * `applySchema`, `stampAsWriteTarget` adds this build's stamps for a cross-project write test. It claims migrations
 * that did not run (the file-layout receipt, for one), so a database it stamps must not then have its files indexed.
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { Database } from 'bun:sqlite';
import { statSync, writeFileSync } from 'node:fs';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { grantMigration, PREMIGRATION_RECORD_KEY } from '../../src/core/migration-gate.js';

export function stampAsWriteTarget(db: Database): void {
  const insert = db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)');
  try { for (const m of getMigrationManifest()) insert.run(m.version, m.name); } finally { insert.finalize(); }
}

/** Returns the receipt's release. The database at `dbPath` must be closed or its writes visible to a new connection. */
export function allowMigrationForTests(dbPath: string): () => void {
  const db = new Database(dbPath);
  try {
    const from = (db.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v;
    const to = getMigrationManifest().at(-1)!.version;
    const backupPath = `${dbPath}.test-premigration-backup`;
    writeFileSync(backupPath, 'stand-in for the pre-migration backup');
    const record = JSON.stringify({ path: backupPath, from_version: from, to_version: to });
    db.query(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('${PREMIGRATION_RECORD_KEY}', ?)`).run(record);
    return grantMigration({ dbPath, fromVersion: from, toVersion: to, backupPath, sizeBytes: statSync(backupPath).size });
  } finally { db.close(); }
}
