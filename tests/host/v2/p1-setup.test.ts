import { afterEach, expect, test, spyOn } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from '../../../src/host/v2/server.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { initializePlugin, shutdownPlugin, handleSystemTransform, type SAMSPluginState } from '../../../src/plugin/index.js';
import { EMBEDDING_HEALTH_SYMBOL_KEY } from '../../../src/core/embedding-health.js';
import * as connections from '../../../src/core/database.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { fakeHost } from './fake-host.js';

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

test('P1-T1/T8/T10: real initializer, synchronous disposer function, Location directory not canonical/cwd, no host generate', async () => {
  const f = fixture('cp107-setup');
  const host = fakeHost(f.directory, f.root);
  let state!: SAMSPluginState;
  const cleanup = await setup(host, { environment: f.environment, embeddingProvider: null, observe: (_a, s) => { state = s; } });
  cleanups.push(cleanup);
  expect(typeof cleanup).toBe('function');
  expect(state.dbPath).toBe(join(f.directory, '.state', 'sams.db'));
  expect(existsSync(join(f.root, '.state', 'sams.db'))).toBe(false);
  expect(state.sessionDb).toBeNull();
  expect(state.sessionRuntimeUnavailable).toContain('P1');
  expect(host.generationCalls).toBe(0);
  const first = cleanup();
  expect(cleanup()).toBe(first);
  await first;
  expect(host.subscriptions).toBe(0);
  expect(() => state.db!.query('SELECT 1').get()).toThrow();
});

test('P1-T2: health validation failure unwinds every acquired handle', () => {
  const f = fixture('cp107-health-unwind');
  const acquired: import('bun:sqlite').Database[] = [];
  const spies = (['openDatabase', 'openReadonly', 'openInternal'] as const).map(name => {
    const original = connections[name];
    return spyOn(connections, name).mockImplementation((path: string) => {
      const db = original(path); acquired.push(db); return db;
    });
  });
  const symbol = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, symbol);
  Object.defineProperty(globalThis, symbol, { value: { incompatible: true }, configurable: true, writable: true });
  try {
    expect(() => initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null })).toThrow();
    expect(acquired).toHaveLength(3);
    for (const db of acquired) expect(() => db.query('SELECT 1').get()).toThrow();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, symbol, descriptor);
    else Reflect.deleteProperty(globalThis, symbol);
    for (const spy of spies) spy.mockRestore();
  }
});

test('P1-T2: late metadata failure cancels timers and closes handles before rethrow', () => {
  const f = fixture('cp107-metadata-unwind');
  const activation = new Activation(f.directory);
  const host = capabilities(activation, () => {});
  const unavailable = host.sessionRuntime!;
  let db!: import('bun:sqlite').Database;
  host.sessionRuntime = input => {
    db = input.db;
    db.exec("CREATE TRIGGER cp107_fail_meta BEFORE INSERT ON project_meta BEGIN SELECT RAISE(ABORT, 'cp107 metadata failure'); END");
    return unavailable(input);
  };
  expect(() => initializePlugin({ projectPath: f.directory, environment: f.environment, embeddingProvider: null, host })).toThrow('cp107 metadata failure');
  expect(activation.abort.signal.aborted).toBe(true);
  expect(() => db.query('SELECT 1').get()).toThrow();
});

test('P1-T6: actual P1 capability seam keeps the OR predicate and initializer-only negative', async () => {
  const f = fixture('cp107-readiness');
  const realmKey = Symbol.for('dtd.sams.runtime-readiness.v1');
  const before = Object.getOwnPropertyDescriptor(globalThis, realmKey)?.value;
  let state!: SAMSPluginState;
  let activation!: Activation;
  const cleanup = await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null,
    observe: (a, s) => { activation = a; state = s; } });
  cleanups.push(cleanup);
  expect(activation.ready).toBe(false);
  const admission = (state.messageHandler as unknown as { deps: { onRuntimeReady: () => void } }).deps.onRuntimeReady;
  admission();
  expect(activation.ready).toBe(true);
  expect(activation.readinessRoute).toBe('admission');
  state.host!.readiness!.release(f.directory);
  expect(activation.ready).toBe(false);
  state.db!.prepare("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  const output = { system: [] as string[] };
  expect(handleSystemTransform(state, { sessionID: 'fixture-ready' }, output)).toBe(true);
  expect(output.system.length).toBe(1);
  expect(activation.ready).toBe(true);
  expect(activation.readinessRoute).toBe('authority');
  await cleanup();
  expect(Object.getOwnPropertyDescriptor(globalThis, realmKey)?.value).toBe(before);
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
