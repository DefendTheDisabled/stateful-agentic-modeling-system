/**
 * CP-stm-132 minimum Part A: sams_status's report-only inventory of the federation's search spaces (federation.search_spaces).
 * Author: Partner-Opus (ses_e1c8cbb72ffe61oLYOCOvMhinV) 2026-11-16T02:32-06:00
 *
 *   bun run test -- tests/read/cp132-status-spaces.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { federationSearchSpaces, getStatus, SPACE_INVENTORY_BUSY_MS } from '../../src/read/status.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { arrange, migratedDb, Q } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const opened = new Set<Database>();
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
afterEach(() => { for (const db of opened) db.close(); opened.clear(); });

type Role = '8b' | 'nomic' | 'retained-8b';
function member(root: string, name: string, role: Role, journal: 'wal' | 'delete' = 'wal') {
  const dir = join(root, name); mkdirSync(join(dir, '.state'), { recursive: true });
  const path = join(dir, '.state', 'sams.db');
  const db = own(migratedDb(path));
  if (journal === 'delete') db.exec('PRAGMA journal_mode=DELETE');
  if (role !== 'nomic') for (const consumer of ['state', 'files'] as const) arrange(db, consumer, role === '8b' ? 'active' : 'retained');
  return { dir, path, db };
}
const activeSpace = (db: Database, consumer: string) =>
  db.query<{ s: string | null }, [string]>('SELECT active_space AS s FROM vector_consumers WHERE consumer=?').get(consumer)!.s;

describe('CP-132 federationSearchSpaces', () => {
  test('every project on the 8B, each keeping its retained nomic family: nothing is off-space and no anomaly is added', () => {
    const root = createIsolatedTestDir('cp132-status-all-'), fed = own(openFederation(root)), anomalies: string[] = [];
    const home = member(root, 'home', '8b');
    for (const [id, name] of [['a1', 'alpha'], ['b2', 'beta']]) { const m = member(root, name!, '8b'); registerProject(fed, id!, m.dir, name!); }
    registerProject(fed, 'home-id', home.dir, 'home');
    expect(activeSpace(home.db, 'state')).toBe(Q.spaceId);
    expect(home.db.query("SELECT retained_table FROM vector_consumers WHERE consumer='state'").get()).not.toEqual({ retained_table: null });
    const opens: string[] = [];
    const report = federationSearchSpaces(fed, { uuid: 'home-id', db: home.db }, anomalies, (f, id) => {
      opens.push(id); const m = new Database(join(root, id === 'a1' ? 'alpha' : 'beta', '.state', 'sams.db'), { readonly: true }); return m; });
    expect(opens.sort()).toEqual(['a1', 'b2']); // the own project is read from its open handle, not reopened
    expect(report).toEqual({ entries: { space: Q.spaceId, on_space: 3, off_space: [] }, files: { space: Q.spaceId, on_space: 3, off_space: [] }, unreadable: [] });
    expect(anomalies).toEqual([]);
  });

  test('off-space and unreadable projects are listed separately, with one anomaly line each', () => {
    const root = createIsolatedTestDir('cp132-status-mixed-'), fed = own(openFederation(root)), anomalies: string[] = [];
    const home = member(root, 'home', '8b');
    registerProject(fed, 'home-id', home.dir, 'home');
    registerProject(fed, 'ok-id', member(root, 'ok', '8b').dir, 'ok');
    const cli = member(root, 'cli', 'nomic'); registerProject(fed, 'cli-id', cli.dir, 'cli');
    const back = member(root, 'back', 'retained-8b'); registerProject(fed, 'back-id', back.dir, 'back');
    // A registered project whose database file is absent (the moved `cli` folder of read 4).
    const gone = join(root, 'gone'); mkdirSync(gone, { recursive: true }); registerProject(fed, 'gone-id', gone, 'gone');
    const report = federationSearchSpaces(fed, { uuid: 'home-id', db: home.db }, anomalies) as any;
    const nomicState = activeSpace(cli.db, 'state'), nomicFiles = activeSpace(cli.db, 'files');
    expect(report.entries).toEqual({ space: Q.spaceId, on_space: 2, off_space: [
      { project: 'back', project_id: 'back-id', active_space: activeSpace(back.db, 'state') },
      { project: 'cli', project_id: 'cli-id', active_space: nomicState }] });
    expect(report.files.off_space.map((m: any) => [m.project, m.active_space])).toEqual([['back', activeSpace(back.db, 'files')], ['cli', nomicFiles]]);
    expect(report.unreadable).toEqual([{ project: 'gone', project_id: 'gone-id', reason: 'Project database not found: gone' }]);
    expect(anomalies).toEqual([
      'Entries of 2 federation projects are not on Qwen3-8B, which 2 of 4 readable projects use: back (nomic), cli (nomic). '
        + 'A multi-project sams_search that includes any of them uses no Qwen3-8B meaning for any project it searches: nomic meaning where available, otherwise words only.',
      'Files of 2 federation projects are not on Qwen3-8B, which 2 of 4 readable projects use: back (nomic), cli (nomic). '
        + 'A multi-project file_search in which any of them has files matching its filters uses no Qwen3-8B meaning for any project it searches: nomic meaning where available, otherwise words only.',
      'Space metadata of 1 federation project could not be read for this status: gone (Project database not found: gone). '
        + 'A multi-project sams_search that cannot open one of them uses no Qwen3-8B meaning for any project.',
    ]);
  });

  test('a project held under an exclusive lock is unreadable within 0.5 s and the report still renders', () => {
    const root = createIsolatedTestDir('cp132-status-lock-'), fed = own(openFederation(root)), anomalies: string[] = [];
    const home = member(root, 'home', '8b'); registerProject(fed, 'home-id', home.dir, 'home');
    const locked = member(root, 'locked', '8b', 'delete'); registerProject(fed, 'locked-id', locked.dir, 'locked');
    locked.db.exec('BEGIN EXCLUSIVE');
    try {
      const started = performance.now();
      const report = federationSearchSpaces(fed, { uuid: 'home-id', db: home.db }, anomalies) as any;
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(500);
      expect(elapsed).toBeGreaterThanOrEqual(SPACE_INVENTORY_BUSY_MS * 0.8); // it did wait, briefly
      expect(report.unreadable).toHaveLength(1);
      expect(report.unreadable[0]).toMatchObject({ project: 'locked', project_id: 'locked-id' });
      expect(report.entries).toEqual({ space: Q.spaceId, on_space: 1, off_space: [] });
    } finally { locked.db.exec('ROLLBACK'); }
  });

  test('no project on a qualified space: no space, no off-space list, no anomaly', () => {
    const root = createIsolatedTestDir('cp132-status-legacy-'), fed = own(openFederation(root)), anomalies: string[] = [];
    const home = member(root, 'home', 'nomic'); registerProject(fed, 'home-id', home.dir, 'home');
    registerProject(fed, 'x-id', member(root, 'x', 'nomic').dir, 'x');
    expect(federationSearchSpaces(fed, { uuid: 'home-id', db: home.db }, anomalies)).toEqual({
      entries: { space: null, on_space: 0, off_space: [] }, files: { space: null, on_space: 0, off_space: [] }, unreadable: [] });
    expect(anomalies).toEqual([]);
  });

  test('an unreadable ledger is unknown, not an empty inventory', () => {
    const broken = own(new Database(':memory:')), anomalies: string[] = [];
    expect(federationSearchSpaces(broken, { uuid: null, db: broken }, anomalies)).toBe('unknown');
    expect(anomalies).toEqual([]);
  });
});

describe('CP-132 sams_status wiring', () => {
  let state: SAMSPluginState | null = null;
  afterEach(() => { if (state) shutdownPlugin(state); state = null; });
  test('a selected federation reports search_spaces beside its ledger; an off-space member adds its anomaly', async () => {
    const ws = createIsolatedTestDir('cp132-status-ws-'), project = join(ws, 'proj'); mkdirSync(project, { recursive: true });
    state = initializePlugin({ projectPath: project, embeddingProvider: null,
      environment: { ...buildCurrentIsolatedChildEnvironment(), SAMS_WORKSPACE_ROOT: ws } });
    expect(state.federation.current).toMatchObject({ state: 'selected' });
    const status = async () => (await getStatus({ readDb: state!.readDb!, federationDb: state!.federationDb, federation: state!.federation,
      projectPath: project, embeddingProvider: null }, {})).projects[0] as Record<string, any>;
    const alone = await status();
    expect(alone.federation.ledger).toBeDefined();
    expect(alone.federation.search_spaces).toMatchObject({ unreadable: [] });
    expect(alone.anomalies.join('\n')).not.toContain('federation project');
    // A peer on the 8B makes the space; the plugin's own fresh project is then the off-space one.
    const peer = member(ws, 'peer8b', '8b'); registerProject(state.federationDb!, 'peer-id', peer.dir, 'peer8b');
    const mixed = await status();
    expect(mixed.federation.search_spaces.entries).toMatchObject({ space: Q.spaceId, on_space: 1 });
    expect(mixed.federation.search_spaces.entries.off_space.map((m: any) => m.project)).toEqual(['proj']);
    expect(mixed.anomalies.join('\n')).toContain('Entries of 1 federation project are not on Qwen3-8B');
  }, 30_000);
});
