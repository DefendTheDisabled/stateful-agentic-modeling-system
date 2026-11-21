/** CP107 P3d real-Core lane. Author: Associate-GPT. No server, provider or production home. */
// Edited by: Partner-GPT 2026-11-09T14:29:09-06:00 — packet-g binds the lead's owned Core011c checkout; the full native fixture/property oracle is unchanged.
import { expect } from 'bun:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPathInsideIsolationRoot, getCurrentIsolationRoot } from '../../isolation/harness.js';
import { opencodeCore, rootOf, skipWithout } from '../../fixtures/external-material.js';

/** The OpenCode checkout these real-Core tests load (SAMS_TEST_OPENCODE_CORE), or null. */
export const CORE = opencodeCore();
/** True when a real-Core test file must skip; prints the reason once for that file. */
export const skipWithoutCore = (testFile: string) => skipWithout(CORE, testFile, 'real-Core tests');

export const CORE_PIN = process.env.CP107_P3A_CORE_PIN ?? '011c55d8aef8f91995890100bc42dc80c2c445f2';
export const served = { providerID: 'fixture', id: 'served' };
export const other = { providerID: 'fixture', id: 'other' };
export const tokens = { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } };
export const failure = { type: 'unknown', message: 'P3-T16 isolated fixture failure' };

async function loadCore() {
  const root = getCurrentIsolationRoot(); // Refuse unsupervised execution BEFORE importing Core's globals.
  for (const name of ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'OPENCODE_CONFIG_DIR', 'OPENCODE_DB', 'TEMP', 'TMP', 'TMPDIR']) {
    if (!process.env[name]) throw new Error(`Missing isolated ${name}`);
    assertPathInsideIsolationRoot(process.env[name]!, root);
  }
  process.env.OPENCODE_TEST_HOME = process.env.HOME;
  expect(['1.3.14', '1.4.2', '1.4.4']).toContain(Bun.version); // The qualified runtimes; 1.4.4 is the release gate.
  if (!/^[0-9a-f]{40}$/.test(CORE_PIN)) throw new Error('An explicit full Core qualification pin is required');
  const host = rootOf(CORE);
  const pin = Bun.spawnSync(['git', '-C', host, 'rev-parse', 'HEAD'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdout: 'pipe', stderr: 'pipe' });
  expect(pin.exitCode).toBe(0); expect(pin.stdout.toString().trim()).toBe(CORE_PIN);
  const status = Bun.spawnSync(['git', '-C', host, 'diff', '--name-only', 'HEAD', '--', 'packages/core', 'packages/plugin',
    'packages/schema', 'packages/ai', 'packages/util'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdout: 'pipe', stderr: 'pipe' });
  expect(status.exitCode).toBe(0); expect(status.stdout.toString().trim()).toBe('');
  const from = join(host, 'packages/core/test/plugin');
  const load = (name: string) => import(pathToFileURL(Bun.resolveSync(name, from)).href);
  // Resolve EVERYTHING through this installed Core graph, including Effect and the Promise adapter.
  const names = {
    effect: 'effect', http: 'effect/http', Plugin: '@opencode/core/plugin', PluginHost: '@opencode/core/plugin/host',
    PluginPromise: '@opencode/core/plugin/promise', Bus: '@opencode/core/bus', Database: '@opencode/core/database/database',
    SessionEvent: '@opencode/core/session/event', SessionMessage: '@opencode/core/session/message',
    Session: '@opencode/core/session', SessionTransfer: '@opencode/core/session/transfer', SessionInbox: '@opencode/core/session/inbox',
    SessionHistory: '@opencode/core/session/history', Global: '@opencode/util/global', Location: '@opencode/core/location',
    Config: '@opencode/core/config', Npm: '@opencode/util/npm', Mcp: '@opencode/core/mcp/index', Generate: '@opencode/core/generate',
    SessionExecution: '@opencode/core/session/execution', AppNodeBuilder: '@opencode/core/effect/app-node-builder',
    LayerNode: '@opencode/util/effect/layer-node', PluginHooks: '@opencode/core/plugin/hooks', Instance: '@opencode/core/instance/service',
    SqlTables: '@opencode/core/session/sql', SessionBlob: '@opencode/core/session/blob', SessionStored: '@opencode/core/session/stored',
    AcfContextEvent: '@opencode/schema/acf-context-event', ContextHandover: '@opencode/core/acf/context/handover',
  };
  const m: Record<string, any> = {};
  await Promise.all(Object.entries(names).map(async ([key, name]) => {
    const mod = await load(name); m[key] = ['effect', 'http', 'SqlTables'].includes(key) ? mod : mod[key];
  }));
  const location = await import(pathToFileURL(join(host, 'packages/core/test/fixture/location.ts')).href);
  const mcp = await import(pathToFileURL(join(host, 'packages/core/test/fixture/mcp.ts')).href);
  const { toLLMMessages } = await import(pathToFileURL(join(host, 'packages/core/src/session/runner/to-llm-message.ts')).href);
  return { ...m, root, toLLMMessages, tempLocationLayer: location.tempLocationLayer, emptyMcpLayer: mcp.emptyMcpLayer } as Record<string, any>;
}
export type Core = Awaited<ReturnType<typeof loadCore>>;
let loaded: Promise<Core> | undefined;

