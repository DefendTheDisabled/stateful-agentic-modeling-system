import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants } from 'node:os';
import { setup } from '../../../src/host/v2/server.js';
import { Activation } from '../../../src/host/v2/activation.js';
import * as caps from '../../../src/host/v2/capabilities.js';
import * as connections from '../../../src/core/database.js';
import { installTemplates, resolveOpenCodeConfigDir } from '../../../src/plugin/installer.js';
import { validateEmbeddingHealthSingleton } from '../../../src/core/embedding-health.js';
import { getEmbeddingRealmGuard } from '../../../src/write/embedding-process-guard.js';
import { tryAcquireSingleFlight } from '../../../src/core/single-flight-registry.js';
import * as originalSettlement from '../../../src/host/v2/settlement.js';
import { fixture, deferred } from './p1-fixtures.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { fakeHost } from './fake-host.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const H3 = [...Object.keys(constants.signals), 'SIGBREAK', 'exit', 'beforeExit', 'uncaughtException', 'unhandledRejection'];
const listeners = () => [...new Set([...H3, ...process.eventNames().filter((event): event is string =>
  typeof event === 'string' && /^(SIG[A-Z0-9]+|exit|beforeExit|uncaughtException|unhandledRejection)$/.test(event))])]
  .sort().map(event => [event, process.listenerCount(event)]);

test('P1-T7 unit listener counts unchanged over five setup/cleanup cycles (live counts also owed at W2)', async () => {
  const before = listeners();
  for (let i = 0; i < 5; i++) {
    const f = fixture(`cp107-listeners-${i}`);
    const cleanup = await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null });
    cleanups.push(cleanup);
    expect(listeners()).toEqual(before); await cleanup(); expect(listeners()).toEqual(before);
  }
});

function prohibited(config: string): string[] {
  const paths: string[] = [];
  const visit = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name); paths.push(path); if (entry.isDirectory()) visit(path);
    }
  };
  for (const dir of ['agent', 'skills', 'plugin']) {
    const path = join(config, dir); if (existsSync(path)) paths.push(path); visit(path);
  }
  if (readFileSync(join(config, 'opencode.json'), 'utf8') !== '{"cp107":"host-config-sentinel"}') paths.push('host config changed');
  return paths;
}

test('P1-T13 four cases: missing/backfilled settings, debug, restored real installer [control: restored-installer]', async () => {
  for (const resolution of ['xdg', 'fallback'] as const) for (const mode of ['missing', 'backfill', 'debug', 'restored-installer'] as const) {
    const f = fixture(`cp107-boundary-${resolution}-${mode}`, mode === 'debug');
    const environment: NodeJS.ProcessEnv = { ...f.environment, APPDATA: join(f.root, 'roaming') };
    if (resolution === 'xdg') environment.XDG_CONFIG_HOME = join(f.root, 'xdg');
    else delete environment.XDG_CONFIG_HOME;
    const installerConfig = resolveOpenCodeConfigDir(environment);
    expect(installerConfig).not.toBe(f.config);
    mkdirSync(installerConfig, { recursive: true });
    writeFileSync(join(installerConfig, 'opencode.json'), '{"cp107":"host-config-sentinel"}');
    writeFileSync(join(f.config, 'opencode.json'), '{"cp107":"host-config-sentinel"}');
    if (mode === 'backfill') writeFileSync(join(f.config, 'sams.json'), '{"backup_enabled":false}');
    const original = caps.capabilities;
    const restore = mode === 'restored-installer' ? spyOn(caps, 'capabilities').mockImplementation((a, configure) => {
      const host = original(a, configure); host.installTemplates = () => { installTemplates(f.config); }; return host;
    }) : null;
    try {
      const cleanup = await setup(fakeHost(f.directory), { environment, embeddingProvider: null });
      cleanups.push(cleanup); await cleanup();
      expect(existsSync(join(f.config, 'sams.json'))).toBe(mode === 'backfill');
      if (mode === 'backfill') expect(readFileSync(join(f.config, 'sams.json'), 'utf8')).toBe('{"backup_enabled":false}');
      expect(prohibited(f.config).length > 0).toBe(mode === 'restored-installer');
      expect(prohibited(installerConfig)).toEqual([]);
      expect(existsSync(join(f.config, 'logs/sams/v2/lifecycle.jsonl'))).toBe(mode === 'debug');
    } finally { restore?.mockRestore(); }
  }
});

