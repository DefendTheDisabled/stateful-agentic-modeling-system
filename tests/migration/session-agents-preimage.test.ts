/**
 * CP-068 C-24 / T-23 — logical preimage exporter.
 *
 * Spawn-based: `scripts/export-session-agents-preimage.ts` is a top-level script.
 *
 * The destination guard is exercised against REAL git repositories created in temp, not a
 * simulation, because the guard's whole job is to agree with actual `git check-ignore` and
 * `git ls-files` behavior. The Dev Registry case — a `.state` directory whose contents are
 * TRACKED — is the one that motivated Rev 12's correction, so it is tested literally.
 *
 * The reconstruction case is the gate that matters most: an artifact that cannot rebuild
 * the table and its dependent objects exactly is not a recovery substrate at all.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { substituteHistoricalSessionAgents } from '../fixtures/historical-schema.js';

const SCRIPT = resolve(import.meta.dir, '../../scripts/export-session-agents-preimage.ts');

let tmp: string;

function run(
  args: string[],
  env?: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['--no-env-file', 'run', SCRIPT, ...args], {
    encoding: 'utf8',
    ...(env ? { env } : {}),
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * The same environment, with `git` made un-invokable.
 *
 * `process.execPath` is absolute so Bun still launches; the child simply cannot resolve
 * `git` on PATH. This reproduces the F-1 condition — a guard that cannot evaluate its
 * condition — without needing to uninstall anything.
 */
function envWithoutGit(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(e)) if (k.toUpperCase() === 'PATH') delete e[k];
  e.PATH = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  return e;
}

function git(args: string[], cwd: string): void {
  spawnSync('git', args, { cwd, encoding: 'utf8' });
}

/** A disposable database carrying a representative `session_agents` population. */
function makeSeededDb(): string {
  const path = join(tmp, `src-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(path, { create: true });
  applySchema(db);
  // Pre-CP-068 table so the legacy value is present in the preimage, as at cutover.
  substituteHistoricalSessionAgents(db);
  db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_id', ?)")
    .run('cp068-t23-project');

  const rows: [string, string, string | null, string | null, string | null, string | null, string | null, string][] = [
    ['ses-a', 'partner-opus', 'principal-partner', 'review', 'Reviewed the thing', 'excellent', 'Notes with , comma and "quote"', '2026-06-01 10:00:00'],
    ['ses-a', 'associate-gemini', 'associate', 'audit', null, 'good', null, '2026-06-01 11:00:00'],
    ['ses-b', 'state-manager', null, 'persist', 'NULL role row', null, null, '2026-06-02 09:00:00'],
    ['ses-b', 'partner-gpt', 'principal-partner', 'design', 'Unicode — em dash, ünïcode', 'excellent', 'Line1\nLine2', '2026-06-02 12:00:00'],
  ];
  for (const [ses] of rows) {
    db.prepare('INSERT OR IGNORE INTO sessions (id, started_at, last_activity_at) VALUES (?,?,?)')
      .run(ses, '2026-06-01', '2026-06-02');
  }
  for (const r of rows) {
    db.prepare(
      `INSERT INTO session_agents
         (session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(...r);
  }
  db.close();
  return path;
}

function artifactIn(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).find(n => n.endsWith('.json') && !n.endsWith('.partial'));
  return f ? join(dir, f) : null;
}

function partialIn(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).find(n => n.endsWith('.partial'));
  return f ? join(dir, f) : null;
}

