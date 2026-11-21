/**
 * CP-stm-094 D (G-D): absence clock, active-only path claims, verified claim flips, retained
 * links, the one-table projects rebuild and the reserved-identity guard.
 *
 * Every ledger here is generated in a per-test temp directory. Legacy ledgers are built from the
 * frozen a9867a6 DDL fixture. Old-code SQL below is copied from a9867a6 and used ONLY as negative
 * controls: their results document the mixed-version hazard, never a protected-operation PASS.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openFederation, registerProject, deactivateStaleProjects, pruneInactiveProjects, pruneInactiveProjectsDetailed,
  ensureFederationProjectsShape, classifyProjectsShape, readProjectIdentity, federationLedgerSummary,
  resolveTargetProject, resolveRegisteredReadProject, closeCachedTargetDbs,
  type FederationIdentityEvidence,
} from '../../src/core/federation.js';
import { FederationIdentityError } from '../../src/errors.js';
import { DEV_REGISTRY_PROJECT_ID } from '../../src/constants.js';
import { refreshRegistration, federationFaultText, type FederationRuntime } from '../../src/plugin/federation-selection.js';
import { initializePlugin, shutdownPlugin, registerDevRegistryPseudoProject, type SAMSPluginState } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const LEGACY_DDL = readFileSync(join(import.meta.dir, '..', 'fixtures', 'cp094-legacy-federation-ddl.sql'), 'utf8');

// a9867a6 code paths, verbatim SQL (negative controls only).
const OLD_UPSERT = `INSERT INTO projects (id, name, path, created_at, last_accessed)
  VALUES (?, ?, ?, datetime('now'), datetime('now'))
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, path = excluded.path, active = 1, last_accessed = datetime('now')`;
const OLD_PRUNE = `DELETE FROM projects WHERE active = 0 AND last_accessed < datetime('now', '-30 days')`;

let base: string;
const roots: string[] = [];
const handles: Database[] = [];

function dir(...parts: string[]): string {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}
function track(db: Database): Database { handles.push(db); return db; }
function fed(ws: string): Database { return track(openFederation(ws)); }

/** A minimal project database at `<path>/.state/sams.db` carrying the given project_meta rows. */
function projectDb(path: string, meta: Record<string, string>): string {
  mkdirSync(join(path, '.state'), { recursive: true });
  const file = join(path, '.state', 'sams.db');
  rmSync(file, { force: true });
  const db = new Database(file, { create: true });
  db.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, modified_at TEXT)');
  for (const [key, value] of Object.entries(meta)) db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run(key, value);
  db.close();
  return file;
}

function counter(db: Database): number {
  return Number(db.query<{ value: string }, []>("SELECT value FROM user_preferences WHERE key = 'federation_backup_change_counter'").get()?.value ?? 0);
}
/** Every non-internal table, row by row in rowid order; optionally without the backup counter. */
function image(db: Database, options?: { skip?: string[]; withoutCounter?: boolean }): Record<string, string> {
  const out: Record<string, string> = {};
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of tables) {
    if (options?.skip?.includes(name)) continue;
    let rows = db.query<Record<string, unknown>, []>(`SELECT rowid AS _r, * FROM "${name}" ORDER BY rowid`).all();
    if (options?.withoutCounter && name === 'user_preferences') rows = rows.filter(row => row.key !== 'federation_backup_change_counter');
    out[name] = JSON.stringify(rows);
  }
  return out;
}
function projectRow(db: Database, id: string): Record<string, any> | null {
  return db.query<Record<string, any>, [string]>('SELECT * FROM projects WHERE id = ?').get(id) ?? null;
}
function setRow(db: Database, id: string, fields: Record<string, string | number | null>): void {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE projects SET ${keys.map(key => `${key} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(key => fields[key]), id);
}
function fkViolations(db: Database): string {
  return JSON.stringify(db.query<Record<string, unknown>, []>('PRAGMA foreign_key_check').all());
}

beforeEach(() => {
  base = join(tmpdir(), `cp094-d-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(base, { recursive: true });
  roots.push(base);
});
afterEach(() => {
  for (const db of handles.splice(0)) { try { db.close(); } catch { /* closed */ } }
  closeCachedTargetDbs();
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows handle lag */ } }
});

// ─── Grace clock (D1/D4/D6) ─────────────────────────────────

