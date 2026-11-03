/** ISC 14406 item 3: the automatic retained-nomic backstop consults all active registrations, including dormant peers. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as federation from '../../src/core/federation.js';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { reconcileVectorConsumers, type BackstopFederation, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import { arrange, migratedDb, Q } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const opened: Database[] = [], dirs: string[] = [];
let logs: any[] = [];
beforeEach(() => {
  logs = [];
  __setEmbeddingOplogSeamsForTests({ append: (_path, data) => { logs.push(...data.trim().split('\n').map(line => JSON.parse(line))); },
    ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
});
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* already closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* supervisor retries after child exit */ } }
});
const LOCAL = '11111111-1111-4111-8111-111111111111', PEER = '22222222-2222-4222-8222-222222222222';
function setup(peer8b = false) {
  const root = createIsolatedTestDir('cp108-backstop-'); dirs.push(root);
  const fed = federation.openFederation(root); opened.push(fed);
  function project(name: string, id: string) {
    const dir = join(root, name); mkdirSync(join(dir, '.state'), { recursive: true });
    const db = migratedDb(join(dir, '.state', 'sams.db')); opened.push(db);
    federation.registerProject(fed, id, dir, name);
    return db;
  }
  const local = project('local', LOCAL), peer = project('dormant-peer', PEER);
  fed.query("UPDATE projects SET last_accessed='2000-01-01 00:00:00' WHERE id=?").run(PEER);
  arrange(local, 'state', 'active');
  if (peer8b) arrange(peer, 'state', 'active');
  local.exec("UPDATE vector_consumers SET retained_at='2026-01-01 00:00:00' WHERE consumer='state'");
  const env = () => ({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] as string[] },
    mode: 'gpu' as const, canServe: () => false, vecLoaded: true, backstopFederation: { kind: 'configured' as const, root },
    now: () => new Date('2026-05-01T00:00:00Z') });
  return { local, peer, fed, root, env };
}
const retained = (db: Database) => readVectorConsumer(db, 'state')!.retained_table;
const contextEnv = (backstopFederation: BackstopFederation): SpaceSwitchEnvironment => ({
  selection: { gpuSpace: Q.spaceId, retiredSpaces: [] }, mode: 'gpu', canServe: () => false,
  vecLoaded: true, backstopFederation, now: () => new Date('2026-05-01T00:00:00Z'),
});

test('F2: known no-federation mode expires retained nomic without a federation read', () => {
  const { local } = setup();
  const reads = spyOn(federation, 'openFederationReadonly');
  try {
    reconcileVectorConsumers(local, contextEnv({ kind: 'none' }));
    expect(retained(local)).toBeNull();
    expect(reads).not.toHaveBeenCalled();
    expect(logs.filter(line => line.action === 'retained_purged')).toMatchObject([{ cause: 'backstop' }]);
    expect(logs.filter(line => line.action === 'retained_kept')).toHaveLength(0);
  } finally { reads.mockRestore(); }
});

test('F2: a configured but unreadable federation keeps nomic, not a single-project all-clear', () => {
  const { local, root } = setup(true), missing = join(root, 'no-federation');
  const reads = spyOn(federation, 'openFederationReadonly');
  try {
    reconcileVectorConsumers(local, contextEnv({ kind: 'configured', root: missing }));
    expect(retained(local)).toBe('vec_state_entries');
    expect(reads).toHaveBeenCalledWith(missing);
    expect(logs.filter(line => line.action === 'retained_kept')).toMatchObject([{ reason: 'federation_unreadable' }]);
  } finally { reads.mockRestore(); }
});

test('F2: unknown caller context keeps nomic and records that distinct cause once without a registry read', () => {
  const { local } = setup(true), e = contextEnv({ kind: 'unknown' });
  const reads = spyOn(federation, 'openFederationReadonly');
  try {
    reconcileVectorConsumers(local, e);
    reconcileVectorConsumers(local, e);
    expect(retained(local)).toBe('vec_state_entries');
    expect(reads).not.toHaveBeenCalled();
    expect(logs.filter(line => line.action === 'retained_kept')).toMatchObject([{ reason: 'federation_context_unknown' }]);
  } finally { reads.mockRestore(); }
});

