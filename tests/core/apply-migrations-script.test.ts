/**
 * CP-068 C-23 / T-22 — the thin internal offline migration entrypoint.
 *
 * Spawn-based by design: `scripts/apply-migrations.ts` is a top-level script that parses
 * argv and calls process.exit, so it is exercised as a real subprocess rather than
 * imported. That is also what T-22 actually needs to observe — exit codes, refusal
 * BEFORE mutation, and what the script reports about a run.
 *
 * The decisive case is (1): a missing path must be REFUSED with no file created. That is
 * the empirical guard against `openDatabase`'s `{ create: true }`, which would silently
 * create an empty database at a path that vanished between check and open.
 *
 * COVERAGE NOTE (reported to the caller): the CP asks for an injected failure at EACH
 * v6→CP-068 boundary of a genuine v5 catch-up. A v5-origin catch-up cannot be built from
 * fixtures — `applySchema` produces the CURRENT schema, and only `session_agents` has
 * pinned historical DDL (DD-12), so migrations v6–v10 would fail against it for reasons
 * unrelated to the behavior under test. What IS tested here is the residual failure T-22
 * names: that a failed run reports truthfully what committed and the DB-derived current
 * version, so an operator is not sent to the wrong resume version. Real multi-version
 * catch-up is exercised by G-04 on a real v5 Dev Registry copy, which is where the CP
 * itself places it.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { substituteHistoricalSessionAgents } from '../fixtures/historical-schema.js';
import { CP068_MIGRATION_VERSION, getMigrationManifest } from '../../src/core/migrations.js';

const SCRIPT = resolve(import.meta.dir, '../../scripts/apply-migrations.ts');
const PRE_CP068 = CP068_MIGRATION_VERSION - 1;

/**
 * The highest version the shipped manifest declares.
 *
 * CP-068 was the manifest head when these arms were written, so its version doubled as "the
 * version a fully-migrated database ends on". CP-063 pass 3 added migration 12, and the two
 * meanings came apart: running from PRE_CP068 now applies [11, 12] and lands on 12.
 *
 * Terminal expectations are expressed against the head so the arms track the manifest instead
 * of pinning whichever CP happened to be last. Assertions that are genuinely ABOUT CP-068's
 * own stamp keep using CP068_MIGRATION_VERSION — the distinction is the point.
 */
const MANIFEST_HEAD = getMigrationManifest().at(-1)?.version ?? CP068_MIGRATION_VERSION;
const PROJECT_ID = 'cp068-t22-project';

let tmp: string;

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['run', SCRIPT, ...args], { encoding: 'utf8' });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Assert a successful run, surfacing the subprocess output when it is not. */
function expectOk(r: { status: number; stdout: string; stderr: string }): void {
  if (r.status !== 0) {
    throw new Error(
      `expected exit 0, got ${r.status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`,
    );
  }
}

/**
 * A file-backed pre-CP-068 database stamped through the immediate predecessor.
 * Left at the SQLite default journal_mode so that "did any write-affecting pragma run?"
 * is directly observable: applyConnectionPragmas would switch it to wal.
 */
function makeDb(opts: { uuid?: string | null; projectId?: string; stampTo?: number } = {}): string {
  const path = join(tmp, `sams-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(path, { create: true });
  applySchema(db);
  substituteHistoricalSessionAgents(db);
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT`);

  const manifest = getMigrationManifest();
  const stampTo = opts.stampTo ?? PRE_CP068;
  for (const m of manifest) {
    if (m.version > stampTo) break;
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)')
      .run(m.version, m.name);
  }

  db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_id', ?)")
    .run(opts.projectId ?? PROJECT_ID);
  if (opts.uuid !== null && opts.uuid !== undefined) {
    db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', ?)")
      .run(opts.uuid);
  }
  db.close();
  return path;
}

function journalMode(path: string): string {
  const db = new Database(path, { readonly: true });
  const mode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode ?? '';
  db.close();
  return mode.toLowerCase();
}

function stamps(path: string): { version: number; name: string }[] {
  const db = new Database(path, { readonly: true });
  const rows = db.query<{ version: number; name: string }, []>(
    'SELECT version, name FROM schema_migrations ORDER BY version ASC',
  ).all();
  db.close();
  return rows;
}

const uuidAbsent = ['--expect-project-uuid-absent'];