describe('G-D grace clock', () => {
  test('old last access + new disappearance: kept on day 29 and at exactly 30 days, pruned only after day 30', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const gone = dir('gone'); projectDb(gone, { project_uuid: 'gone-id' });
    registerProject(ledger, 'gone-id', gone, 'gone');
    setRow(ledger, 'gone-id', { last_accessed: '2026-08-01 00:00:00' });
    rmSync(join(gone, '.state'), { recursive: true });
    expect(deactivateStaleProjects(ledger, { now: '2026-10-01 00:00:00' })).toBe(1);
    expect(projectRow(ledger, 'gone-id')).toMatchObject({ active: 0, missing_since: '2026-10-01 00:00:00' });
    // The a9867a6 rule would already prune here: last access is two months old (F11).
    expect(pruneInactiveProjects(ledger, { now: '2026-10-30 00:00:00' })).toBe(0);
    expect(pruneInactiveProjects(ledger, { now: '2026-10-31 00:00:00' })).toBe(0); // exactly 30 days: not > 30
    expect(projectRow(ledger, 'gone-id')).not.toBeNull();
    const before = counter(ledger);
    expect(pruneInactiveProjects(ledger, { now: '2026-10-31 00:00:01' })).toBe(1);
    expect(projectRow(ledger, 'gone-id')).toBeNull();
    expect(counter(ledger)).toBe(before + 1);
  });

  test('instants compare with julianday: ISO T...Z, offsets and native UTC on the same date', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    // Clock 12:00Z is BEFORE last access 13:00 (stale episode). Lexically 'T' > ' ' would call it later.
    registerProject(ledger, 'iso', dir('iso'), 'iso');
    setRow(ledger, 'iso', { active: 0, missing_since: '2026-09-01T12:00:00Z', last_accessed: '2026-09-01 13:00:00' });
    // Clock 23:30-02:00 is 01:30Z next day, AFTER last access 01:00 (valid). Lexically it sorts earlier.
    registerProject(ledger, 'tz', dir('tz'), 'tz');
    setRow(ledger, 'tz', { active: 0, missing_since: '2026-09-01T23:30:00-02:00', last_accessed: '2026-09-02 01:00:00' });
    const report = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-02 01:31:00' });
    expect(report.pruned).toEqual(['tz']);
    expect(projectRow(ledger, 'iso')).not.toBeNull();
    // The stale ISO clock is refreshed on the next proved absence (its file never existed).
    deactivateStaleProjects(ledger, { now: '2026-10-02 02:00:00' });
    expect(projectRow(ledger, 'iso')!.missing_since).toBe('2026-10-02 02:00:00');
  });

  test('null/malformed clocks are stamped on proved absence; a bad last access is retained and reported', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    for (const id of ['nullclock', 'badclock', 'badaccess']) registerProject(ledger, id, dir(id), id);
    setRow(ledger, 'nullclock', { active: 0, missing_since: null, last_accessed: '2026-01-01 00:00:00' });
    setRow(ledger, 'badclock', { active: 0, missing_since: 'not-a-date', last_accessed: '2026-01-01 00:00:00' });
    setRow(ledger, 'badaccess', { active: 0, missing_since: '2026-01-01 00:00:00', last_accessed: 'yesterday-ish' });
    const before = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-01 00:00:00' });
    expect(before.pruned).toEqual([]);
    expect(before.retainedInvalidClock).toBe(3);
    expect(federationLedgerSummary(ledger)).toMatchObject({ inactive_projects: 3, inactive_invalid_clock: 3 });
    deactivateStaleProjects(ledger, { now: '2026-10-01 00:00:00' });
    expect(projectRow(ledger, 'nullclock')!.missing_since).toBe('2026-10-01 00:00:00');
    expect(projectRow(ledger, 'badclock')!.missing_since).toBe('2026-10-01 00:00:00');
    // The bad last access is not repaired here and never prunes: retained, reported.
    expect(pruneInactiveProjectsDetailed(ledger, { now: '2027-01-01 00:00:00' })).toMatchObject({ pruned: ['nullclock', 'badclock'], retainedInvalidClock: 1 });
    expect(projectRow(ledger, 'badaccess')!.last_accessed).toBe('yesterday-ish');
  });

  test('repeated passes keep one episode; registration clears it; an old reactivation is refreshed', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('p'); projectDb(p, { project_uuid: 'p-id' });
    registerProject(ledger, 'p-id', p, 'p');
    setRow(ledger, 'p-id', { last_accessed: '2026-09-01 00:00:00' });
    rmSync(join(p, '.state'), { recursive: true });
    deactivateStaleProjects(ledger, { now: '2026-10-01 00:00:00' });
    deactivateStaleProjects(ledger, { now: '2026-10-05 00:00:00' });
    expect(projectRow(ledger, 'p-id')!.missing_since).toBe('2026-10-01 00:00:00');
    // Successful registration clears the clock.
    projectDb(p, { project_uuid: 'p-id' });
    registerProject(ledger, 'p-id', p, 'p');
    expect(projectRow(ledger, 'p-id')).toMatchObject({ active: 1, missing_since: null });
    // An OLD window's deactivation leaves no clock; its reactivation leaves the old clock behind.
    ledger.prepare('UPDATE projects SET active = 0 WHERE id = ?').run('p-id');
    expect(projectRow(ledger, 'p-id')!.missing_since).toBeNull();
    setRow(ledger, 'p-id', { missing_since: '2026-09-01 00:00:00' });
    ledger.prepare(OLD_UPSERT).run('p-id', 'p', p); // last_accessed = real now
    expect(projectRow(ledger, 'p-id')).toMatchObject({ active: 1, missing_since: '2026-09-01 00:00:00' });
    rmSync(join(p, '.state'), { recursive: true });
    deactivateStaleProjects(ledger, { now: '2030-01-01 00:00:00' });
    expect(projectRow(ledger, 'p-id')!.missing_since).toBe('2030-01-01 00:00:00'); // fresh episode, not the stale clock
    // Mere file presence reactivates nothing.
    projectDb(p, { project_uuid: 'p-id' });
    deactivateStaleProjects(ledger, { now: '2030-01-02 00:00:00' });
    expect(projectRow(ledger, 'p-id')).toMatchObject({ active: 0, missing_since: '2030-01-01 00:00:00' });
  });
});

// ─── Linked rows and identity evidence (D6/D7) ──────────────