test('P1-T15 unit: generation imports preserve all realm slots, residuals, live ledgers/debug; no timers/opens/listeners [control: import-slot-replacement]', async () => {
  validateEmbeddingHealthSingleton(); getEmbeddingRealmGuard();
  const live = new Activation('cp107-import-live');
  const residual = new Activation('cp107-import-residual', () => {}, 5);
  const gate = deferred();
  const lease = tryAcquireSingleFlight('backup', 'cp107-import-path', residual.owner)!;
  residual.own(lease.key, () => { lease.release(); });
  void residual.run('import-residual', () => gate.promise);
  await residual.cleanup();
  cleanups.push(live.cleanup); cleanups.push(() => gate.resolve());
  const realm = globalThis as unknown as Record<symbol | string, unknown>;
  // Model-free fixtures for the five additional field realm carriers: import must never replace them.
  for (const [name, weak] of [['dtd.sams.embedding-broker.spaces', false], ['dtd.sams.embedding-space-health', false],
    ['dtd.sams.embedding-space-providers', true], ['dtd.sams.embedding-space-contexts', true],
    ['dtd.sams.embedding-space-unshared-compositions', true]] as const) {
    realm[Symbol.for(name)] ??= weak ? new WeakMap() : new Map();
  }
  const keys = ['dtd.sams.embedding-health.v1', 'dtd.sams.embedding-realm-guard.v1', 'dtd.sams.single-flight-registry',
    'dtd.sams.v2.settlement.v1', 'dtd.sams.v2.outage-router.v1', 'dtd.sams.runtime-readiness.v1',
    'dtd.sams.embedding-broker.spaces', 'dtd.sams.embedding-space-health', 'dtd.sams.embedding-space-providers',
    'dtd.sams.embedding-space-contexts', 'dtd.sams.embedding-space-unshared-compositions'].map(Symbol.for);
  const slots = keys.map(key => realm[key]);
  const residualIds = [...residual.registry.residuals.keys()];
  const debug = { ...(realm.__samsDebugState as object) };
  const debugRef = realm.__samsDebugState;
  const before = listeners();
  const timer = spyOn(globalThis, 'setTimeout');
  // Release item D, round 11: activation opens its read and internal connections unconfigured, then checks and configures them.
  const opens = (['openDatabase', 'openDatabaseUnconfigured', 'openReadonly', 'openInternal', 'openReadonlyUnconfigured',
    'openInternalUnconfigured'] as const).map(name => spyOn(connections, name));
  const copies = createIsolatedTestDir('cp107-import-copies');
  try {
    // Bun 1.3.14 canonicalizes query-labelled file imports (the first instrument failed
    // its positive discriminator). Copy each slot owner's source and bind its import
    // edges to the original tree. This actually re-evaluates the selected modules;
    // the host's whole-graph live-import check is still owed at W2.
    for (const file of ['host/v2/settlement.ts', 'core/debug.ts', 'core/embedding-health.ts',
      'write/embedding-process-guard.ts', 'core/single-flight-registry.ts', 'host/v2/server.ts',
      'embedding/broker/realm-slot.ts', 'embedding/space-health.ts', 'embedding/space-query.ts']) {
      const original = fileURLToPath(new URL(`../../../src/${file}`, import.meta.url));
      const source = readFileSync(original, 'utf8').replace(/((?:from\s*|import\s*(?:\(\s*)?))(['"])(\.\.?\/[^'"]+)\2/g,
        (_match, prefix: string, quote: string, specifier: string) => {
          let target = resolve(dirname(original), specifier);
          if (!existsSync(target) && target.endsWith('.js')) target = target.slice(0, -3) + '.ts';
          return `${prefix}${quote}${pathToFileURL(target).href}${quote}`;
        });
      const copy = join(copies, file.replaceAll('/', '-'));
      writeFileSync(copy, source);
      const evaluated = await import(pathToFileURL(copy).href);
      if (file === 'host/v2/settlement.ts') expect(evaluated.settlementRegistry).not.toBe(originalSettlement.settlementRegistry);
    }
    keys.forEach((key, i) => expect(realm[key]).toBe(slots[i]));
    expect([...residual.registry.residuals.keys()]).toEqual(residualIds);
    expect(live.admitting).toBe(true); expect(live.operations.size).toBe(0);
    expect(residual.registry.residuals.has(residualIds[0])).toBe(true);
    expect(realm.__samsDebugState).toBe(debugRef); expect(realm.__samsDebugState).toEqual(debug);
    expect(timer).not.toHaveBeenCalled(); for (const open of opens) expect(open).not.toHaveBeenCalled();
    expect(listeners()).toEqual(before);
  } finally { timer.mockRestore(); opens.forEach(open => open.mockRestore()); gate.resolve(); }
});
