/**
 * Release item D: restore-backup.ts checks a backup's migration stamps against this build before it touches the
 * live database, and the stamp check itself (src/core/stamp-check.ts).
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { getMigrationManifest, initializeProjectDatabase } from '../../src/core/migrations.js';
import { FEDERATION_DDL } from '../../src/core/federation.js';
import { stampManifestProblem } from '../../src/core/stamp-check.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { makeProbeDb } from '../fixtures/restore-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const manifest = getMigrationManifest().map(m => ({ version: m.version, name: m.name }));
const tip = manifest.at(-1)!.version;

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* keep the test's own failure */ } } });

/** A live project database: the saved schema-22 fixture (tests/upgrade/fixtures), closed and not in WAL use. */
function projectAt22(label: string): { project: string; dbPath: string; backups: string } {
  const project = createIsolatedTestDir(label);
  mkdirSync(join(project, '.state'), { recursive: true });
  const dbPath = join(project, '.state', 'sams.db');
  writeFileSync(dbPath, brotliDecompressSync(readFileSync(resolve(import.meta.dir, '../upgrade/fixtures/pre-3.0.0-s22.db.br'))));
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
    // Round 13 (review R12-01): a backup of this project, carrying the live database's project UUID (a default restore
    // installs only this project's own backups).
    const live = new Database(p.dbPath, { readonly: true });
    let uuid: string;
    try {
      const q = live.prepare("SELECT value FROM project_meta WHERE key = 'project_uuid'");
      try { uuid = (q.get() as { value: string }).value; } finally { q.finalize(); }
    } finally { live.close(); }
    const db = new Database(join(p.backups, file));
    try {
      initializeProjectDatabase(db);
      const q = db.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('project_uuid', ?, datetime('now'))");
      try { q.run(uuid); } finally { q.finalize(); }
      edit(db);
    } finally { db.close(); }
    return { project: p.project, file };
  }
  const run = (project: string, args: string[]) => {
    const r = Bun.spawnSync([process.execPath, '--no-env-file', SCRIPT, '--project', project, ...args],
      { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test('an older unbroken run is accepted, and a current backup restores past the window gate (the control)', () => {
    const b = backupWith('restore-older', db => db.exec(`DELETE FROM schema_migrations WHERE version = ${tip}`));
    const r = run(b.project, ['--verify', b.file]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Schema version: ${tip - 1}`);
    expect(r.out).toContain('✓ Schema fits this SAMS build');
    // The same arguments the refusal cases use do restore an acceptable backup: those refusals are the stamp check's.
    const current = backupWith('restore-current', () => {});
    const live = join(current.project, '.state', 'sams.db');
    const before = readFileSync(live);
    const restore = run(current.project, ['--backup', current.file, '--confirm-closed', '--no-safety-copy']);
    expect(restore.err).toBe('');
    expect(restore.code).toBe(0);
    expect(readFileSync(live).equals(before)).toBe(false);
  });

  test('a backup of the wrong kind is refused: another SQLite file, or a federation database', () => {
    for (const [label, make] of [
      ['other', (db: Database) => db.exec('CREATE TABLE notes (x TEXT)')],
      ['federation', (db: Database) => db.exec(FEDERATION_DDL)],
    ] as const) {
      const p = projectAt22(`restore-kind-${label}`);
      mkdirSync(p.backups, { recursive: true });
      const file = `sams-backup-20260101T000000000Z-s1-${label.slice(0, 6).padEnd(6, 'x')}.db`;
      const db = new Database(join(p.backups, file)); make(db); db.close();
      const before = readFileSync(p.dbPath);
      const restore = run(p.project, ['--backup', file, '--confirm-closed', '--no-safety-copy']);
      expect(restore.code).toBe(1);
      expect(restore.err).toContain('this is not a SAMS project database');
      expect(readFileSync(p.dbPath).equals(before)).toBe(true);
    }
  });

  test('a raw backup with a -wal file beside it is refused', () => {
    const b = backupWith('restore-sidecar', () => {});
    const path = join(b.project, '.state', 'backups', b.file);
    writeFileSync(`${path}-wal`, 'not empty');
    const before = readFileSync(join(b.project, '.state', 'sams.db'));
    const restore = run(b.project, ['--backup', b.file, '--confirm-closed', '--no-safety-copy']);
    expect(restore.code).toBe(1);
    expect(restore.err).toContain('a -wal file is beside it');
    expect(readFileSync(join(b.project, '.state', 'sams.db')).equals(before)).toBe(true);
  });

  test('a same-second undo installs the backup chosen; the safety copy is a new file and never overwrites it (round 3)', () => {
    // The previous restore's safety copy, made this second under the old name format, is the backup chosen: the old
    // fallback overwrote it with the live database, then installed that. Several reruns would differ only in timing.
    const b = backupWith('restore-undo', db => db.exec(
      "INSERT INTO state_entries (entry_id, type, content, actor_type) VALUES ('undo:chosen', 'observation', 'chosen', 'agent')"));
    const backups = join(b.project, '.state', 'backups');
    const chosen = `sams-pre-restore-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}.db`;
    // A copy, not a rename: initializeProjectDatabase's cached statements keep the original open on Windows.
    writeFileSync(join(backups, chosen), readFileSync(join(backups, b.file)));
    const chosenBytes = readFileSync(join(backups, chosen));
    const restore = run(b.project, ['--backup', chosen, '--confirm-closed']); // with its safety copy
    expect(restore.err).toBe('');
    expect(restore.code).toBe(0);
    const has = (path: string) => { const db = new Database(path, { readonly: true });
      try { return !!db.query("SELECT 1 FROM state_entries WHERE entry_id = 'undo:chosen'").get(); } finally { db.close(); } };
    expect(has(join(b.project, '.state', 'sams.db'))).toBe(true); // what was chosen is what was installed
    expect(readFileSync(join(backups, chosen)).equals(chosenBytes)).toBe(true);
    // Confusable negative: the safety copy exists, under a name of its own, and holds the database it replaced.
    const safety = readdirSync(backups).filter(name => name.startsWith('sams-pre-restore-') && name !== chosen
      && name.endsWith('.db'));
    expect(safety).toHaveLength(1);
    expect(has(join(backups, safety[0]!))).toBe(false);
    expect(readdirSync(join(b.project, '.state')).filter(name => name.endsWith('.restore'))).toEqual([]);
  });

  describe('a federation backup is checked by startup admission\'s rule (round 3)', () => {
    function workspace(label: string, extra: string | null) {
      const root = createIsolatedTestDir(label);
      const live = makeProbeDb(join(root, '.sams', 'federation.db'), 'delete', ['live'], 'federation');
      const name = 'federation-backup-20261120.db';
      const file = makeProbeDb(join(root, '.sams', 'backups', name), 'delete', ['restored'], 'federation');
      if (extra) { const db = new Database(file); db.exec(extra); db.close(); }
      return { root, live, name };
    }
    const fed = (w: { root: string; name: string }, mode: string[]) => {
      const r = Bun.spawnSync([process.execPath, '--no-env-file', SCRIPT, '--federation', '--federation-root', w.root, ...mode],
        { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };

    test('a newer-shaped one (a table or a column this build does not make) is refused, the live one left as it was', () => {
      for (const [label, extra] of [['table', 'CREATE TABLE later_feature (x TEXT)'],
        ['column', 'ALTER TABLE projects ADD COLUMN later_column TEXT']] as const) {
        const w = workspace(`restore-fed-${label}`, extra);
        const before = readFileSync(w.live);
        const verify = fed(w, ['--verify', w.name]);
        expect(verify.code).toBe(1);
        expect(verify.err).toContain('SAMS would refuse it at startup');
        const restore = fed(w, ['--backup', w.name, '--confirm-closed', '--no-safety-copy']);
        expect(restore.code).toBe(1);
        expect(restore.err).toContain('SAMS would refuse it at startup');
        expect(readFileSync(w.live).equals(before)).toBe(true);
      }
    });

    test('confusable negative: one of exactly this build\'s shape restores, and startup admission then admits it', () => {
      const w = workspace('restore-fed-current', null);
      const restore = fed(w, ['--backup', w.name, '--confirm-closed', '--no-safety-copy']);
      expect(restore.err).toBe('');
      expect(restore.code).toBe(0);
      expect(() => admitDatabase(w.live, true)).not.toThrow();
    });
  });

  for (const [label, edit, expected] of [
    ['newer', (db: Database) => db.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(tip + 1, 'later'), 'not defined by this SAMS build'],
    ['foreign', (db: Database) => db.exec("UPDATE schema_migrations SET name = 'cp999_other' WHERE version = 11"), "stamped 'cp999_other'"],
    ['skipped', (db: Database) => db.exec('DELETE FROM schema_migrations WHERE version = 11'), 'missing below'],
    ['unstamped', (db: Database) => db.exec('DELETE FROM schema_migrations'), 'has no migration stamps'],
  ] as const) {
    test(`a ${label} stamp is refused by --verify and by --backup, and the live database is left as it was`, () => {
      const b = backupWith(`restore-${label}`, edit);
      const live = join(b.project, '.state', 'sams.db');
      const before = readFileSync(live);
      const verify = run(b.project, ['--verify', b.file]);
      expect(verify.code).toBe(1);
      expect(verify.err).toContain(expected);
      // --confirm-closed and --no-safety-copy, as in the control above: only the stamp check can refuse.
      const restore = run(b.project, ['--backup', b.file, '--confirm-closed', '--no-safety-copy']);
      expect(restore.code).toBe(1);
      expect(restore.err).toContain('Refused: this SAMS build could not open this backup once restored');
      expect(restore.err).toContain(expected);
      expect(readFileSync(live).equals(before)).toBe(true);
      expect(readdirSync(join(b.project, '.state')).filter(name => name.includes('safety') || name.endsWith('.restore'))).toEqual([]);
    });
  }
});