describe('G-D linked records are retained, never cascaded', () => {
  function graceRow(ledger: Database, id: string, extra?: Record<string, string>) {
    registerProject(ledger, id, join(base, 'absent', id), extra?.name ?? id);
    setRow(ledger, id, { active: 0, missing_since: '2026-01-01 00:00:00', last_accessed: '2025-12-01 00:00:00' });
  }

  test('each link kind and all combined keep the row and every dependent cell; only the unlinked control prunes', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    registerProject(ledger, 'peer', dir('peer'), 'peer');
    const kinds = ['member', 'assoc-id', 'assoc-name', 'assoc-path', 'origin', 'note-from', 'note-to', 'history', 'all', 'control'];
    for (const id of kinds) graceRow(ledger, id, { name: `name-${id}` });
    const group = Number(ledger.prepare("INSERT INTO project_groups (name) VALUES ('g')").run().lastInsertRowid);
    const entry = (project: string | null) => Number(ledger.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, created_in_project) VALUES ('todo', (SELECT COALESCE(MAX(type_seq),0)+1 FROM registry_entries), 't', 'c', ?)",
    ).run(project).lastInsertRowid);
    const link: Record<string, (id: string) => void> = {
      member: id => ledger.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(group, id),
      'assoc-id': id => ledger.prepare('INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, ?)').run(entry(null), id.toUpperCase()),
      'assoc-name': id => ledger.prepare('INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, ?)').run(entry(null), `NAME-${id}`),
      'assoc-path': id => ledger.prepare('INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, ?)').run(entry(null), join(base, 'absent', id).replace(/\\/g, '/')),
      origin: id => entry(id),
      'note-from': id => ledger.prepare("INSERT INTO cross_project_notifications (from_project_id, to_project_id, notification_type, content) VALUES (?, 'peer', 'info', 'x')").run(id),
      'note-to': id => ledger.prepare("INSERT INTO cross_project_notifications (from_project_id, to_project_id, notification_type, content) VALUES ('peer', ?, 'info', 'x')").run(id),
      history: id => ledger.prepare("INSERT INTO path_history (project_id, old_path, new_path) VALUES (?, 'a', 'b')").run(id),
    };
    for (const kind of Object.keys(link)) link[kind](kind);
    for (const kind of Object.keys(link)) link[kind]('all');
    // A pre-existing orphan association: report-only, untouched.
    ledger.prepare('INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, ?)').run(entry(null), 'ghost');
    const dependents = image(ledger, { skip: ['projects', 'user_preferences'] });
    const keptRows = JSON.stringify(ledger.query('SELECT * FROM projects WHERE id <> ? ORDER BY id').all('control'));
    const violations = fkViolations(ledger);

    const report = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-01 00:00:00' });
    expect(report.pruned).toEqual(['control']);
    expect(report.retainedLinked).toBe(kinds.length - 1);
    expect(image(ledger, { skip: ['projects', 'user_preferences'] })).toEqual(dependents);
    expect(JSON.stringify(ledger.query('SELECT * FROM projects ORDER BY id').all())).toBe(keptRows);
    expect(fkViolations(ledger)).toBe(violations);
    expect(federationLedgerSummary(ledger)).toMatchObject({ inactive_linked: kinds.length - 1, orphan_registry_associations: 1 });
  });

  test('negative control: the a9867a6 prune deletes immediately, cascades groups, or fails on an FK', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    registerProject(ledger, 'peer', dir('peer'), 'peer');
    graceRow(ledger, 'grouped');
    const group = Number(ledger.prepare("INSERT INTO project_groups (name) VALUES ('g')").run().lastInsertRowid);
    ledger.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(group, 'grouped');
    ledger.prepare(OLD_PRUNE).run();
    expect(projectRow(ledger, 'grouped')).toBeNull();
    expect(ledger.query('SELECT COUNT(*) AS n FROM project_group_members').get()).toEqual({ n: 0 });
    graceRow(ledger, 'noted');
    ledger.prepare("INSERT INTO cross_project_notifications (from_project_id, to_project_id, notification_type, content) VALUES ('noted', 'peer', 'info', 'x')").run();
    expect(() => ledger.prepare(OLD_PRUNE).run()).toThrow(/FOREIGN KEY/);
  });

  test('identity at the path decides: absent or a different UUID prunes; the same UUID, legacy or unreadable retain', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const at = (id: string) => dir('paths', id);
    for (const id of ['absent', 'other', 'back', 'legacy', 'garbage']) {
      registerProject(ledger, id, at(id), id);
      setRow(ledger, id, { active: 0, missing_since: '2026-01-01 00:00:00', last_accessed: '2025-12-01 00:00:00' });
    }
    projectDb(at('other'), { project_uuid: 'someone-else' });
    projectDb(at('back'), { project_uuid: 'back' });
    projectDb(at('legacy'), { project_id: 'legacy-path-id' });
    mkdirSync(join(at('garbage'), '.state'), { recursive: true });
    writeFileSync(join(at('garbage'), '.state', 'sams.db'), 'not a database at all, just bytes');
    const report = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-01 00:00:00' });
    expect(report.pruned.sort()).toEqual(['absent', 'other']);
    expect(report).toMatchObject({ retainedPresent: 1, retainedUnverified: 2, deferred: 0, blocked: null });
  });

  test('a stale candidate loses to re-registration; a changed observation is reprobed once', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    for (const id of ['revived', 'appearing', 'newly-linked']) {
      registerProject(ledger, id, dir('paths', id), id);
      setRow(ledger, id, { active: 0, missing_since: '2026-01-01 00:00:00', last_accessed: '2025-12-01 00:00:00' });
    }
    const reads: string[] = [];
    const reader = (dbPath: string): FederationIdentityEvidence => {
      reads.push(dbPath);
      const evidence = readProjectIdentity(dbPath);
      if (dbPath.includes('revived')) registerProject(ledger, 'revived', join(base, 'paths', 'revived'), 'revived');
      // A link created after the candidate was observed unlinked: the deletion's NOT EXISTS wins.
      if (dbPath.includes('newly-linked')) ledger.prepare("INSERT INTO path_history (project_id, old_path, new_path) VALUES ('newly-linked', 'a', 'b')").run();
      // 'appearing' reports absent, then its database appears before the deletion transaction.
      if (dbPath.includes('appearing') && reads.filter(r => r.includes('appearing')).length === 1) {
        projectDb(join(base, 'paths', 'appearing'), { project_uuid: 'appearing' });
      }
      return evidence;
    };
    const report = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-01 00:00:00', readIdentity: reader });
    expect(report.pruned).toEqual([]);
    expect(projectRow(ledger, 'revived')).toMatchObject({ active: 1, missing_since: null });
    expect(report.retainedPresent).toBe(1); // the reprobe found 'appearing' back
    expect(reads.filter(r => r.includes('appearing'))).toHaveLength(2);
    expect(projectRow(ledger, 'appearing')).not.toBeNull();
    expect(projectRow(ledger, 'newly-linked')).not.toBeNull();
  });

  test('an unknown table referencing projects blocks pruning entirely', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    graceRow(ledger, 'g1');
    ledger.exec('CREATE TABLE extra_links (pid TEXT REFERENCES projects(id))');
    const report = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-01 00:00:00' });
    expect(report.blocked).toContain('extra_links');
    expect(report.pruned).toEqual([]);
    expect(projectRow(ledger, 'g1')).not.toBeNull();
  });
});

// ─── The one-table rebuild (D2/D3) ──────────────────────────