describe('CP-068 C-23 — offline migration entrypoint (T-22)', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cp068-t22-'));
  });
  afterEach(() => {
    // Windows can briefly hold the spawned subprocess's SQLite WAL/SHM handles after
    // exit. Failing to remove a temp directory is not a failure of the behavior under
    // test; the supervisor's run root is disposed separately.
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best-effort temp cleanup */
    }
  });

  // ─── (1) missing path → refused, and NO FILE CREATED ──────

  test('T-22(1): a missing --database is refused and no file is created', () => {
    const missing = join(tmp, 'does-not-exist.db');
    const r = run([
      '--database', missing,
      '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068),
      ...uuidAbsent,
    ]);

    expect(r.status).not.toBe(0);
    // The decisive guard against { create: true }.
    expect(existsSync(missing)).toBe(false);
  });

  test('T-22(1): a relative --database is refused', () => {
    const r = run([
      '--database', 'relative/path.db',
      '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068),
      ...uuidAbsent,
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('absolute');
  });

  test('T-22: exactly one UUID expectation is required', () => {
    const db = makeDb();
    const neither = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068),
    ]);
    expect(neither.status).not.toBe(0);

    const both = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068),
      '--expected-project-uuid', 'u', '--expect-project-uuid-absent',
    ]);
    expect(both.status).not.toBe(0);
  });

  // ─── (2) identity / prefix mismatch → refused PRE-MUTATION ─

  test('T-22(2): a wrong project_id is refused before any pragma or migration', () => {
    const db = makeDb();
    const before = journalMode(db);

    const r = run([
      '--database', db,
      '--expected-project-id', 'some-other-project',
      '--expected-before-version', String(PRE_CP068),
      ...uuidAbsent,
    ]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('project_id mismatch');
    // No write-affecting pragma ran: journal_mode was never switched to wal.
    expect(journalMode(db)).toBe(before);
    expect(stamps(db).some(s => s.version === CP068_MIGRATION_VERSION)).toBe(false);
  });

  test('T-22(2): a UUID expectation mismatch is refused (value vs absence, both ways)', () => {
    const withUuid = makeDb({ uuid: 'uuid-aaa' });
    const rAbsent = run([
      '--database', withUuid, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068), ...uuidAbsent,
    ]);
    expect(rAbsent.status).not.toBe(0);
    expect(rAbsent.stderr).toContain('project_uuid');

    const noUuid = makeDb({ uuid: null });
    const rValue = run([
      '--database', noUuid, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068),
      '--expected-project-uuid', 'uuid-aaa',
    ]);
    expect(rValue.status).not.toBe(0);
    expect(rValue.stderr).toContain('project_uuid');
  });

  test('T-22(2): a divergent stamp prefix is refused', () => {
    const db = makeDb();
    // Rewrite one stamp name so the prefix no longer matches the source manifest.
    const h = new Database(db);
    h.exec("UPDATE schema_migrations SET name = 'not_the_real_name' WHERE version = 3");
    h.close();
    const before = journalMode(db);

    const r = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068), ...uuidAbsent,
    ]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('stamp prefix diverges');
    expect(journalMode(db)).toBe(before);
  });

  test('T-22(2): an expected-before-version mismatch is refused', () => {
    const db = makeDb();
    const r = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', '3', ...uuidAbsent,
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('expected-before-version mismatch');
    expect(stamps(db).some(s => s.version === CP068_MIGRATION_VERSION)).toBe(false);
  });

  test('T-22(2): a database missing schema_migrations is refused, not initialized', () => {
    const path = join(tmp, 'bare.db');
    const db = new Database(path, { create: true });
    db.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT INTO project_meta (key, value) VALUES ('project_id', ?)").run(PROJECT_ID);
    db.close();

    const r = run([
      '--database', path, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', '0', ...uuidAbsent,
    ]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('schema_migrations');
    // initializeProjectDatabase is never called on this path.
    const h = new Database(path, { readonly: true });
    const has = h.query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
    ).get()?.n ?? 0;
    h.close();
    expect(has).toBe(0);
  });

  // ─── (3) valid predecessor → applies ──────────────────────

  test('T-22(3): a valid immediate predecessor applies and reports the ordered versions', () => {
    const db = makeDb();
    const r = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068), ...uuidAbsent,
    ]);

    expectOk(r);
    expect(r.stdout).toContain('result: applied');
    // The ordered versions are every migration from the predecessor to the manifest head —
    // [11] when CP-068 was last, [11, 12] now. Built from the manifest so the arm keeps
    // asserting the FULL ordered list rather than being relaxed to a substring of it.
    const ordered = getMigrationManifest()
      .map(m => m.version)
      .filter(v => v > PRE_CP068);
    expect(r.stdout).toContain(`[${ordered.join(', ')}]`);
    expect(r.stdout).toContain(`current version (from database): ${MANIFEST_HEAD}`);

    const s = stamps(db);
    expect(s.some(x => x.version === CP068_MIGRATION_VERSION)).toBe(true);
    // Reported version matches the actual stamps.
    expect(Math.max(...s.map(x => x.version))).toBe(MANIFEST_HEAD);
  });

  test('T-22(3): it works with a UUID present as well as absent', () => {
    const db = makeDb({ uuid: 'uuid-bbb' });
    const r = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068),
      '--expected-project-uuid', 'uuid-bbb',
    ]);
    expectOk(r);
    expect(r.stdout).toContain('result: applied');
  });

  // ─── (4) already current → clean noop ─────────────────────

  test('T-22(4): an already-current database is a clean noop', () => {
    const db = makeDb();
    const first = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068), ...uuidAbsent,
    ]);
    expectOk(first);
    // Release item D, round 9: a database upgraded without a project UUID is given one before its backup, so its
    // pre-migration backup is tied to it; the second run expects that UUID.
    const given = /project UUID given \(it had none\): (\S+)/.exec(first.stdout)?.[1];
    expect(given).toBeDefined();
    const check = new Database(db, { readonly: true });
    try {
      expect(check.query("SELECT value FROM project_meta WHERE key = 'project_uuid'").get()).toEqual({ value: given });
    } finally { check.close(); }

    // The first run left the database at the manifest head, so THAT is the expected
    // before-version for a second run - not CP-068's version, which is no longer terminal.
    const second = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(MANIFEST_HEAD), '--expected-project-uuid', given!,
    ]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('result: noop');
    expect(second.stdout).toContain(`current version (from database): ${MANIFEST_HEAD}`);

    // Exactly one CP-068 stamp — no re-application.
    expect(stamps(db).filter(x => x.version === CP068_MIGRATION_VERSION)).toHaveLength(1);
  });

  // ─── (5) injected failure → truthful reporting ────────────

  test('T-22(5): an injected migration failure exits nonzero, leaves no stamp, and reports truthfully', () => {
    const db = makeDb();
    // Inject a failure INSIDE the CP-068 migration: an unexpected trigger on
    // session_agents drives the exact classifier's topology guard to CONFLICT.
    const h = new Database(db);
    h.exec(`CREATE TRIGGER cp068_injected_conflict AFTER INSERT ON session_agents
            BEGIN SELECT 1; END`);
    h.close();

    const r = run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068), ...uuidAbsent,
    ]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('result: fail');
    // The failing migration leaves NO stamp.
    const s = stamps(db);
    expect(s.some(x => x.version === CP068_MIGRATION_VERSION)).toBe(false);
    // Nothing committed during this invocation, and the reported current version is
    // DB-derived — an operator resuming from it would be resuming from the truth.
    expect(r.stderr).toContain('committed this invocation: []');
    expect(r.stderr).toContain(`current version (from database): ${PRE_CP068}`);
    expect(Math.max(...s.map(x => x.version))).toBe(PRE_CP068);
    // The surviving stamp set is still a coherent source-matching prefix.
    const manifest = getMigrationManifest();
    for (let i = 0; i < s.length; i++) {
      expect(s[i]!.version).toBe(manifest[i]!.version);
      expect(s[i]!.name).toBe(manifest[i]!.name);
    }
  });

  test('T-22(5): the injected-failure run leaves the table logically unchanged', () => {
    const db = makeDb();
    const h = new Database(db);
    h.exec(`CREATE TRIGGER cp068_injected_conflict2 AFTER INSERT ON session_agents
            BEGIN SELECT 1; END`);
    h.prepare("INSERT OR IGNORE INTO sessions (id, started_at, last_activity_at) VALUES (?,?,?)")
      .run('ses-t22', '2026-01-01', '2026-01-01');
    h.prepare(`INSERT INTO session_agents (session_id, agent_id, agent_role, created_at)
               VALUES (?,?,?,?)`).run('ses-t22', 'partner-opus', 'principal-partner', '2026-01-01');
    h.close();

    run([
      '--database', db, '--expected-project-id', PROJECT_ID,
      '--expected-before-version', String(PRE_CP068), ...uuidAbsent,
    ]);

    const v = new Database(db, { readonly: true });
    const row = v.query<{ agent_role: string | null }, []>(
      'SELECT agent_role FROM session_agents',
    ).get();
    v.close();
    // Rolled back before COMMIT: the legacy value is still there, unmapped.
    expect(row?.agent_role).toBe('principal-partner');
  });
});
