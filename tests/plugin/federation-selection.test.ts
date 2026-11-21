/**
 * CP-stm-094 Part A — G-A: resolver, opener, binding facts and report.
 *
 * Selection precedence and the single walk; the noncreating opener (rename, file root, open race,
 * with the recursive-creation negative control); ledger-fact binding (mass-restart BUSY with an
 * existing registration keeps every write; a missing binding refuses own-ID effects and EVERY
 * federation-target write without value inspection); the lazy nonblocking retry; status.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bindFederationGuard, createCrossProjectNotification, openFederation, ownFederationBinding, readOwnBinding,
  registerProject,
} from '../../src/core/federation.js';
import { FederationRootError } from '../../src/errors.js';
import { resolveConfigDetailed } from '../../src/plugin/config.js';
import {
  describeFederationRuntime, federationFaultText, observeBindingFact, refreshRegistration, retryDeferredRegistration,
  runtimeFromSelection, selectFederationRoot, type FederationRuntime, type OwnRegistration,
} from '../../src/plugin/federation-selection.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { executeSamsSQL } from '../../src/read/tools.js';
import { getStatus } from '../../src/read/status.js';
import { writeEntry, updateEntry } from '../../src/write/tools.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { applySchema } from '../../src/core/schema.js';
import { closeCachedTargetDbs } from '../../src/core/federation.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import type { SessionContext } from '../../src/types.js';
import { stampAsWriteTarget } from '../fixtures/migration-receipt.js';

let base: string;
const roots: string[] = [];
function dir(...parts: string[]): string {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}
function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

beforeEach(() => {
  base = join(tmpdir(), `cp094-a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(base, { recursive: true });
  roots.push(base);
});
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ─── Selection ──────────────────────────────────────────────

describe('G-A selection precedence (one walk, explicit selections terminal)', () => {
  test('config layers: project > OPENCODE_CONFIG_DIR > installation; provenance names the winning file', () => {
    const xdg = dir('xdg'); const custom = dir('custom'); const project = dir('proj');
    const [a, b, c] = [dir('ws-a'), dir('ws-b'), dir('ws-c')];
    mkdirSync(join(xdg, 'opencode'), { recursive: true });
    writeFileSync(join(xdg, 'opencode', 'sams.json'), JSON.stringify({ federation_root: a }));
    writeFileSync(join(custom, 'sams.json'), JSON.stringify({ federation_root: b }));
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: c }));
    const env = { XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: custom };

    const pick = () => {
      const detail = resolveConfigDetailed(project, env);
      return { detail, selection: selectFederationRoot({
        configRoot: detail.config.federation_root, configSource: detail.federationRootSource, startDir: project, environment: env,
      }) };
    };
    let { detail, selection } = pick();
    expect(selection).toMatchObject({ kind: 'selected', root: c, source: { kind: 'config', layer: 'project', file: join(project, 'sams.json') } });
    // Provenance is not a fabricated config key.
    expect(Object.keys(detail.config)).not.toContain('federationRootSource');

    writeFileSync(join(project, 'sams.json'), JSON.stringify({}));
    ({ selection } = pick());
    expect(selection).toMatchObject({ kind: 'selected', root: b, source: { layer: 'custom' } });

    writeFileSync(join(custom, 'sams.json'), JSON.stringify({ federation_root: '' })); // empty: existing merge semantics keep base
    ({ selection } = pick());
    expect(selection).toMatchObject({ kind: 'selected', root: a, source: { layer: 'installation' } });

    writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: null }));
    ({ selection } = pick());
    expect(selection).toMatchObject({ kind: 'disabled', source: { layer: 'project' } });
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false }));
    ({ selection } = pick());
    expect(selection.kind).toBe('disabled');
  });

  test('config beats environment; the old DTD alias is no longer read; an empty variable is no selection', () => {
    const project = dir('p'); const [a, b, c] = [dir('a'), dir('b'), dir('c')];
    expect(selectFederationRoot({ configRoot: a, startDir: project, environment: { SAMS_WORKSPACE_ROOT: b } }))
      .toMatchObject({ kind: 'selected', root: a, source: { kind: 'config' } });
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: { SAMS_WORKSPACE_ROOT: b, SAMS_DTD_ROOT: c } }))
      .toMatchObject({ kind: 'selected', root: b, source: { kind: 'environment', variable: 'SAMS_WORKSPACE_ROOT' } });
    // Release item L (K-06): SAMS_DTD_ROOT alone selects nothing; with no marker the project is unconfigured.
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: { SAMS_DTD_ROOT: c } }))
      .toEqual({ kind: 'unconfigured' });
    // Empty variable: no environment selection, the walk decides.
    mkdirSync(join(project, '.sams'));
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: { SAMS_WORKSPACE_ROOT: '', SAMS_DTD_ROOT: c } }))
      .toMatchObject({ kind: 'selected', root: project, source: { kind: 'marker', marker: '.sams' } });
  });

  test('a valid explicit selection beats a nearer marker; the nearest bare marker beats an outer database in the same walk', () => {
    const outer = dir('outer'); dir('outer', '.sams'); writeFileSync(join(outer, '.sams', 'federation.db'), '');
    const inner = dir('outer', 'inner'); dir('outer', 'inner', '.sams');
    const project = dir('outer', 'inner', 'proj');
    const explicit = dir('elsewhere');
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: { SAMS_WORKSPACE_ROOT: explicit } }))
      .toMatchObject({ kind: 'selected', root: explicit });
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: {} }))
      .toMatchObject({ kind: 'selected', root: inner, source: { kind: 'marker', marker: '.sams' } });
    // The start directory itself is the first level inspected.
    dir('outer', 'inner', 'proj', '.sams');
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: {} }))
      .toMatchObject({ kind: 'selected', root: project });
  });

  test('a missing/file explicit root is terminal unavailable: no walk to a nearby marker, no other variable', () => {
    const marked = dir('marked'); dir('marked', '.sams'); const project = dir('marked', 'proj');
    const missing = join(base, 'renamed-away');
    const file = join(base, 'a-file'); writeFileSync(file, 'x');
    expect(selectFederationRoot({ configRoot: missing, startDir: project, environment: {} }))
      .toMatchObject({ kind: 'unavailable', root: missing, problem: 'missing_root', source: { kind: 'config' } });
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: { SAMS_WORKSPACE_ROOT: missing, SAMS_DTD_ROOT: marked } }))
      .toMatchObject({ kind: 'unavailable', root: missing, source: { kind: 'environment', variable: 'SAMS_WORKSPACE_ROOT' } });
    expect(selectFederationRoot({ configRoot: file, startDir: project, environment: {} }))
      .toMatchObject({ kind: 'unavailable', problem: 'root_not_directory' });
    // Control: without the explicit selection the same start directory walks to the marker.
    expect(selectFederationRoot({ configRoot: undefined, startDir: project, environment: {} }))
      .toMatchObject({ kind: 'selected', root: marked });
  });
});

// ─── Opener ─────────────────────────────────────────────────

describe('G-A noncreating opener', () => {
  test('physical workspace rename: the old pointer is unavailable, the old tree is not recreated, the moved ledger is byte-preserved', () => {
    const ws = dir('ws'); const moved = join(base, 'ws-moved');
    const fed = openFederation(ws); registerProject(fed, 'p-1', dir('p1'), 'p1'); fed.exec('PRAGMA wal_checkpoint(TRUNCATE)'); fed.close();
    renameSync(ws, moved);
    const before = sha(join(moved, '.sams', 'federation.db'));
    expect(() => openFederation(ws)).toThrow(FederationRootError);
    expect(existsSync(ws)).toBe(false);
    expect(sha(join(moved, '.sams', 'federation.db'))).toBe(before);
  });

  test('negative control: recursive creation (the replaced opener) recreates the stale root, so the check discriminates', () => {
    const missing = join(base, 'gone');
    mkdirSync(join(missing, '.sams'), { recursive: true });
    expect(existsSync(missing)).toBe(true);
  });

  test('an existing workspace with no .sams, or .sams without a database, still bootstraps', () => {
    const fresh = dir('fresh');
    openFederation(fresh).close();
    expect(existsSync(join(fresh, '.sams', 'federation.db'))).toBe(true);
    const marker = dir('marker'); dir('marker', '.sams');
    openFederation(marker).close();
    expect(existsSync(join(marker, '.sams', 'federation.db'))).toBe(true);
  });

  test('a file at the root, or a file named .sams, is refused with nothing created', () => {
    const file = join(base, 'root-file'); writeFileSync(file, 'x');
    expect(() => openFederation(file)).toThrow(/not a directory/);
    const ws = dir('ws2'); writeFileSync(join(ws, '.sams'), 'x');
    try { openFederation(ws); throw new Error('expected refusal'); }
    catch (error) { expect(error).toBeInstanceOf(FederationRootError); expect((error as FederationRootError).problem).toBe('marker_not_directory'); }
  });

  test('open race: the workspace removed after validation fails the open and is not recreated', () => {
    // The opener's only directory creation is a NONrecursive mkdir of `.sams` inside the root;
    // it is the guard. Removing the root between validation and creation must fail closed.
    const ws = dir('race');
    let removed = false;
    expect(() => openFederation(ws, { afterValidation: () => { rmSync(ws, { recursive: true, force: true }); removed = true; } }))
      .toThrow(FederationRootError);
    expect(removed).toBe(true);
    expect(existsSync(ws)).toBe(false);
    // Same seam, renamed instead of removed: the moved tree is untouched and nothing is recreated.
    const ws2 = dir('race2'); const moved = join(base, 'race2-moved');
    expect(() => openFederation(ws2, { afterValidation: () => renameSync(ws2, moved) })).toThrow(FederationRootError);
    expect(existsSync(ws2)).toBe(false);
    expect(existsSync(join(moved, '.sams'))).toBe(false);
  });
});

// ─── Binding facts ──────────────────────────────────────────

const session: SessionContext = {
  session_id: 'ses-cp094-a', project_path: '/p', session_index: 1, session_injected: false, agent_name: 'tester',
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0,
  context_peak_pct: null, last_activity_at: new Date().toISOString(), recent_term_windows: new Map(), recentTurns: [],
  last_critical_check_at: null, message_count: 0,
};

/** Federation-target write SQL in literal, parameter and expression/subquery forms across allowed tables. */
let formSeq = 900;
const WRITE_FORMS: Array<{ readonly query: string; readonly params?: unknown[]; tables: string[] }> = [
  { get query() { formSeq += 1; return `INSERT INTO registry_entries (entry_type, type_seq, title, content, created_in_project) VALUES ('todo', ${formSeq}, 't', 'c', 'own-uuid')`; }, tables: ['registry_entries'] },
  { query: 'INSERT INTO registry_entries (entry_type, type_seq, title, content, created_in_project) VALUES (?, ?, ?, ?, ?)', get params() { formSeq += 1; return ['idea', formSeq, 't', 'c', 'someone-else']; }, tables: ['registry_entries'] },
  { get query() { formSeq += 1; return `INSERT INTO project_groups (name, description) VALUES (lower('GROUP-' || '${formSeq}'), (SELECT 'computed'))`; }, tables: ['project_groups'] },
  { query: "UPDATE project_groups SET description = 'x' WHERE name = 'nothing'", tables: ['project_groups'] },
];

