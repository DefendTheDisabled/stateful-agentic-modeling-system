/**
 * Test helpers for release item D's migration rule (src/core/migration-gate.ts, src/lifecycle/premigration-upgrade.ts).
 *
 * An existing project database below this build's schema is upgraded only by the backup-and-upgrade sequence; the v2
 * host runs it before initializePlugin. `upgradeForTests` runs that same sequence in this thread (a real backup, then
 * the migrations, on one locked connection), for tests whose subject comes after the upgrade (a restored old backup's
 * startup, say) and that then call initializePlugin directly. The database must be closed (no other connection).
 *
 * A write target made with `applySchema` alone has this build's tables but no stamps, which no SAMS database has, and
 * the gate refuses it. Prefer making a target with `initializeProjectDatabase`. Where a shared fixture builds it with
 * `applySchema`, `stampAsWriteTarget` adds this build's stamps for a cross-project write test. It claims migrations
 * that did not run (the file-layout receipt, for one), so a database it stamps must not then have its files indexed.
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 * Edited by: Partner-Opus 2026-11-20 (ses_e0390f4a9ffe) — round 5: the real sequence replaces the stand-in receipt.
 */
import type { Database } from 'bun:sqlite';
import { dirname, resolve } from 'node:path';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { sourceLocation, type SourceLocation } from '../../src/lifecycle/backup.js';
import { premigrationBackupConfig } from '../../src/lifecycle/premigration-backup.js';
import { upgradeWithBackup, type UpgradeOutcome } from '../../src/lifecycle/premigration-upgrade.js';

export function stampAsWriteTarget(db: Database): void {
  const insert = db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)');
  try { for (const m of getMigrationManifest()) insert.run(m.version, m.name); } finally { insert.finalize(); }
}

/**
 * The binding a caller admits a database by (round 10, lifecycle/backup.ts sourceLocation), read now, as the host does
 * where it admits it. For a path with no file, a binding no file has, so a sequence given it refuses (it cannot open
 * a missing file anyway).
 */
export function admittedSourceForTests(dbPath: string): SourceLocation {
  return sourceLocation(dbPath) ?? { dbPath: resolve(dbPath), stateDir: dirname(resolve(dbPath)), resolved: '', file: '',
    identity: { dev: -1n, ino: -1n },
    folder: { kind: 'sams-bound-dir', path: dirname(resolve(dbPath)), real: '', dev: -1n, ino: -1n, pinned: true } };
}

/** The sequence's outcome for `<project>/.state/sams.db` (or any database: its backups go beside its folder's parent). */
export function runUpgradeForTests(dbPath: string, options: { vecAvailable?: boolean } = {}): Promise<UpgradeOutcome> {
  // A fixture's closed connection whose prepared statements were not finalized still holds the file until garbage
  // collection, and the sequence takes the file's exclusive lock: collect them first.
  Bun.gc(true);
  return upgradeWithBackup({ dbPath, source: admittedSourceForTests(dbPath), projectRoot: dirname(dirname(dbPath)),
    config: premigrationBackupConfig(null), vecAvailable: options.vecAvailable ?? true, lockWaitMs: 2_000 });
}

/** Back up and upgrade the database at `dbPath` with the real sequence; throws unless it was upgraded. */
export async function upgradeForTests(dbPath: string, options: { vecAvailable?: boolean } = {}): Promise<UpgradeOutcome & { status: 'upgraded' }> {
  const outcome = await runUpgradeForTests(dbPath, options);
  if (outcome.status !== 'upgraded') throw new Error(`upgradeForTests: ${JSON.stringify(outcome)}`);
  return outcome;
}