describe('G-D legacy projects rebuild', () => {
  /** A legacy ledger with active/inactive rows, every link kind and a pre-existing FK orphan. */
  function legacyLedger(ws: string): void {
    mkdirSync(join(ws, '.sams'), { recursive: true });
    const db = new Database(join(ws, '.sams', 'federation.db'), { create: true });
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(LEGACY_DDL);
    const insert = db.prepare(`INSERT INTO projects (id, name, path, db_relative, git_remote, git_common_dir, schema_version, entry_count,
      last_accessed, last_synced, state_summary, active, created_at) VALUES (?, ?, ?, '.state/sams.db', ?, NULL, 3, 7, ?, NULL, ?, ?, '2026-01-01 00:00:00')`);
    insert.run('a-active', 'alpha', 'C:/x/alpha', 'git@x:alpha', '2026-10-01 10:00:00', 'summary α', 1);
    insert.run('b-inactive', 'beta', 'C:/x/beta', null, '2026-05-01 10:00:00', null, 0);
    insert.run('c-inactive', 'gamma', 'C:/x/gamma', null, null, null, 0);
    db.exec("INSERT INTO project_groups (name) VALUES ('grp')");
    db.exec("INSERT INTO project_group_members (group_id, project_id) VALUES (1, 'b-inactive')");
    db.exec("INSERT INTO cross_project_notifications (from_project_id, to_project_id, notification_type, content) VALUES ('a-active', 'b-inactive', 'info', 'hi')");
    db.exec("INSERT INTO path_history (project_id, old_path, new_path) VALUES ('b-inactive', 'C:/old/beta', 'C:/x/beta')");
    db.exec("INSERT INTO registry_entries (entry_type, type_seq, title, content, created_in_project) VALUES ('todo', 1, 't', 'c', 'a-active')");
    db.exec("INSERT INTO registry_project_associations (registry_id, project_id) VALUES (1, 'beta')");
    db.exec("INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '41')");
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec("INSERT INTO path_history (project_id, old_path, new_path) VALUES ('long-gone', 'p', 'q')"); // pre-existing orphan
    db.close();
  }
  function legacyRows(ws: string): { rows: string; others: Record<string, string>; violations: string } {
    const db = new Database(join(ws, '.sams', 'federation.db'), { readonly: true });
    try {
      return {
        rows: JSON.stringify(db.query('SELECT rowid AS _r, * FROM projects ORDER BY rowid').all()),
        others: image(db, { skip: ['projects'], withoutCounter: true }),
        violations: fkViolations(db),
      };
    } finally { db.close(); }
  }

  test('migrates every cell exactly, clocks inactive rows once, keeps links/orphans, restores FK mode; reopen is inspection only', () => {
    const ws = dir('ws'); legacyLedger(ws);
    const before = legacyRows(ws);
    const ledger = fed(ws);
    expect(classifyProjectsShape(ledger)).toEqual({ kind: 'current', activePathIndex: true });
    expect(ledger.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
    const rows = ledger.query<Record<string, any>, []>('SELECT rowid AS _r, * FROM projects ORDER BY rowid').all();
    const legacyView = rows.map(({ missing_since, ...rest }) => rest);
    expect(JSON.stringify(legacyView)).toBe(before.rows);
    const clocks = rows.map(row => row.missing_since);
    expect(clocks[0]).toBeNull();
    expect(clocks[1]).not.toBeNull();
    expect(clocks[2]).toBe(clocks[1]); // one sourced migration time
    expect(image(ledger, { skip: ['projects'], withoutCounter: true })).toEqual(before.others);
    expect(fkViolations(ledger)).toBe(before.violations); // the orphan is still reported, nothing new
    expect(ledger.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
    expect(counter(ledger)).toBe(42);
    const indexes = ledger.query<{ name: string; unique: number; partial: number }, []>(
      'SELECT name, "unique" AS "unique", partial FROM pragma_index_list(\'projects\')').all();
    expect(indexes.find(index => index.name === 'idx_projects_active_path')).toMatchObject({ unique: 1, partial: 1 });
    expect(indexes.map(index => index.name).sort()).toEqual(['idx_projects_active', 'idx_projects_active_path', 'sqlite_autoindex_projects_1']);
    // Inactive history no longer monopolizes its path.
    registerProject(ledger, 'new-beta', 'C:/x/beta', 'beta2');
    expect(projectRow(ledger, 'b-inactive')!.path).toBe('C:/x/beta');
    ledger.close();
    const again = fed(ws);
    expect(ensureFederationProjectsShape(again)).toBe('current');
    expect(counter(again)).toBe(43); // migration +1, registration +1; the reopen added nothing
  });

  test.each(['afterCopy', 'afterDrop', 'beforeCommit'] as const)('a failure at %s rolls back to the exact legacy ledger with FK mode restored', boundary => {
    const ws = dir('ws'); legacyLedger(ws);
    const before = legacyRows(ws);
    const db = track(new Database(join(ws, '.sams', 'federation.db')));
    db.exec('PRAGMA foreign_keys = ON');
    expect(() => ensureFederationProjectsShape(db, { [boundary]: () => { throw new Error(`injected ${boundary}`); } })).toThrow(`injected ${boundary}`);
    expect(db.inTransaction).toBe(false);
    expect(db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
    expect(classifyProjectsShape(db)).toEqual({ kind: 'legacy' });
    db.close();
    const after = legacyRows(ws);
    expect(after.rows).toBe(before.rows);
    expect(after.others).toEqual(before.others);
    expect(after.violations).toBe(before.violations);
    expect(counter(track(new Database(join(ws, '.sams', 'federation.db'), { readonly: true })))).toBe(41);
  });

  test('openFederation reports a failed rebuild and leaves the ledger legacy', () => {
    const ws = dir('ws'); legacyLedger(ws);
    expect(() => openFederation(ws, { migration: { afterDrop: () => { throw new Error('boom'); } } })).toThrow('boom');
    const db = track(new Database(join(ws, '.sams', 'federation.db'), { readonly: true }));
    expect(classifyProjectsShape(db)).toEqual({ kind: 'legacy' });
  });

  test('negative control: with FK enforcement ON, dropping the legacy table is refused', () => {
    const ws = dir('ws'); legacyLedger(ws);
    const db = track(new Database(join(ws, '.sams', 'federation.db')));
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('BEGIN');
    expect(() => db.exec('DROP TABLE projects')).toThrow(/FOREIGN KEY/);
    db.exec('ROLLBACK');
  });

  test('drift stops the rebuild: trigger, unknown referencing table, invalid flag, extra column', () => {
    const cases: [string, string, RegExp][] = [
      ['trigger', "CREATE TRIGGER t_projects AFTER UPDATE ON projects BEGIN SELECT 1; END", /trigger/],
      ['referencer', 'CREATE TABLE extra_links (pid TEXT REFERENCES projects(id))', /extra_links/],
      ['flag', "UPDATE projects SET active = 2 WHERE id = 'c-inactive'", /invalid active flag/],
      ['column', 'ALTER TABLE projects ADD COLUMN surprise TEXT', /unsupported shape/],
    ];
    for (const [name, sql, message] of cases) {
      const ws = dir(`ws-${name}`); legacyLedger(ws);
      const raw = new Database(join(ws, '.sams', 'federation.db')); raw.exec(sql); raw.close();
      const before = legacyRows(ws);
      expect(() => openFederation(ws)).toThrow(message);
      expect(legacyRows(ws)).toEqual(before);
    }
  });

  test('negative controls: legacy uniqueness blocks inactive reuse; schema rollback after reuse fails', () => {
    const ws = dir('ws'); legacyLedger(ws);
    const legacy = track(new Database(join(ws, '.sams', 'federation.db')));
    expect(() => legacy.prepare(OLD_UPSERT).run('new-beta', 'beta2', 'C:/x/beta')).toThrow(/UNIQUE/);
    legacy.close();
    const ledger = fed(ws);
    registerProject(ledger, 'new-beta', 'C:/x/beta', 'beta2');
    // Returning to unconditional uniqueness is not an automatic rollback once the path is shared.
    ledger.exec(LEGACY_DDL.replace(/CREATE TABLE IF NOT EXISTS projects \(/, 'CREATE TABLE legacy_projects_attempt ('));
    expect(() => ledger.exec('INSERT INTO legacy_projects_attempt SELECT id, name, path, db_relative, git_remote, git_common_dir, schema_version, entry_count, last_accessed, last_synced, state_summary, active, created_at FROM projects')).toThrow(/UNIQUE/);
  });
});

// ─── Verified claim flips (D5) ──────────────────────────────

describe('G-D path reuse: verified claim flip, links stay', () => {
  function linkTo(ledger: Database, id: string) {
    const group = Number(ledger.prepare('INSERT INTO project_groups (name) VALUES (?)').run(`g-${id}`).lastInsertRowid);
    ledger.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(group, id);
  }
  const links = (ledger: Database) => JSON.stringify(ledger.query('SELECT * FROM project_group_members ORDER BY group_id').all());

  test('offline reset flips to the verified new UUID; restoring the old file flips back; both link sets stay exact', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('proj');
    projectDb(p, { project_uuid: 'old-x' });
    registerProject(ledger, 'old-x', p, 'proj');
    linkTo(ledger, 'old-x');
    projectDb(p, { project_uuid: 'new-r' }); // reset: a new local database at the same path
    registerProject(ledger, 'new-r', p, 'proj');
    expect(projectRow(ledger, 'old-x')).toMatchObject({ active: 0, path: p });
    expect(projectRow(ledger, 'old-x')!.missing_since).not.toBeNull();
    expect(projectRow(ledger, 'new-r')).toMatchObject({ active: 1, path: p, missing_since: null });
    linkTo(ledger, 'new-r');
    const bothLinks = links(ledger);
    expect(resolveTargetProject(ledger, 'proj')!.projectId).toBe('new-r'); // routes use active rows
    expect(() => resolveRegisteredReadProject(ledger, 'old-x')).toThrow(/inactive/);
    projectDb(p, { project_uuid: 'old-x' }); // restore
    registerProject(ledger, 'old-x', p, 'proj');
    expect(projectRow(ledger, 'old-x')).toMatchObject({ active: 1, missing_since: null });
    expect(projectRow(ledger, 'new-r')).toMatchObject({ active: 0 });
    expect(links(ledger)).toBe(bothLinks);
  });

  test('a caller UUID alone cannot change a claim the file still carries; legacy identities are refused', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('proj');
    projectDb(p, { project_uuid: 'x' });
    registerProject(ledger, 'x', p, 'proj');
    const before = image(ledger);
    const attempt = () => registerProject(ledger, 'r', p, 'proj');
    expect(attempt).toThrow(FederationIdentityError);
    expect(attempt).toThrow(/still carries the registered project/);
    projectDb(p, { project_id: 'x' });
    expect(attempt).toThrow(/legacy marker equal to the registered ID/);
    projectDb(p, { project_id: 'proj' });
    expect(attempt).toThrow(/without a project UUID/);
    expect(image(ledger)).toEqual(before);
  });

  test('a reserved claim is never overridden by an ordinary registration', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('_dev-registry');
    registerProject(ledger, DEV_REGISTRY_PROJECT_ID, p, 'DTD Dev Registry');
    projectDb(p, { project_uuid: 'ordinary' });
    let error: unknown;
    try { registerProject(ledger, 'ordinary', p, 'x'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(FederationIdentityError);
    expect((error as FederationIdentityError).code).toBe('FEDERATION_IDENTITY_CONFLICT');
    expect(projectRow(ledger, DEV_REGISTRY_PROJECT_ID)).toMatchObject({ active: 1 });
  });

  test('identity is read outside the ledger lock; a changing observation is reprobed once, then deferred', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('proj');
    projectDb(p, { project_uuid: 'x' });
    registerProject(ledger, 'x', p, 'proj');
    projectDb(p, { project_uuid: 'r' });
    // A slow foreign read: while it runs, another writer can take and release the ledger lock.
    let lockFreeDuringRead = false;
    const slow = (dbPath: string) => {
      expect(ledger.inTransaction).toBe(false);
      const other = new Database(join(ws, '.sams', 'federation.db'));
      try { other.exec('PRAGMA busy_timeout = 0'); other.exec('BEGIN IMMEDIATE'); other.exec('COMMIT'); lockFreeDuringRead = true; }
      finally { other.close(); }
      return readProjectIdentity(dbPath);
    };
    registerProject(ledger, 'r', p, 'proj', { readIdentity: slow });
    expect(lockFreeDuringRead).toBe(true);
    expect(projectRow(ledger, 'r')).toMatchObject({ active: 1 });

    // Changing observation: always a different fingerprint -> two attempts, then typed deferral.
    projectDb(p, { project_uuid: 'z' });
    const before = image(ledger);
    let calls = 0;
    const drifting = (dbPath: string): FederationIdentityEvidence => {
      calls++;
      const evidence = readProjectIdentity(dbPath);
      return evidence.state === 'identity' ? { ...evidence, fingerprint: { size: -calls, mtimeMs: 0 } } : evidence;
    };
    let error: unknown;
    try { registerProject(ledger, 'z', p, 'proj', { readIdentity: drifting }); } catch (e) { error = e; }
    expect((error as FederationIdentityError).code).toBe('FEDERATION_IDENTITY_DEFERRED');
    expect(calls).toBe(2);
    expect(image(ledger)).toEqual(before);
    // Once stable, the reprobe succeeds.
    calls = 0;
    const onceDrifting = (dbPath: string) => (++calls === 1 ? drifting(dbPath) : readProjectIdentity(dbPath));
    registerProject(ledger, 'z', p, 'proj', { readIdentity: onceDrifting });
    expect(projectRow(ledger, 'z')).toMatchObject({ active: 1 });
  });

  test('unreadable evidence or a caller transaction defers; refresh reports deferred/identity facts', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('proj');
    projectDb(p, { project_uuid: 'x' });
    registerProject(ledger, 'x', p, 'proj');
    writeFileSync(join(p, '.state', 'sams.db'), 'garbage bytes, not sqlite');
    const runtime = {
      current: {
        state: 'selected', root: ws, dbPath: ledger.filename, source: { kind: 'option' },
        registration: { binding: 'unknown', refresh: 'refused', reason: null, cause: null },
      },
    } as unknown as FederationRuntime;
    const deferred = refreshRegistration(runtime, ledger, { projectId: 'r', projectPath: p, projectName: 'proj' })!;
    expect(deferred).toMatchObject({ binding: 'absent', refresh: 'deferred', cause: 'registration_lock' });
    expect(deferred.reason).toContain('unreadable');
    // A conflict takes the named identity route.
    projectDb(p, { project_uuid: 'x' });
    const conflict = refreshRegistration(runtime, ledger, { projectId: 'r', projectPath: p, projectName: 'proj' })!;
    expect(conflict).toMatchObject({ binding: 'absent', refresh: 'refused', cause: 'identity' });
    expect(federationFaultText(runtime)!.text).toContain("Have the project's lead inspect");
    // Inside a caller's transaction no foreign read happens.
    let read = false;
    ledger.exec('BEGIN IMMEDIATE');
    try {
      expect(() => registerProject(ledger, 'r', p, 'proj', { readIdentity: path => { read = true; return readProjectIdentity(path); } }))
        .toThrow(/never read inside a ledger transaction/);
    } finally { ledger.exec('ROLLBACK'); }
    expect(read).toBe(false);
  });

  test('negative control: an old pruner on the new schema still deletes a fresh flip loser with its group (F11)', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('proj');
    projectDb(p, { project_uuid: 'x' });
    registerProject(ledger, 'x', p, 'proj');
    linkTo(ledger, 'x');
    setRow(ledger, 'x', { last_accessed: '2026-01-01 00:00:00' });
    projectDb(p, { project_uuid: 'r' });
    registerProject(ledger, 'r', p, 'proj');
    ledger.prepare(OLD_PRUNE).run(); // what a not-yet-retired old window's maintenance would do
    expect(projectRow(ledger, 'x')).toBeNull();
    expect(ledger.query('SELECT COUNT(*) AS n FROM project_group_members').get()).toEqual({ n: 0 });
  });
});

