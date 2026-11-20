/**
 * Release item D, design review K-01 and K-12: backup rotation by when each backup was made, never the file just
 * written; per-project folders under a shared backup_path; restore-backup.ts finding them.
 *
 * Before: names were `sams-backup-<session index>-<date>` and rotation sorted them as text, so a resumed session
 * (which keeps its low index) wrote a backup that sorted first and was deleted straight after it was made; and every
 * project writing to one backup_path shared one folder, names and rotation.
 *
 * Author: Partner-Opus 2026-11-20 (ses_e051e197dffe), SAMS release item D.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { applySchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import {
  backupNamespace, enforceRotation, getDefaultBackupConfig, performBackup, resolveBackupDir, sortBackupNames,
  type BackupConfig,
} from '../../src/lifecycle/backup.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const SCRIPT = resolve(import.meta.dir, '../../scripts/restore-backup.ts');
const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* keep the test's failure */ } } });

function tempRoot(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sams-k-${label}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A project database with one entry and a pending change, under `<root>/.state/sams.db`. */
function project(root: string, uuid: string | null): { db: Database; vec: boolean } {
  mkdirSync(join(root, '.state'), { recursive: true });
  const db = new Database(join(root, '.state', 'sams.db'));
  cleanups.push(() => db.close());
  db.exec('PRAGMA journal_mode = WAL');
  applySchema(db);
  let vec = false;
  try { vec = loadExtensions(db).vecLoaded; } catch { /* vec0 not available */ }
  const meta = db.prepare("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))");
  for (const [key, value] of [['project_id', basename(root)], ['backup_change_counter', '0'], ['backup_count', '0'],
    ...(uuid ? [['project_uuid', uuid]] : [])]) meta.run(key, value);
  db.prepare(`INSERT INTO state_entries (entry_id, type, title, content, section, epistemic_status, confidence,
    actor_type, actor_id, created_session_index, access_count, retrieval_strength, negative_feedback_count, created_at,
    modified_at, embedding_status) VALUES ('p:1', 'observation', 'An entry', 'Something to back up', 'test', 'asserted',
    0.8, 'agent', 'test', 1, 0, 1.0, 0, datetime('now'), datetime('now'), 'pending')`).run();
  return { db, vec };
}

function changed(db: Database): void {
  db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'backup_change_counter'");
}

const at = (day: number, hour = 12) => () => Date.UTC(2026, 10, day, hour);

describe('backup order (K-01)', () => {
  test('names order by when each was made; legacy names by day then index, before current names of that day', () => {
    const names = [
      'sams-backup-20261104T090000000Z-s3-aaaaaa.db.br',
      'sams-backup-002173-20261014.db',
      'sams-premigration-20261104T080000Z-v22-v23.db.br',
      'sams-backup-002141-20261104.db',
      'sams-backup-001812-20261011.db.br',
      'sams-backup-000900-20261104.db',
      'notes.db',
    ];
    expect(sortBackupNames(names)).toEqual([
      'sams-backup-001812-20261011.db.br',
      'sams-backup-002173-20261014.db',
      'sams-backup-000900-20261104.db',
      'sams-backup-002141-20261104.db',
      'sams-premigration-20261104T080000Z-v22-v23.db.br',
      'sams-backup-20261104T090000000Z-s3-aaaaaa.db.br',
    ]);
  });

  test('a resumed session\'s low-index backup is kept; the oldest goes', async () => {
    const root = tempRoot('resumed');
    const { db, vec } = project(root, null);
    const backups = join(root, '.state', 'backups');
    mkdirSync(backups, { recursive: true });
    // Ten earlier backups from higher session indexes, one a day from November 1.
    const earlier = Array.from({ length: 10 }, (_, i) =>
      `sams-backup-${String(100 + i).padStart(6, '0')}-202611${String(i + 1).padStart(2, '0')}.db`);
    for (const name of earlier) writeFileSync(join(backups, name), '');
    changed(db);
    // A session that began long ago and resumes keeps its low index.
    const result = await performBackup(db, 3, getDefaultBackupConfig(), root, vec, false, { now: at(20) });
    expect(result).not.toBeNull();
    expect(existsSync(result!.path)).toBe(true);
    expect(readdirSync(backups).sort()).toEqual([...earlier.slice(1), basename(result!.path)].sort());
  });

  test('rotation never deletes the file just written, even when it would sort oldest', async () => {
    const dir = tempRoot('just-written');
    const names = ['sams-backup-20261101T000000000Z-s1-aaaaaa.db', 'sams-backup-20261102T000000000Z-s2-bbbbbb.db',
      'sams-backup-20261103T000000000Z-s3-cccccc.db'];
    for (const name of names) writeFileSync(join(dir, name), '');
    expect(await enforceRotation(dir, 2, names[0])).toEqual([]);
    expect(await enforceRotation(dir, 2)).toEqual([names[0]]);
    expect(readdirSync(dir).sort()).toEqual(names.slice(1));
  });

  test('two backups in the same millisecond get different names', async () => {
    const root = tempRoot('same-ms');
    const { db, vec } = project(root, null);
    const config: BackupConfig = { ...getDefaultBackupConfig(), maxCount: 10 };
    changed(db);
    const first = await performBackup(db, 7, config, root, vec, true, { now: at(20) });
    changed(db);
    const second = await performBackup(db, 8, config, root, vec, true, { now: at(20) });
    expect(first!.path).not.toBe(second!.path);
    expect(existsSync(first!.path) && existsSync(second!.path)).toBe(true);
  });
});

describe('a shared backup_path (K-12)', () => {
  test('each project gets its own folder; one project\'s rotation leaves the other\'s backups', async () => {
    const shared = tempRoot('shared');
    const config: BackupConfig = { ...getDefaultBackupConfig(), backupPath: shared, maxCount: 2 };
    const a = { root: tempRoot('a'), uuid: '11111111-1111-4111-8111-111111111111' };
    const b = { root: tempRoot('b'), uuid: '22222222-2222-4222-8222-222222222222' };
    const made: Record<string, string[]> = {};
    for (const p of [a, b]) {
      const { db, vec } = project(p.root, p.uuid);
      made[p.uuid] = [];
      // The same session indexes and the same times in both projects: before, these names collided.
      for (const day of [1, 2, 3]) {
        changed(db);
        const result = await performBackup(db, day, config, p.root, vec, true, { now: at(day) });
        made[p.uuid].push(result!.path);
      }
    }
    expect(readdirSync(shared).sort()).toEqual([a.uuid, b.uuid]);
    for (const p of [a, b]) {
      const folder = join(shared, p.uuid);
      expect(made[p.uuid].every(path => dirname(path) === folder)).toBe(true);
      expect(readdirSync(folder).sort()).toEqual(made[p.uuid].slice(1).map(path => basename(path)).sort());
    }
  });

  test('a project without a UUID is named by its root; the default folder is unchanged', () => {
    const config = { ...getDefaultBackupConfig(), backupPath: '/shared' };
    expect(backupNamespace('/work/one')).toMatch(/^project-[0-9a-f]{16}$/);
    expect(backupNamespace('/work/one')).not.toBe(backupNamespace('/work/two'));
    expect(resolveBackupDir(config, '/work/one', 'not a uuid!')).toBe(join('/shared', backupNamespace('/work/one')));
    expect(resolveBackupDir(getDefaultBackupConfig(), '/work/one', 'ignored-uuid'))
      .toBe(join('/work/one', '.state', 'backups'));
  });
});

describe('restore-backup.ts finds the backups SAMS wrote (K-12)', () => {
  function list(root: string, extra: string[] = []): string {
    const result = Bun.spawnSync([process.execPath, SCRIPT, '--project', root, '--list', ...extra], {
      cwd: root, env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  }

  test('a configured backup_path is followed to this project\'s folder; --backup-dir overrides it', async () => {
    const root = tempRoot('restore');
    const shared = tempRoot('restore-shared');
    const uuid = '33333333-3333-4333-8333-333333333333';
    const { db, vec } = project(root, uuid);
    writeFileSync(join(root, 'sams.json'), JSON.stringify({ backup_path: shared }));
    changed(db);
    const made = await performBackup(db, 5, { ...getDefaultBackupConfig(), backupPath: shared }, root, vec, true,
      { now: at(4) });
    db.close();
    const out = list(root);
    expect(out).toContain(`Backup folder: ${join(shared, uuid)}`);
    expect(out).toContain(basename(made!.path));

    const elsewhere = tempRoot('restore-elsewhere');
    writeFileSync(join(elsewhere, 'sams-backup-20261105T000000000Z-s9-zzzzzz.db'), '');
    const overridden = list(root, ['--backup-dir', elsewhere]);
    expect(overridden).toContain(`Backup folder: ${elsewhere} (from --backup-dir)`);
    expect(overridden).toContain('sams-backup-20261105T000000000Z-s9-zzzzzz.db');
    expect(overridden).not.toContain(basename(made!.path));
  });

  test('the listing is oldest first by when each was made', () => {
    const root = tempRoot('restore-order');
    const backups = join(root, '.state', 'backups');
    mkdirSync(backups, { recursive: true });
    const names = ['sams-backup-002173-20261014.db', 'sams-backup-002141-20261104.db',
      'sams-backup-20261105T000000000Z-s3-aaaaaa.db'];
    for (const name of [...names].reverse()) writeFileSync(join(backups, name), '');
    const out = list(root);
    const positions = names.map(name => out.indexOf(name));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
  });
});