function fedWrite(db: Database, fed: Database, form: (typeof WRITE_FORMS)[number]) {
  return executeSamsSQL(db, db, {
    query: form.query, params: form.params as never, target: 'federation', mode: 'write', write_tables: form.tables, reason: 'cp094 G-A',
  }, session, fed);
}

describe('G-A ledger-fact binding', () => {
  let db: Database; let fed: Database; let wsRoot: string; let projectPath: string; let runtime: FederationRuntime;
  const own = (): OwnRegistration => ({ projectId: 'own-uuid', projectPath, projectName: 'own' });

  beforeEach(() => {
    ({ db } = createTestDb()); seedProjectMeta(db);
    db.prepare("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'own-uuid')").run();
    wsRoot = dir('ledger'); projectPath = dir('own-project');
    fed = openFederation(wsRoot);
    runtime = runtimeFromSelection({ kind: 'unconfigured' });
    runtime.current = {
      state: 'selected', root: wsRoot, dbPath: fed.filename, source: { kind: 'environment', variable: 'SAMS_WORKSPACE_ROOT' },
      registration: { binding: 'unknown', refresh: 'refused', reason: null, cause: 'other' },
    };
    bindFederationGuard(fed, { projectId: 'own-uuid', projectPath, onFact: fact => observeBindingFact(runtime, fact) });
  });
  afterEach(() => { try { fed.close(); } catch { /* */ } cleanupDb(db); });

  function holdLock(): Database {
    const holder = new Database(fed.filename);
    holder.exec('PRAGMA busy_timeout = 0'); holder.exec('BEGIN IMMEDIATE');
    return holder;
  }

  test('mass-restart BUSY with an existing active own-ID/path row: refresh deferred, every write keeps working, no fault', () => {
    registerProject(fed, 'own-uuid', projectPath, 'own'); registerProject(fed, 'peer', dir('peer'), 'peer');
    for (let attempt = 0; attempt < 3; attempt++) {
      const holder = holdLock();
      const facts = attempt === 0 ? refreshRegistration(runtime, fed, own(), { busyWaitMs: 0 })
        : (retryDeferredRegistration(runtime, fed, own()), (runtime.current as { registration: unknown }).registration);
      holder.exec('ROLLBACK'); holder.close();
      expect(facts).toMatchObject({ binding: 'active', refresh: 'deferred' });
      expect(federationFaultText(runtime)).toBeNull();
      for (const form of WRITE_FORMS) expect(() => fedWrite(db, fed, form)).not.toThrow();
      expect(ownFederationBinding(fed)).toEqual({ allowed: true });
      createCrossProjectNotification(fed, 'own-uuid', 'peer', 't', 'e', 'a');
    }
    expect(describeFederationRuntime(runtime)).toMatchObject({
      state: 'selected', registration: { binding: 'active', refresh: 'deferred',
        explanation: 'Federation refresh deferred; existing registration in use. No operations are refused for this refresh failure.' },
    });
    // The refresh is retried lazily, nonblocking, with the connection's own wait restored; success clears it.
    const timeoutBefore = Object.values(fed.query('PRAGMA busy_timeout').get() as object)[0];
    expect(retryDeferredRegistration(runtime, fed, own())).toBe('refreshed');
    expect(Object.values(fed.query('PRAGMA busy_timeout').get() as object)[0]).toBe(timeoutBefore);
    expect((runtime.current as { registration: { refresh: string } }).registration.refresh).toBe('current');
  });

  test('missing binding (new project, BUSY at first registration): own-ID effects and EVERY federation write refuse; reads/other targets continue', async () => {
    const peerPath = dir('peer2');
    mkdirSync(join(peerPath, '.state'), { recursive: true });
    const peerDb = new Database(join(peerPath, '.state', 'sams.db')); peerDb.close();
    registerProject(fed, 'peer', peerPath, 'peer');
    const holder = holdLock();
    const facts = refreshRegistration(runtime, fed, own(), { busyWaitMs: 0 });
    holder.exec('ROLLBACK'); holder.close();
    expect(facts).toMatchObject({ binding: 'absent', refresh: 'deferred', cause: 'registration_lock' });
    for (const form of WRITE_FORMS) expect(() => fedWrite(db, fed, form)).toThrow(/FEDERATION_REGISTRATION_REQUIRED/);
    const ledgerRows = fed.query('SELECT COUNT(*) AS n FROM registry_entries').get() as { n: number };
    expect(ledgerRows.n).toBe(0);
    // Reads of the federation and project-target writes continue.
    expect(executeSamsSQL(db, db, { query: 'SELECT id FROM projects', target: 'federation', mode: 'read' }, session, fed, fed).rows).toHaveLength(1);
    expect(() => executeSamsSQL(db, db, {
      query: "UPDATE project_meta SET value = 'x' WHERE key = 'project_name'", target: 'project', mode: 'write',
      write_tables: ['project_meta'], reason: 'cp094 local write',
    }, session, fed)).not.toThrow();
    // The fault names the restriction and the lock recovery line.
    const fault = federationFaultText(runtime)!;
    expect(fault.text).toContain('has not confirmed an active registration for this project at this path');
    expect(fault.text).toContain('SAMS retries registration in maintenance');
    // A lazy retry that succeeds lifts the restriction live.
    expect(retryDeferredRegistration(runtime, fed, own())).toBe('refreshed');
    expect(() => fedWrite(db, fed, WRITE_FORMS[0])).not.toThrow();
    expect(federationFaultText(runtime)).toBeNull();
  });

  test('inactive, wrong-path and unreadable bindings are not confirmations', () => {
    registerProject(fed, 'own-uuid', dir('elsewhere'), 'own');
    expect(readOwnBinding(fed, 'own-uuid', projectPath)).toBe('absent');
    registerProject(fed, 'own-uuid', projectPath, 'own');
    expect(readOwnBinding(fed, 'own-uuid', projectPath)).toBe('active');
    expect(readOwnBinding(fed, 'own-uuid', projectPath.toUpperCase()))
      .toBe(process.platform === 'win32' ? 'active' : 'absent');
    fed.prepare('UPDATE projects SET active = 0 WHERE id = ?').run('own-uuid');
    expect(ownFederationBinding(fed)).toEqual({ allowed: false, fact: 'absent' });
    expect((runtime.current as { registration: { binding: string } }).registration.binding).toBe('absent');
    const closed = new Database(':memory:'); closed.close();
    expect(readOwnBinding(closed, 'own-uuid', projectPath)).toBe('unknown');
  });

  test('a refused optional notification never reverses the committed cross-project write; it is reported in warnings', async () => {
    const targetPath = dir('target');
    mkdirSync(join(targetPath, '.state'), { recursive: true });
    const targetSeed = new Database(join(targetPath, '.state', 'sams.db'), { create: true });
    targetSeed.exec('PRAGMA journal_mode = WAL'); targetSeed.exec('PRAGMA foreign_keys = ON');
    applySchema(targetSeed);
    stampAsWriteTarget(targetSeed); // release item D: the gate refuses an unstamped target
    for (const [key, value] of [['project_id', 'target'], ['project_name', 'Target'], ['entry_sequence', '0'], ['session_counter', '0']]) {
      targetSeed.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(key, value);
    }
    targetSeed.close();
    registerProject(fed, 'target-uuid', targetPath, 'target');
    // Own project NOT registered → binding absent.
    const result = await writeEntry(db, {
      type: 'observation', title: 'cross write', content: 'Cross-project observation content for CP-094.', target_project: 'target-uuid',
    } as never, null, session, fed, 'own-uuid');
    expect(result.action).toBe('CREATE');
    expect(result.warnings?.join(' ')).toContain('FEDERATION_REGISTRATION_REQUIRED');
    expect((fed.query('SELECT COUNT(*) AS n FROM cross_project_notifications').get() as { n: number }).n).toBe(0);
    // With the binding confirmed, the same path sends the notification and adds no warning.
    registerProject(fed, 'own-uuid', projectPath, 'own');
    const update = await updateEntry(db, {
      entry_id: result.entry_id, version: 1, content: 'Cross-project observation content, revised for CP-094.',
      target_project: 'target-uuid', reason: 'cp094',
    } as never, null, session, fed);
    expect(update.warnings?.join(' ') ?? '').not.toContain('FEDERATION_REGISTRATION_REQUIRED');
    expect((fed.query('SELECT COUNT(*) AS n FROM cross_project_notifications').get() as { n: number }).n).toBe(1);
    closeCachedTargetDbs();
  });
});