/** Same fixture replacements as Core test/plugin/fixture.ts, with Transfer added to the SAME graph/DB. */
export async function realCore(body: (m: Core, host: any, ctx: any) => any, options: { localInstance?: boolean; databasePath?: string } = {}) {
  const m = await (loaded ??= loadCore()), { Effect: E, Layer } = m.effect;
  if (options.databasePath) assertPathInsideIsolationRoot(options.databasePath, m.root);
  const npm = Layer.succeed(m.Npm.Service, m.Npm.Service.of({
    add: (name: string) => E.succeed({ directory: '', name }), resolve: (name: string) => E.succeed({ directory: '', name }),
    check: () => E.succeed(false), update: (name: string) => E.succeed({ directory: '', name }), which: () => E.undefined,
  }));
  const layer = m.AppNodeBuilder.build(m.LayerNode.group([m.PluginHost.requirements, m.Plugin.node, m.SessionTransfer.node,
    m.SessionInbox.node, m.Database.node, m.Bus.node, m.Global.node]), [
    m.Global.node.replace(m.Global.layerWith({ home: process.env.HOME,
      data: process.env.XDG_DATA_HOME, config: process.env.OPENCODE_CONFIG_DIR, state: process.env.XDG_STATE_HOME,
      cache: process.env.XDG_CACHE_HOME, tmp: process.env.TEMP, systemTmp: process.env.TEMP })),
    m.Database.node.replace(m.Database.configured({ path: options.databasePath ?? ':memory:' })),
    m.Location.node.replace(m.tempLocationLayer), m.Npm.node.replace(npm), m.Config.node.replace(m.Config.testLayer()),
    m.Mcp.node.replace(m.emptyMcpLayer), m.Generate.node.replace(Layer.succeed(m.Generate.Service, { text: () => E.succeed('') })),
    m.SessionExecution.node.replace(m.SessionExecution.noopLayer),
    // Native-hook lane stays in this already-isolated Location graph. A production
    // Location boot would replace its fixture services and start provider discovery.
    ...(options.localInstance ? [m.Instance.node.replace(Layer.succeed(m.Instance.Service, { provide: () => (effect: any) => effect }))] : []),
  ]);
  const network: string[] = [];
  const refuse = Object.assign((input: string | URL | Request) => {
    network.push(String(input)); return Promise.reject(new Error('P3-T16 forbids network access'));
  }, { preconnect: fetch.preconnect });
  try {
    await E.runPromise(E.gen(function* () {
      const global = yield* m.Global.Service;
      for (const name of ['home', 'data', 'config', 'state', 'cache', 'tmp', 'bin', 'log', 'repos'])
        assertPathInsideIsolationRoot(global[name], m.root);
      const host = yield* m.PluginHost.make(yield* m.Plugin.Service);
      let ctx: any;
      yield* m.PluginPromise.fromPromise({ id: 'cp107.p3-t16', async setup(value: any) { ctx = value; } }).effect(host);
      expect(typeof ctx.session.messages).toBe('function'); expect(typeof ctx.session.changes).toBe('function');
      yield* body(m, host, ctx);
    }).pipe(E.scoped, E.provide(layer), E.provideService(m.http.FetchHttpClient.Fetch, refuse)));
  } finally { expect(network).toEqual([]); }
}

export function random(seed: number) {
  let value = seed >>> 0;
  return () => (value = (Math.imul(value, 1664525) + 1013904223) >>> 0);
}