describe('CP-068 C-24 — session_agents preimage exporter (T-23)', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cp068-t23-'));
  });
  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best-effort temp cleanup */
    }
  });

  // ─── Destination guard ────────────────────────────────────

  test('T-23 guard: refuses an Artifacts_Agents destination', () => {
    const db = makeSeededDb();
    const dest = join(tmp, 'proj', 'Artifacts_Agents', 'preimages');
    const r = run(['--database', db, '--destination', dest]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Artifacts_Agents');
    expect(artifactIn(dest)).toBeNull();
  });

  test('T-23 guard: refuses a TRACKED .state destination (the Dev Registry case)', () => {
    const db = makeSeededDb();
    const repo = join(tmp, 'dev-registry');
    mkdirSync(join(repo, '.state'), { recursive: true });
    git(['init'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 'T'], repo);
    // The Dev Registry TRACKS .state/sams.db — that is exactly why its .state is refused.
    writeFileSync(join(repo, '.state', 'sams.db'), 'placeholder');
    git(['add', '-A'], repo);
    git(['commit', '-m', 'track .state'], repo);

    const dest = join(repo, '.state', 'migration-preimages');
    const r = run(['--database', db, '--destination', dest]);

    expect(r.status).not.toBe(0);
    // Assert the SPECIFIC branch. An alternation over both refusal reasons passes
    // whichever guard fires and therefore cannot establish that this one works at all.
    expect(r.stderr).toContain('contains tracked files');
    expect(artifactIn(dest)).toBeNull();
  });

  test('T-23 guard (F-1): REFUSES when git cannot be invoked, rather than assuming outside-Git', () => {
    const db = makeSeededDb();
    // A real repo, with an unignored in-worktree destination: git-present behaviour is to
    // refuse. The guard must reach the same verdict when it cannot consult git at all.
    const repo = join(tmp, 'f1-repo');
    mkdirSync(repo, { recursive: true });
    git(['init'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 'T'], repo);
    const dest = join(repo, 'preimages');

    const withGit = run(['--database', db, '--destination', dest]);
    expect(withGit.status).not.toBe(0);
    expect(artifactIn(dest)).toBeNull();

    const withoutGit = run(['--database', db, '--destination', dest], envWithoutGit());
    expect(withoutGit.status).not.toBe(0);
    expect(withoutGit.stderr).toContain('cannot evaluate the destination guard');
    // The decisive assertion: no artifact, and no destination directory, was created.
    expect(artifactIn(dest)).toBeNull();
    expect(existsSync(dest)).toBe(false);
  });

  test('T-23 guard (F-2): refuses a force-tracked .state even when the path is gitignored', () => {
    const db = makeSeededDb();
    const repo = join(tmp, 'f2-repo');
    mkdirSync(join(repo, '.state'), { recursive: true });
    git(['init'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 'T'], repo);
    // Ignored AND force-tracked: check-ignore alone says "ignored, fine", so only a
    // tracked-file test scoped to the nearest EXISTING ancestor catches this.
    writeFileSync(join(repo, '.gitignore'), '.state/\n');
    writeFileSync(join(repo, '.state', 'sams.db'), 'placeholder');
    git(['add', '-f', '.state/sams.db'], repo);
    git(['add', '.gitignore'], repo);
    git(['commit', '-m', 'force-track .state/sams.db'], repo);

    const dest = join(repo, '.state', 'migration-preimages');
    const r = run(['--database', db, '--destination', dest]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('contains tracked files');
    expect(artifactIn(dest)).toBeNull();
  });

  test('T-23 guard: refuses an unignored in-worktree destination', () => {
    const db = makeSeededDb();
    const repo = join(tmp, 'plain-repo');
    mkdirSync(repo, { recursive: true });
    git(['init'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 'T'], repo);
    writeFileSync(join(repo, 'README.md'), '# repo');
    git(['add', '-A'], repo);
    git(['commit', '-m', 'init'], repo);

    const dest = join(repo, 'somewhere', 'preimages');
    const r = run(['--database', db, '--destination', dest]);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('NOT ignored');
    expect(artifactIn(dest)).toBeNull();
  });

  test('T-23 guard: ACCEPTS a Git-ignored .state destination', () => {
    const db = makeSeededDb();
    const repo = join(tmp, 'normal-project');
    mkdirSync(repo, { recursive: true });
    git(['init'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 'T'], repo);
    writeFileSync(join(repo, '.gitignore'), '.state/\n');
    git(['add', '-A'], repo);
    git(['commit', '-m', 'ignore state'], repo);

    const dest = join(repo, '.state', 'migration-preimages', 'cp-068', 'run-1');
    const r = run(['--database', db, '--destination', dest, '--run-id', 'run-1']);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Git-ignored path inside worktree');
    expect(artifactIn(dest)).not.toBeNull();
  });

  test('T-23 guard: ACCEPTS an operator-selected destination outside any Git worktree', () => {
    const db = makeSeededDb();
    const dest = join(tmp, 'outside-git', 'preimages');
    const r = run(['--database', db, '--destination', dest, '--run-id', 'run-out']);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('outside any Git worktree');
    expect(artifactIn(dest)).not.toBeNull();
  });

  // ─── Write protocol ───────────────────────────────────────

  test('T-23 protocol: a successful export leaves the final .json and NO .partial', () => {
    const db = makeSeededDb();
    const dest = join(tmp, 'ok', 'preimages');
    const r = run(['--database', db, '--destination', dest, '--run-id', 'ok-1']);

    expect(r.status).toBe(0);
    const final = artifactIn(dest)!;
    expect(final).not.toBeNull();
    expect(final.endsWith('session-agents-preimage.ok-1.json')).toBe(true);
    // Atomic rename: the .partial must not survive.
    expect(partialIn(dest)).toBeNull();
  });

  test('T-23 protocol: refuses to overwrite an existing final artifact', () => {
    const db = makeSeededDb();
    const dest = join(tmp, 'dup', 'preimages');

    // Recovery substrate is never clobbered: a run id that already has a final artifact
    // is refused outright rather than silently replaced.
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'session-agents-preimage.dup.json'), '{"not":"valid"}');

    const r = run(['--database', db, '--destination', dest, '--run-id', 'dup']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('refusing to overwrite');
    // The pre-existing file is untouched.
    expect(readFileSync(join(dest, 'session-agents-preimage.dup.json'), 'utf8')).toBe('{"not":"valid"}');
  });

  test('T-23 protocol: a stale .partial is never promoted to a final .json', () => {
    const db = makeSeededDb();
    const dest = join(tmp, 'stale', 'preimages');

    // A previous run left a truncated .partial under this run id. The exclusive-create
    // write refuses, so the stale bytes can never be renamed into a final artifact —
    // which is the property that keeps a partial from being mistaken for a valid one.
    mkdirSync(dest, { recursive: true });
    const stale = join(dest, 'session-agents-preimage.stale.json.partial');
    writeFileSync(stale, '{"truncated":');

    const r = run(['--database', db, '--destination', dest, '--run-id', 'stale']);
    expect(r.status).not.toBe(0);
    // No final artifact was produced from the stale partial.
    expect(existsSync(join(dest, 'session-agents-preimage.stale.json'))).toBe(false);
    expect(artifactIn(dest)).toBeNull();
  });

  test('T-23 protocol: no artifact is produced when the source database does not exist', () => {
    const dest = join(tmp, 'nodb', 'preimages');
    const r = run(['--database', join(tmp, 'missing.db'), '--destination', dest]);
    expect(r.status).not.toBe(0);
    expect(artifactIn(dest)).toBeNull();
  });

  // ─── Artifact contents ────────────────────────────────────

  test('T-23 contents: the artifact records identity, prefix, DDL, counts and topology', () => {
    const db = makeSeededDb();
    const dest = join(tmp, 'contents', 'preimages');
    expect(run(['--database', db, '--destination', dest, '--run-id', 'c1']).status).toBe(0);

    const a = JSON.parse(readFileSync(artifactIn(dest)!, 'utf8'));

    expect(a.format_version).toBe(1);
    expect(a.source.project_id).toBe('cp068-t23-project');
    expect(a.source.canonical_path).toBe(db);
    expect(a.source.project_uuid_present).toBe(false);
    expect(a.schema.session_agents_ddl).toContain('session_agents');
    expect(a.schema.view.name).toBe('agent_task_affinity');
    expect(typeof a.schema.view.sql).toBe('string');
    expect(Object.keys(a.schema.indexes)).toHaveLength(3);
    for (const sql of Object.values(a.schema.indexes)) expect(typeof sql).toBe('string');

    expect(a.counts.total_rows).toBe(4);
    expect(a.counts.null_role_rows).toBe(1);
    // Every row, every column, ordered by id.
    expect(a.rows).toHaveLength(4);
    expect(a.rows.map((r: any) => r.id)).toEqual([...a.rows.map((r: any) => r.id)].sort((x, y) => x - y));
    for (const r of a.rows) {
      for (const c of ['id', 'session_id', 'agent_id', 'agent_role', 'task_type',
        'task_description', 'quality_rating', 'notes', 'created_at']) {
        expect(Object.prototype.hasOwnProperty.call(r, c)).toBe(true);
      }
    }
    // Legacy values are preserved exactly — this is a preimage, not a corrected view.
    expect(a.rows.filter((r: any) => r.agent_role === 'principal-partner')).toHaveLength(2);
    // Explicit record that nothing unexpected depends on the table.
    expect(a.topology.clean).toBe(true);
    expect(a.topology.unexpected_objects).toEqual([]);
    expect(a.topology.inbound_foreign_keys).toEqual([]);
  });

  test('T-23 contents: an unexpected dependent object is RECORDED, not hidden', () => {
    const db = makeSeededDb();
    const h = new Database(db);
    h.exec('CREATE VIEW cp068_extra_view AS SELECT id FROM session_agents');
    h.close();

    const dest = join(tmp, 'topo', 'preimages');
    expect(run(['--database', db, '--destination', dest, '--run-id', 't1']).status).toBe(0);
    const a = JSON.parse(readFileSync(artifactIn(dest)!, 'utf8'));

    expect(a.topology.clean).toBe(false);
    expect(a.topology.unexpected_objects).toContain('view:cp068_extra_view');
  });

  // ─── Reconstruction — the decisive gate ───────────────────

  test('T-23: the table and dependent objects reconstruct EXACTLY from the artifact alone', () => {
    const src = makeSeededDb();
    const dest = join(tmp, 'recon', 'preimages');
    expect(run(['--database', src, '--destination', dest, '--run-id', 'r1']).status).toBe(0);
    const a = JSON.parse(readFileSync(artifactIn(dest)!, 'utf8'));

    // Capture the original for comparison.
    const o = new Database(src, { readonly: true });
    const originalRows = o.query<any, []>(
      `SELECT id, session_id, agent_id, agent_role, task_type,
              task_description, quality_rating, notes, created_at
         FROM session_agents ORDER BY id`,
    ).all();
    const originalView = o.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='view' AND name='agent_task_affinity'",
    ).get()!.sql;
    o.close();

    // An otherwise-intact disposable copy whose session_agents has been destroyed.
    const copy = join(tmp, 'copy.db');
    const c = new Database(copy, { create: true });
    applySchema(c);
    substituteHistoricalSessionAgents(c);
    c.exec('DROP VIEW IF EXISTS agent_task_affinity');
    c.exec('DROP TABLE IF EXISTS session_agents');

    // Rebuild from the ARTIFACT ALONE.
    c.exec(a.schema.session_agents_ddl);
    for (const r of a.rows) {
      c.prepare(
        `INSERT INTO session_agents
           (id, session_id, agent_id, agent_role, task_type,
            task_description, quality_rating, notes, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(r.id, r.session_id, r.agent_id, r.agent_role, r.task_type,
        r.task_description, r.quality_rating, r.notes, r.created_at);
    }
    c.exec(a.schema.view.sql);
    for (const sql of Object.values(a.schema.indexes)) c.exec(sql as string);

    const rebuiltRows = c.query<any, []>(
      `SELECT id, session_id, agent_id, agent_role, task_type,
              task_description, quality_rating, notes, created_at
         FROM session_agents ORDER BY id`,
    ).all();
    const rebuiltView = c.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='view' AND name='agent_task_affinity'",
    ).get()!.sql;
    const rebuiltIndexes = c.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='session_agents' AND sql IS NOT NULL ORDER BY name",
    ).all().map(x => x.name);
    c.close();

    // Exact, including NULLs, unicode, embedded newlines and quotes.
    expect(rebuiltRows).toEqual(originalRows);
    expect(rebuiltView).toBe(originalView);
    expect(rebuiltIndexes).toHaveLength(3);
  });

  test('T-23: the exporter never mutates its source', () => {
    const src = makeSeededDb();
    const before = new Database(src, { readonly: true });
    const beforeRows = before.query<any, []>('SELECT * FROM session_agents ORDER BY id').all();
    const beforeDdl = before.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'",
    ).get()!.sql;
    before.close();

    expect(run(['--database', src, '--destination', join(tmp, 'ro', 'p'), '--run-id', 'ro1']).status).toBe(0);

    const after = new Database(src, { readonly: true });
    const afterRows = after.query<any, []>('SELECT * FROM session_agents ORDER BY id').all();
    const afterDdl = after.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'",
    ).get()!.sql;
    after.close();

    expect(afterRows).toEqual(beforeRows);
    expect(afterDdl).toBe(beforeDdl);
  });
});
