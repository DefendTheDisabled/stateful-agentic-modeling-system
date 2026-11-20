/**
 * Release item D: restore-backup.ts checks a backup's migration stamps against this build before it touches the
 * live database, and the stamp check itself (src/core/stamp-check.ts).
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { ENTRY_LINKS_MIGRATION_VERSION } from '../../src/core/entry-links-schema.js';
import { stampManifestProblem } from '../../src/core/stamp-check.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const manifest = getMigrationManifest().map(m => ({ version: m.version, name: m.name }));
const tip = manifest.at(-1)!.version;

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* keep the test's own failure */ } } });

/** A live project database as a build without migration 23 leaves it. */
function projectAt22(label: string): { project: string; dbPath: string; backups: string } {
  const project = createIsolatedTestDir(label);
  mkdirSync(join(project, '.state'), { recursive: true });
  const dbPath = join(project, '.state', 'sams.db');
  const db = new Database(dbPath);
  try {
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    db.exec(`DROP INDEX idx_entries_links_current; ALTER TABLE state_entries DROP COLUMN links;
      DELETE FROM schema_migrations WHERE version = ${ENTRY_LINKS_MIGRATION_VERSION};`);
  } finally { db.close(); }
  return { project, dbPath, backups: join(project, '.state', 'backups') };
}
test('stampManifestProblem accepts this build and any older unbroken run; names a newer, foreign or skipped stamp', () => {
  expect(stampManifestProblem(manifest)).toBeNull();
  expect(stampManifestProblem(manifest.slice(0, 5))).toBeNull();
  expect(stampManifestProblem([...manifest, { version: tip + 1, name: 'later' }])).toContain('not defined by this SAMS build');
  expect(stampManifestProblem(manifest.map(m => m.version === 11 ? { ...m, name: 'cp999_other' } : m)))
    .toContain("schema version 11 is stamped 'cp999_other'");
  expect(stampManifestProblem(manifest.filter(m => m.version !== 11))).toContain('schema version 11');
  expect(stampManifestProblem(manifest.filter(m => m.version !== 11))).toContain('missing below');
});


describe('restore-backup.ts checks a backup\'s schema against this build before touching the live database', () => {
  const SCRIPT = resolve(import.meta.dir, '../../scripts/restore-backup.ts');
  function backupWith(label: string, edit: (db: Database) => void): { project: string; file: string } {
    const p = projectAt22(label);
    mkdirSync(p.backups, { recursive: true });
    const file = 'sams-backup-000001-20260101.db';
    const db = new Database(join(p.backups, file));
    try { initializeProjectDatabase(db); edit(db); } finally { db.close(); }
    return { project: p.project, file };
  }
  const run = (project: string, args: string[]) => {
    const r = Bun.spawnSync([process.execPath, '--no-env-file', SCRIPT, '--project', project, ...args],
      { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test('an older unbroken run is accepted', () => {
    const b = backupWith('restore-older', db => db.exec(`DELETE FROM schema_migrations WHERE version = ${tip}`));
    const r = run(b.project, ['--verify', b.file]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Schema version: ${tip - 1}`);
    expect(r.out).toContain('✓ Schema fits this SAMS build');
  });

  for (const [label, edit, expected] of [
    ['newer', (db: Database) => db.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(tip + 1, 'later'), 'not defined by this SAMS build'],
    ['foreign', (db: Database) => db.exec("UPDATE schema_migrations SET name = 'cp999_other' WHERE version = 11"), "stamped 'cp999_other'"],
    ['skipped', (db: Database) => db.exec('DELETE FROM schema_migrations WHERE version = 11'), 'missing below'],
  ] as const) {
    test(`a ${label} stamp is refused by --verify and by --backup, and the live database is left as it was`, () => {
      const b = backupWith(`restore-${label}`, edit);
      const live = join(b.project, '.state', 'sams.db');
      const before = readFileSync(live);
      const verify = run(b.project, ['--verify', b.file]);
      expect(verify.code).toBe(1);
      expect(verify.err).toContain(expected);
      const restore = run(b.project, ['--backup', b.file]);
      expect(restore.code).toBe(1);
      expect(restore.err).toContain('Refused: this SAMS build could not open this backup once restored');
      expect(restore.err).toContain(expected);
      expect(readFileSync(live).equals(before)).toBe(true);
      expect(readdirSync(join(b.project, '.state')).filter(name => name.includes('safety') || name.endsWith('.restore-tmp'))).toEqual([]);
    });
  }
});
