import { afterEach, expect, test, spyOn } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from '../../../src/host/v2/server.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../../src/plugin/index.js';
import { EMBEDDING_HEALTH_SYMBOL_KEY } from '../../../src/core/embedding-health.js';
import * as connections from '../../../src/core/database.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { fakeHost } from './fake-host.js';
import { MockEmbeddingProvider } from '../../../src/write/embedding.js';
import * as hostCapabilities from '../../../src/host/v2/capabilities.js';
import * as readiness from '../../../src/plugin/runtime-readiness.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(label: string, debug = false) {
  const root = createIsolatedTestDir(label);
  const directory = join(root, 'project');
  const config = join(root, 'selected-home');
  mkdirSync(directory, { recursive: true });
  mkdirSync(config, { recursive: true });
  const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config };
  writeFileSync(join(directory, 'sams.json'), JSON.stringify({ federation_root: false, debug }));
  return { root, directory, config, environment };
}

test('P1-T1/T8/T10: async setup resolves to Cleanup; synchronous memoized shutdown; Location not canonical/cwd', async () => {
  const f = fixture('cp107-setup');
  const host = fakeHost(f.directory, f.root);
  const toolHook = spyOn(host.tool, 'hook');
  cleanups.push(() => { toolHook.mockRestore(); });
  let state!: SAMSPluginState;
  const cleanup = await host.mount(context => setup(context, { environment: f.environment, embeddingProvider: null, observe: (_a, s) => { state = s; } }));
  cleanups.push(cleanup);
  expect(typeof cleanup).toBe('function');
  expect(state.dbPath).toBe(join(f.directory, '.state', 'sams.db'));
  expect(existsSync(join(f.root, '.state', 'sams.db'))).toBe(false);
  expect(state.sessionDb).toBeNull();
  // P7 supplies the native runner without opening the legacy v1 session handle.
  expect(state.sessionRuntimeUnavailable).toBeUndefined();
  expect(host.generationCalls).toBe(0);
  // CP-062 V-21: pin the hooks actually registered by the shipped v2 entry,
  // not the retired v1 hook object. Check counts as well as names.
  expect([...host.hooks].map(([name, callbacks]) => [name, callbacks.length]).sort()).toEqual([
    ['compaction', 2], ['context', 2], ['fork', 1], ['generate', 1], ['prompt', 1],
  ]);
  expect(toolHook.mock.calls.map(([name]) => name)).toEqual(['execute.after']);
  const first = host.evict(); // actual stored disposer, with no replacement setup
  expect(cleanup()).toBe(first);
  await first;
  expect(host.subscriptions).toBe(0);
  expect(() => state.db!.query('SELECT 1').get()).toThrow();
});

test('P1-T2: health validation failure unwinds every acquired handle', () => {
  const f = fixture('cp107-health-unwind');
  const acquired: import('bun:sqlite').Database[] = [];
  // Release item D, round 5: the write handle is opened unconfigured, classified, then configured; round 11: the read
  // and internal handles too, each checked before its pragmas.
  const spies = (['openDatabaseUnconfigured', 'openReadonlyUnconfigured', 'openInternalUnconfigured'] as const).map(name => {
    const original = connections[name] as (path: string, ...rest: unknown[]) => import('bun:sqlite').Database;
    return spyOn(connections, name).mockImplementation(((path: string, ...rest: unknown[]) => {
      const db = original(path, ...rest); acquired.push(db); return db;
    }) as never);
  });
  const symbol = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, symbol);
  const activation = new Activation(f.directory);
  Object.defineProperty(globalThis, symbol, { value: { incompatible: true }, configurable: true, writable: true });
  try {
    expect(() => initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null,
      host: capabilities(activation, () => {}) })).toThrow();
    expect(acquired).toHaveLength(3);
    for (const db of acquired) expect(() => db.query('SELECT 1').get()).toThrow();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, symbol, descriptor);
    else Reflect.deleteProperty(globalThis, symbol);
    for (const spy of spies) spy.mockRestore();
  }
});