test('due + nomic-active registered peer keeps the family, logs its cause once, and rechecks on the next open', () => {
  const { local, peer, env } = setup(), e = env();
  const reads = spyOn(federation, 'getRegisteredProjects');
  try {
    reconcileVectorConsumers(local, e);
    expect(retained(local)).toBe('vec_state_entries');
    expect(reads).toHaveBeenCalledTimes(1);
    expect(logs.filter(line => line.action === 'retained_kept')).toMatchObject([
      { consumer: 'state', cause: 'backstop', reason: `project=${PEER}:active_nomic` },
    ]);
    reconcileVectorConsumers(local, e); // the same open does not rescan or spam the log
    expect(reads).toHaveBeenCalledTimes(1);
    expect(logs.filter(line => line.action === 'retained_kept')).toHaveLength(1);
    arrange(peer, 'state', 'active');
    reconcileVectorConsumers(local, env()); // a fresh open rechecks
    expect(reads).toHaveBeenCalledTimes(2);
    expect(retained(local)).toBeNull();
  } finally { reads.mockRestore(); }
});

test('due + every registered peer active in 8B purges; reading peers leaves their state unchanged', () => {
  const { local, peer, env } = setup(true);
  const before = peer.query('SELECT * FROM vector_consumers').all();
  reconcileVectorConsumers(local, env());
  expect(retained(local)).toBeNull();
  expect(peer.query('SELECT * FROM vector_consumers').all()).toEqual(before);
  expect(logs.filter(line => line.action === 'retained_purged')).toMatchObject([{ consumer: 'state', cause: 'backstop' }]);
});

test('not due performs no federation-registry read, even with a nomic-active peer', () => {
  const { local, env } = setup();
  local.exec("UPDATE vector_consumers SET retained_at='2026-04-30 00:00:00' WHERE consumer='state'");
  const reads = spyOn(federation, 'getRegisteredProjects');
  try {
    reconcileVectorConsumers(local, env());
    expect(retained(local)).toBe('vec_state_entries');
    expect(reads).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  } finally { reads.mockRestore(); }
});

test('due + an unreadable/missing peer keeps nomic and names that peer in one operational line', () => {
  const { local, fed, root, env } = setup(true);
  federation.registerProject(fed, '33333333-3333-4333-8333-333333333333', join(root, 'missing-peer'), 'missing-peer');
  reconcileVectorConsumers(local, env());
  expect(retained(local)).toBe('vec_state_entries');
  expect(logs.filter(line => line.action === 'retained_kept')).toMatchObject([
    { consumer: 'state', reason: 'project=33333333-3333-4333-8333-333333333333:unreadable' },
  ]);
});

test('explicit retirement bypasses the backstop guard, even with a nomic-active peer', () => {
  const { local, env } = setup(), e = env();
  const nomic = 'nomic-embed-text-v1.5/fp16/tp1@aaaaaaaaaaaaaaaa';
  local.query("UPDATE vector_consumers SET retained_space=? WHERE consumer='state'").run(nomic);
  e.selection.retiredSpaces.push(nomic);
  const reads = spyOn(federation, 'getRegisteredProjects');
  try {
    reconcileVectorConsumers(local, e);
    expect(retained(local)).toBeNull();
    expect(reads).not.toHaveBeenCalled();
    expect(logs.filter(line => line.action === 'retained_purged')).toMatchObject([{ cause: 'retired' }]);
  } finally { reads.mockRestore(); }
});

test('due + no readable selected federation keeps the retained family, not an inferred all-clear', () => {
  const { local, root, env } = setup(true);
  reconcileVectorConsumers(local, { ...env(), backstopFederation: { kind: 'configured', root: join(root, 'no-federation') } });
  expect(retained(local)).toBe('vec_state_entries');
  expect(logs.filter(line => line.action === 'retained_kept')).toMatchObject([{ reason: 'federation_unreadable' }]);
});

test('due + a peer not yet on CP-108 keeps nomic because its consumer state cannot be read', () => {
  const { local, peer, env } = setup(true);
  peer.exec('DROP TABLE vector_consumers');
  reconcileVectorConsumers(local, env());
  expect(retained(local)).toBe('vec_state_entries');
  expect(logs.filter(line => line.action === 'retained_kept')).toMatchObject([{ reason: `project=${PEER}:unreadable` }]);
});

test('a non-nomic retained family still expires without a federation read', () => {
  const { peer: local, env } = setup(); // this fixture project is still nomic-active
  arrange(local, 'state', 'retained');
  local.exec("UPDATE vector_consumers SET retained_at='2026-01-01 00:00:00' WHERE consumer='state'");
  const reads = spyOn(federation, 'getRegisteredProjects');
  try {
    reconcileVectorConsumers(local, env());
    expect(retained(local)).toBeNull();
    expect(reads).not.toHaveBeenCalled();
  } finally { reads.mockRestore(); }
});