// ─── Reserved identity guard (D8) ───────────────────────────

describe('G-D reserved identity is recognized before UUID generation', () => {
  let state: SAMSPluginState | null = null;
  afterEach(() => { if (state) shutdownPlugin(state); state = null; });
  const start = (projectPath: string, ws: string) => {
    // Release item L (K-06): the reserved registry folder is recognised only where the configuration enables it.
    writeFileSync(join(projectPath, 'sams.json'), JSON.stringify({ dev_registry: true }));
    state = initializePlugin({
      projectPath, embeddingProvider: new MockEmbeddingProvider(),
      environment: { ...buildCurrentIsolatedChildEnvironment(), SAMS_WORKSPACE_ROOT: ws },
    });
    return state;
  };
  const meta = (path: string) => {
    const db = new Database(join(path, '.state', 'sams.db'), { readonly: true });
    try { return Object.fromEntries(db.query<{ key: string; value: string }, []>('SELECT key, value FROM project_meta').all().map(r => [r.key, r.value])); }
    finally { db.close(); }
  };

  test('the existing pseudo database reactivates its fixed identity with no UUID write, even transiently', () => {
    const ws = dir('ws'); const reserved = dir('ws', '_dev-registry');
    const ledger = fed(ws);
    registerDevRegistryPseudoProject(ledger, ws);
    setRow(ledger, DEV_REGISTRY_PROJECT_ID, { active: 0, missing_since: '2026-10-01 00:00:00' });
    ledger.close();
    // Write spy: any project_uuid insert/update is logged by a trigger, even if later removed.
    const spyDb = new Database(join(reserved, '.state', 'sams.db'));
    spyDb.exec(`CREATE TABLE uuid_writes (value TEXT);
      CREATE TRIGGER spy_uuid_insert AFTER INSERT ON project_meta WHEN NEW.key = 'project_uuid' BEGIN INSERT INTO uuid_writes VALUES (NEW.value); END;
      CREATE TRIGGER spy_uuid_update AFTER UPDATE ON project_meta WHEN NEW.key = 'project_uuid' BEGIN INSERT INTO uuid_writes VALUES (NEW.value); END;`);
    spyDb.close();
    const generator = spyOn(crypto, 'randomUUID');
    const s = start(reserved, ws);
    const generatedDuringStart = generator.mock.results.map(r => r.value as string);
    generator.mockRestore();
    expect(s.federation.current).toMatchObject({ state: 'selected', registration: { binding: 'active', refresh: 'current' } });
    const local = meta(reserved);
    expect(local.project_uuid).toBeUndefined();
    expect(local.project_id).toBe(DEV_REGISTRY_PROJECT_ID);
    const check = new Database(join(reserved, '.state', 'sams.db'), { readonly: true });
    try { expect(check.query('SELECT COUNT(*) AS n FROM uuid_writes').get()).toEqual({ n: 0 }); } finally { check.close(); }
    const after = track(new Database(join(ws, '.sams', 'federation.db'), { readonly: true }));
    expect(projectRow(after, DEV_REGISTRY_PROJECT_ID)).toMatchObject({ active: 1, missing_since: null });
    const atPath = after.query<{ id: string }, [string]>('SELECT id FROM projects WHERE path = ?').all(reserved).map(r => r.id);
    expect(atPath).toEqual([DEV_REGISTRY_PROJECT_ID]);
    for (const generated of generatedDuringStart) expect(atPath).not.toContain(generated);
  });

  test('a fresh reserved folder receives the fixed identity, not a random UUID', () => {
    const ws = dir('ws'); const reserved = dir('ws', '_dev-registry');
    const s = start(reserved, ws);
    expect(s.federation.current).toMatchObject({ state: 'selected', registration: { binding: 'active' } });
    const local = meta(reserved);
    expect(local.project_uuid).toBeUndefined();
    expect(local.project_id).toBe(DEV_REGISTRY_PROJECT_ID);
  });

  test('conflicting reserved metadata stays exactly as it was and takes the identity route', () => {
    const ws = dir('ws'); const reserved = dir('ws', '_dev-registry');
    // Seed: started while that workspace was not selected, the folder received an ordinary UUID.
    const seeding = start(reserved, join(base, 'no-such-ws-for-seeding'));
    shutdownPlugin(seeding); state = null;
    const seeded = meta(reserved);
    expect(seeded.project_uuid).toBeTruthy();
    const s = start(reserved, ws);
    expect(s.federation.current).toMatchObject({ state: 'selected', registration: { binding: 'absent', refresh: 'refused', cause: 'identity' } });
    const local = meta(reserved);
    expect(local.project_uuid).toBe(seeded.project_uuid);
    expect(local.project_id).toBe(seeded.project_id);
    expect(federationFaultText(s.federation)!.text).toContain("Have the project's lead inspect");
  });

  test('an unrelated folder with the same basename stays ordinary', () => {
    const ws = dir('ws'); const elsewhere = dir('elsewhere', '_dev-registry');
    const s = start(elsewhere, ws);
    expect(meta(elsewhere).project_uuid).toBeTruthy();
    expect(s.federation.current).toMatchObject({ state: 'selected', registration: { binding: 'active' } });
  });

  test('the pseudo row re-registers when inactive or at another path, recording history', () => {
    const ws = dir('ws'); dir('ws', '_dev-registry');
    const ledger = fed(ws);
    registerProject(ledger, DEV_REGISTRY_PROJECT_ID, join(base, 'old-root', '_dev-registry'), 'DTD Dev Registry');
    setRow(ledger, DEV_REGISTRY_PROJECT_ID, { active: 0, missing_since: '2026-10-01 00:00:00' });
    registerDevRegistryPseudoProject(ledger, ws);
    expect(projectRow(ledger, DEV_REGISTRY_PROJECT_ID)).toMatchObject({ active: 1, missing_since: null, path: join(ws, '_dev-registry') });
    expect(ledger.query('SELECT COUNT(*) AS n FROM path_history WHERE project_id = ?').get(DEV_REGISTRY_PROJECT_ID)).toEqual({ n: 1 });
    expect(existsSync(join(ws, '_dev-registry', '.state', 'sams.db'))).toBe(true);
  });
});