// ─── Plugin startup and status ──────────────────────────────

describe('G-A plugin startup and sams_status', () => {
  let state: SAMSPluginState | null = null;
  afterEach(() => { if (state) shutdownPlugin(state); state = null; });

  function start(project: string, overrides: NodeJS.ProcessEnv): SAMSPluginState {
    state = initializePlugin({
      projectPath: project, embeddingProvider: new MockEmbeddingProvider(),
      environment: { ...buildCurrentIsolatedChildEnvironment(), ...overrides },
    });
    return state;
  }

  test('a stale explicit pointer: local operation, no federation handle, no recreated tree, status reports unavailable', async () => {
    const project = dir('proj-stale'); const missing = join(base, 'old-workspace-name');
    const s = start(project, { SAMS_WORKSPACE_ROOT: missing });
    expect(s.federationDb).toBeNull();
    expect(existsSync(missing)).toBe(false);
    expect(s.federation.current).toMatchObject({ state: 'unavailable', root: missing, cause: 'root' });
    const report = (await getStatus({ readDb: s.readDb!, federationDb: null, federation: s.federation, projectPath: project, embeddingProvider: null }, {})).projects[0] as Record<string, any>;
    expect(report.federation).toMatchObject({ state: 'unavailable', root: missing, selected_by: 'environment variable SAMS_WORKSPACE_ROOT' });
    expect(report.anomalies.join('\n')).toContain('Federation connection unavailable');
    expect(federationFaultText(s.federation)!.text).toContain('Correct the setting or restore/mount an accessible workspace directory');
  });

  test('mass-restart BUSY at startup with an existing registration: handles kept, binding active, no fault', async () => {
    const ws = dir('ws-busy'); const project = dir('proj-busy');
    const first = start(project, { SAMS_WORKSPACE_ROOT: ws });
    expect(first.federation.current).toMatchObject({ state: 'selected', registration: { binding: 'active', refresh: 'current' } });
    shutdownPlugin(first); state = null;
    const holder = new Database(join(ws, '.sams', 'federation.db'));
    holder.exec('PRAGMA busy_timeout = 0'); holder.exec('BEGIN IMMEDIATE');
    try {
      const second = start(project, { SAMS_WORKSPACE_ROOT: ws });
      expect(second.federationDb).not.toBeNull();
      expect(second.federation.current).toMatchObject({ state: 'selected', registration: { binding: 'active', refresh: 'deferred' } });
      expect(federationFaultText(second.federation)).toBeNull();
    } finally { holder.exec('ROLLBACK'); holder.close(); }
    const report = (await getStatus({ readDb: state!.readDb!, federationDb: state!.federationDb, federation: state!.federation,
      projectPath: project, embeddingProvider: null }, {})).projects[0] as Record<string, any>;
    expect(report.federation.registration.explanation).toContain('existing registration in use');
  }, 20_000);
});
