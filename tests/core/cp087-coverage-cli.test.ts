/**
 * CP-stm-087 BD5 through the real script (spawned): terminal-stamp requirement, bounded drain outcomes, read-only verify,
 * busy deferral, intent flips, reinstall/uninstall, and the oracle catching an undetectable-by-guard stale row (f'3).
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:55-05:00
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initializeProjectDatabase, getMigrationManifest } from '../../src/core/migrations.js';
import { SEARCH_COVERAGE_TRIGGERS, uninstallSearchCoverage } from '../../src/core/search-coverage-schema.js';

const SCRIPT = resolve(import.meta.dir, '../../scripts/apply-migrations.ts');
const HEAD = getMigrationManifest().at(-1)!.version;
const UUID = 'c0870000-0000-4000-8000-0000000000c5';
let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'cp087-cli-')); });
afterEach(() => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* supervisor cleanup */ } });

function makeDb(rows: number): string {
  const path = join(tmp, `sams-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(path, { create: true });
  db.exec('PRAGMA journal_mode = WAL');
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_id', 'cp087-cli'), ('project_uuid', ?)").run(UUID);
  const ins = db.prepare(`INSERT INTO state_entries (entry_id, type, title, content, section, actor_type, confidence, epistemic_status, injection_priority,
    storage_strength, retrieval_strength, access_count, access_utility_sum, negative_feedback_count, created_at, modified_at)
    VALUES (?, 'observation', ?, ?, 's', 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 1, 1, 0, 0, 0, datetime('now'), datetime('now'))`);
  for (let i = 0; i < rows; i++) ins.run(`${UUID}:${i + 1}`, `title ${i}`, `content word${i} shared`);
  db.close();
  return path;
}
function cli(path: string, action: string[], before = HEAD) {
  const r = spawnSync(process.execPath, ['run', SCRIPT, '--database', path, '--expected-project-id', 'cp087-cli', '--expected-before-version', String(before),
    '--expected-project-uuid', UUID, ...action], { encoding: 'utf8' });
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const outcome = /result: (\w+)/.exec(text)?.[1] ?? null;
  const json = /^\s+(\{.*\})\s*$/m.exec(text)?.[1];
  return { status: r.status, outcome, report: json ? JSON.parse(json) : null, text };
}
const pendingRows = (path: string) => { const db = new Database(path, { readonly: true }); try { return db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_cov_dirty').get()!.n; } finally { db.close(); } };

describe('CP-087 word-match-index CLI (BD5)', () => {
  test('bounded build: PARTIAL then COMPLETE; verify is NOT_READY while pending and READY after, with no write of its own', () => {
    const path = makeDb(5);
    let r = cli(path, ['--build-search-coverage', '--max-rows', '2']);
    expect([r.status, r.outcome, r.report?.processed, r.report?.remaining]).toEqual([1, 'PARTIAL', 2, 3]);
    r = cli(path, ['--verify-search-coverage']);
    expect([r.status, r.outcome, r.report?.pending, r.report?.clean_rows_checked, r.report?.mismatched_rows]).toEqual([1, 'NOT_READY', 3, 2, 0]);
    r = cli(path, ['--build-search-coverage']);
    expect([r.status, r.outcome, r.report?.remaining]).toEqual([0, 'COMPLETE', 0]);
    const mtime = statSync(path).mtimeMs;
    r = cli(path, ['--verify-search-coverage']);
    expect([r.status, r.outcome, r.report?.clean_rows_checked]).toEqual([0, 'READY', 5]);
    expect(statSync(path).mtimeMs).toBe(mtime);
  });

  test('refusals: a pending migration, a bad --max-rows, two actions, --max-rows without build', () => {
    const path = makeDb(1);
    const db = new Database(path);
    db.exec('BEGIN'); uninstallSearchCoverage(db); db.exec('DROP TABLE search_cov_state'); db.query('DELETE FROM schema_migrations WHERE version = ?').run(HEAD); db.exec('COMMIT');
    db.close();
    let r = cli(path, ['--build-search-coverage'], HEAD - 1);
    expect(r.status).toBe(1);
    expect(r.text).toContain('require no pending migration');
    const after = new Database(path, { readonly: true });
    expect(after.query<{ v: number }, []>('SELECT MAX(version) AS v FROM schema_migrations').get()!.v).toBe(HEAD - 1); // nothing migrated implicitly
    after.close();
    const fresh = makeDb(1);
    for (const args of [['--build-search-coverage', '--max-rows', '0'], ['--build-search-coverage', '--verify-search-coverage'], ['--verify-search-coverage', '--max-rows', '5']]) {
      r = cli(fresh, args);
      expect(r.status).toBe(1);
      expect(r.text).toContain('FAIL');
    }
  });

  test('busy: another writer holds the lock, so the build makes one short attempt and reports DEFERRED with nothing committed', () => {
    const path = makeDb(3);
    const holder = new Database(path);
    holder.exec('BEGIN IMMEDIATE');
    try {
      const r = cli(path, ['--build-search-coverage']);
      expect([r.status, r.outcome, r.report?.reason, r.report?.processed]).toEqual([1, 'DEFERRED', 'busy', 0]);
    } finally { holder.exec('ROLLBACK'); holder.close(); }
    expect(pendingRows(path)).toBe(3);
  });

  test('intent flips, uninstall and reinstall; a disabled index refuses the build and stays disabled across reinstall', () => {
    const path = makeDb(2);
    expect(cli(path, ['--disable-search-coverage']).outcome).toBe('APPLIED');
    expect(cli(path, ['--build-search-coverage'])).toMatchObject({ status: 1, outcome: 'REFUSED' });
    const re = cli(path, ['--reinstall-search-coverage']);
    expect([re.outcome, re.report?.rows_marked_pending]).toEqual(['APPLIED', 2]);
    expect(cli(path, ['--build-search-coverage']).outcome).toBe('REFUSED');
    expect(cli(path, ['--reactivate-search-coverage']).outcome).toBe('APPLIED');
    expect(cli(path, ['--build-search-coverage']).outcome).toBe('COMPLETE');
    expect(cli(path, ['--uninstall-search-coverage']).outcome).toBe('APPLIED');
    expect(cli(path, ['--verify-search-coverage'])).toMatchObject({ status: 1, outcome: 'REFUSED' });
    expect(cli(path, ['--build-search-coverage'])).toMatchObject({ status: 1, outcome: 'CONFLICT' });
    expect(cli(path, ['--reinstall-search-coverage']).outcome).toBe('APPLIED');
    expect(cli(path, ['--build-search-coverage']).outcome).toBe('COMPLETE');
    expect(cli(path, ['--verify-search-coverage']).outcome).toBe('READY');
  });

  test("f'3 through the CLI: an edit made while the hook was absent is invisible to the guard and caught as MISMATCH by verify", () => {
    const path = makeDb(2);
    expect(cli(path, ['--build-search-coverage']).outcome).toBe('COMPLETE');
    const db = new Database(path);
    db.exec('DROP TRIGGER search_cov_mark_update');
    db.exec(`UPDATE state_entries SET content = 'entirely different words' WHERE entry_id = '${UUID}:1'`);
    db.exec(SEARCH_COVERAGE_TRIGGERS.search_cov_mark_update);
    db.close();
    const r = cli(path, ['--verify-search-coverage']);
    expect([r.status, r.outcome, r.report?.mismatched_rows]).toEqual([1, 'MISMATCH', 1]);
  });
});