// ─── Implementation-audit repairs (2026-10-21 review, M-D1/M-D2/S-D1) ─────

describe('audit M-D1: a disproved claim does not prove the requested identity', () => {
  const claims = (ledger: Database) => ledger.query('SELECT id, active FROM projects ORDER BY id').all();

  test('a third identity at the path refuses the requested ID; the verified request is the control', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('claim');
    projectDb(p, { project_uuid: 'actualC' });
    ledger.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('oldA', 'oldA', p);
    const before = image(ledger);
    let error: unknown;
    try { registerProject(ledger, 'requestB', p, 'requestB'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(FederationIdentityError);
    expect((error as FederationIdentityError).disposition).toBe('conflict');
    expect((error as FederationIdentityError).observedId).toBe('actualC');
    expect(image(ledger)).toEqual(before); // no deactivation, no requestB row, counter unchanged
    // CONTROL: the same prestate, requesting the identity the file actually carries.
    registerProject(ledger, 'actualC', p, 'actualC');
    expect(claims(ledger)).toEqual([{ id: 'actualC', active: 1 }, { id: 'oldA', active: 0 }]);
  });

  test('a disproved claim with no database at the path does not register the requester', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('emptied');
    ledger.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('oldA', 'oldA', p);
    const before = image(ledger);
    expect(() => registerProject(ledger, 'requestB', p, 'requestB')).toThrow(/no database at the path carries the requesting project/);
    expect(image(ledger)).toEqual(before);
    // CONTROL: once the requester's own database is there, the flip proceeds.
    projectDb(p, { project_uuid: 'requestB' });
    registerProject(ledger, 'requestB', p, 'requestB');
    expect(claims(ledger)).toEqual([{ id: 'oldA', active: 0 }, { id: 'requestB', active: 1 }]);
  });

  test('the automatic pseudo-project route never registers the fixed ID against an ordinary-ID database', () => {
    const ws = dir('ws'); const reserved = dir('ws', '_dev-registry');
    const file = projectDb(reserved, { project_uuid: 'ordinaryC' });
    const ledger = fed(ws);
    ledger.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('staleA', 'old', reserved);
    const before = image(ledger);
    const fileBefore = readFileSync(file);
    let error: unknown;
    try { registerDevRegistryPseudoProject(ledger, ws); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(FederationIdentityError);
    expect((error as FederationIdentityError).disposition).toBe('conflict');
    expect(image(ledger)).toEqual(before); // staleA still active; no dtd-dev-registry row
    expect(readFileSync(file).equals(fileBefore)).toBe(true); // no local rekey
    // Without any contested claim the route still refuses rather than register an unverified ID.
    ledger.exec("DELETE FROM projects WHERE id = 'staleA'");
    const empty = image(ledger);
    expect(() => registerDevRegistryPseudoProject(ledger, ws)).toThrow(FederationIdentityError);
    expect(image(ledger)).toEqual(empty);
  });

  test('controls: a fresh reserved folder bootstraps; a fixed database replaces a stale ordinary claim', () => {
    const ws = dir('ws'); const reserved = dir('ws', '_dev-registry');
    const ledger = fed(ws);
    registerDevRegistryPseudoProject(ledger, ws);
    expect(readProjectIdentity(join(reserved, '.state', 'sams.db'))).toMatchObject({ state: 'identity', id: DEV_REGISTRY_PROJECT_ID });
    expect(projectRow(ledger, DEV_REGISTRY_PROJECT_ID)).toMatchObject({ active: 1, path: reserved });
    // A stale ordinary claim at the reserved path, whose file now carries the fixed marker.
    ledger.exec(`DELETE FROM projects WHERE id = '${DEV_REGISTRY_PROJECT_ID}'`);
    ledger.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('staleA', 'old', reserved);
    registerDevRegistryPseudoProject(ledger, ws);
    expect(claims(ledger)).toEqual([{ id: DEV_REGISTRY_PROJECT_ID, active: 1 }, { id: 'staleA', active: 0 }]);
  });
});

describe('audit M-D2: only the exact supported legacy definition is a rebuild source', () => {
  const LEGACY_PROJECTS = /CREATE TABLE IF NOT EXISTS projects \([\s\S]*?\) STRICT;/;
  function legacyWith(ws: string, projectsDdl: (ddl: string) => string, seed?: (db: Database) => void): void {
    mkdirSync(join(ws, '.sams'), { recursive: true });
    const db = new Database(join(ws, '.sams', 'federation.db'), { create: true });
    const ddl = LEGACY_DDL.replace(LEGACY_PROJECTS, match => projectsDdl(match));
    db.exec(ddl);
    db.exec("INSERT INTO user_preferences (key, value) VALUES ('old', 'x')");
    db.exec("INSERT INTO projects (id, name, path) VALUES ('old', 'old', 'C:/old')");
    seed?.(db);
    db.close();
  }
  function snapshot(ws: string) {
    const db = new Database(join(ws, '.sams', 'federation.db'), { readonly: true });
    try {
      return {
        schema: JSON.stringify(db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()),
        fks: JSON.stringify(db.query('PRAGMA foreign_key_list(projects)').all()),
        data: image(db),
      };
    } finally { db.close(); }
  }

  test.each([
    ['a CHECK constraint', (d: string) => d.replace('name TEXT NOT NULL,', 'name TEXT NOT NULL CHECK(length(name) > 0),')],
    ['an outbound foreign key', (d: string) => d.replace(/\r?\n\) STRICT;$/, ",\n    FOREIGN KEY(name) REFERENCES user_preferences(key)\n) STRICT;")],
    ['a column collation', (d: string) => d.replace('path TEXT NOT NULL UNIQUE,', 'path TEXT NOT NULL UNIQUE COLLATE NOCASE,')],
  ])('%s that the column/index pragmas do not show refuses the rebuild with zero change', (_name, mutate) => {
    const ws = dir('ws'); legacyWith(ws, mutate);
    const before = snapshot(ws);
    expect(before.data.projects).toContain('"old"');
    expect(() => openFederation(ws)).toThrow(/unsupported shape/);
    expect(snapshot(ws)).toEqual(before);
    const raw = track(new Database(join(ws, '.sams', 'federation.db')));
    expect(classifyProjectsShape(raw).kind).toBe('drift');
    expect(() => ensureFederationProjectsShape(raw)).toThrow(/unsupported shape/);
  });

  test('the CHECK survives refusal: an empty name is still rejected afterwards', () => {
    const ws = dir('ws');
    legacyWith(ws, d => d.replace('name TEXT NOT NULL,', 'name TEXT NOT NULL CHECK(length(name) > 0),'));
    expect(() => openFederation(ws)).toThrow(/unsupported shape/);
    const raw = track(new Database(join(ws, '.sams', 'federation.db')));
    expect(() => raw.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('empty', '', 'C:/empty')).toThrow(/CHECK/);
  });

  test('CONTROL: comments and spacing alone are the supported definition and migrate', () => {
    const ws = dir('ws');
    legacyWith(ws, d => d.replace('id TEXT PRIMARY KEY,', 'id   TEXT  PRIMARY KEY, -- reviewed\n   ').replace(/\r?\n\) STRICT;$/, '\n)   STRICT;'));
    const ledger = fed(ws);
    expect(classifyProjectsShape(ledger)).toEqual({ kind: 'current', activePathIndex: true });
    expect(projectRow(ledger, 'old')).toMatchObject({ name: 'old', path: 'C:/old', active: 1, missing_since: null });
  });
});