test('P1-T2: late metadata failure cancels an already-acquired host timer before rethrow [control: remove-unwind]', async () => {
  const f = fixture('cp107-metadata-unwind');
  let activation!: Activation;
  let db!: import('bun:sqlite').Database;
  let armed = false;
  const original = hostCapabilities.capabilities;
  const instrument = spyOn(hostCapabilities, 'capabilities').mockImplementation((a, configure) => {
    activation = a;
    const host = original(a, configure);
    const unavailable = host.sessionRuntime!;
    host.sessionRuntime = input => {
      db = input.db;
      // CP-106's recovery timer is acquired after metadata now. Exercise the same owner
      // with a real timer acquired at an earlier optional host seam, not a fake natural order.
      a.schedule('metadata-unwind-probe', 1000, () => { throw new Error('cancelled timer fired'); });
      db.exec("CREATE TRIGGER cp107_fail_meta BEFORE INSERT ON project_meta BEGIN SELECT RAISE(ABORT, 'cp107 metadata failure'); END");
      return unavailable(input);
    };
    host.installTemplates = () => { armed = a.timers.size > 0; };
    return host;
  });
  try {
    await expect(setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: new MockEmbeddingProvider() }))
      .rejects.toThrow('cp107 metadata failure');
    expect(armed).toBe(true);
    expect(activation.abort.signal.aborted).toBe(true);
    expect(activation.timers.size).toBe(0);
    expect(() => db.query('SELECT 1').get()).toThrow();
    const firings = activation.timerFirings;
    await Bun.sleep(220);
    expect(activation.timerFirings).toBe(firings);
  } finally { instrument.mockRestore(); await activation?.cleanup(); }
});

test('P1-T6: actual guarded OR, initializer-only negative and no realm writes [controls: initializer-ready/AND/realm-publish]', async () => {
  const f = fixture('cp107-readiness');
  const realmKey = Symbol.for('dtd.sams.runtime-readiness.v1');
  const peerRoot = join(f.root, 'peer-root');
  readiness.publishSamsRuntimeReadiness(peerRoot);
  const before = Object.getOwnPropertyDescriptor(globalThis, realmKey)?.value;
  const publish = spyOn(readiness, 'publishSamsRuntimeReadiness');
  const release = spyOn(readiness, 'clearSamsRuntimeReadiness');
  let state!: SAMSPluginState;
  let activation!: Activation;
  const host = fakeHost(f.directory);
  host.sessions.set('fixture-ready', { id: 'fixture-ready' });
  const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null,
    observe: (a, s) => { activation = a; state = s; } });
  cleanups.push(cleanup);
  cleanups.push(() => { publish.mockRestore(); release.mockRestore(); readiness.clearSamsRuntimeReadiness(peerRoot); });
  expect(activation.ready).toBe(false);
  const admission = (state.messageHandler as unknown as { deps: { onRuntimeReady: () => void } }).deps.onRuntimeReady;
  admission();
  expect(activation.ready).toBe(true);
  expect(activation.readinessRoute).toBe('admission');
  expect(readiness.isSamsRuntimeReady(f.directory)).toBe(false);
  state.host!.readiness!.release(f.directory);
  expect(activation.ready).toBe(false);
  state.db!.prepare("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  const output = { sessionID: 'fixture-ready', agent: 'ordinary-agent',
    system: [] as import('@sams/opencode-v2').SystemPart[], tools: {} };
  await host.request('context', output);
  expect(output.system.length).toBe(1);
  expect(activation.ready).toBe(true);
  expect(activation.readinessRoute).toBe('authority');
  await cleanup();
  expect(Object.getOwnPropertyDescriptor(globalThis, realmKey)?.value).toBe(before);
  expect(readiness.isSamsRuntimeReady(peerRoot)).toBe(true);
  expect(readiness.isSamsRuntimeReady(f.directory)).toBe(false);
  expect(publish).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();
});

test('P1-T9/T13: selected-home diagnostics; off means no owned diagnostic and no deployed artifacts', async () => {
  for (const enabled of [true, false]) {
    const f = fixture(`cp107-diagnostic-${enabled}`, enabled);
    const cleanup = await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null });
    cleanups.push(cleanup);
    await cleanup();
    const log = join(f.config, 'logs', 'sams', 'v2', 'lifecycle.jsonl');
    expect(existsSync(log)).toBe(enabled);
    if (enabled) expect(readFileSync(log, 'utf8')).toContain('cleanup-returned');
    for (const name of ['agent', 'skills', 'plugin', 'opencode.json']) expect(existsSync(join(f.config, name))).toBe(false);
  }
});