describe('audit S-D1: an unobservable database path is not absence evidence', () => {
  test('a directory at the database path is unreadable, not absent: no deactivation, flip or prune', () => {
    const ws = dir('ws'); const ledger = fed(ws);
    const p = dir('odd');
    mkdirSync(join(p, '.state', 'sams.db'), { recursive: true }); // exists, but is not a regular file
    ledger.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('oddA', 'odd', p);
    expect(readProjectIdentity(join(p, '.state', 'sams.db'))).toMatchObject({ state: 'unreadable', fingerprint: null });
    expect(deactivateStaleProjects(ledger, { now: '2026-10-01 00:00:00' })).toBe(0);
    expect(projectRow(ledger, 'oddA')).toMatchObject({ active: 1, missing_since: null });
    let error: unknown;
    try { registerProject(ledger, 'requestB', p, 'requestB'); } catch (e) { error = e; }
    expect((error as FederationIdentityError).disposition).toBe('deferred');
    expect(projectRow(ledger, 'oddA')).toMatchObject({ active: 1 });
    // An inactive row with an elapsed clock at that path is retained as unverified, not pruned.
    setRow(ledger, 'oddA', { active: 0, missing_since: '2026-08-01 00:00:00', last_accessed: '2026-07-01 00:00:00' });
    const report = pruneInactiveProjectsDetailed(ledger, { now: '2026-10-21 00:00:00' });
    expect(report).toMatchObject({ pruned: [], retainedUnverified: 1 });
    // CONTROL: a truly missing database is absent and prunes after its grace.
    rmSync(join(p, '.state'), { recursive: true });
    expect(pruneInactiveProjectsDetailed(ledger, { now: '2026-10-21 00:00:00' }).pruned).toEqual(['oddA']);
  });
});
