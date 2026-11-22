import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ShapingKind, ShapingRequest, SystemPart } from '@sams/opencode-v2';
import { SAMS_WRITE_TOOLS } from '../../../src/constants.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { registerShaping } from '../../../src/host/v2/shaping.js';
import { setup } from '../../fixtures/native-setup.js';
import * as readiness from '../../../src/plugin/runtime-readiness.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { MockEmbeddingProvider } from '../../../src/write/embedding.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { fakeHost } from './fake-host.js';
import { world } from './p2-fixtures.js';

const kinds: ShapingKind[] = ['context', 'compaction', 'generate'];
const native = (text: string): SystemPart => ({ type: 'text', text });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function shapedWorld() {
  const w = await world();
  const handler = new SystemInstructionHandler(w.db, {
    ...CONFIG_DEFAULTS, state_update_agents: ['primary'], sams_excluded_agents: ['associate-fresh'],
  });
  const diagnostics: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const record = spyOn(w.activation, 'record').mockImplementation((event, detail) => diagnostics.push({ event, detail }));
  cleanups.push(() => { record.mockRestore(); });
  const workCalls: string[] = [];
  const state = { resolvedConfig: { ...CONFIG_DEFAULTS }, systemInstructionHandler: handler, projectPath: '/p2-fixture',
    host: capabilities(w.activation, () => {}), embeddingProvider: new MockEmbeddingProvider(),
    // A mistaken work registration must be observable even if it catches its own failure.
    messageHandler: { handleFirstCall() { workCalls.push('selection', 'maintenance', 'notices'); } },
  } as unknown as SAMSPluginState;
  w.host.agents = [{ id: 'ordinary-agent' }, { id: 'state-manager' }, { id: 'associate-fresh' }];
  await registerShaping(w.host, w.activation, state);
  function request(kind: ShapingKind, agent: string | undefined = 'ordinary-agent', sessionID = 'ses_shaping') {
    if (!w.host.sessions.has(sessionID)) w.host.sessions.set(sessionID, { id: sessionID });
    const event = { sessionID, agent, system: [native('native baseline')], messages: [], tail: [],
      tools: Object.fromEntries(w.host.directTools().map(tool => [tool.name, { description: tool.description }])) };
    return w.host.request(kind, event as ShapingRequest).then(() => event);
  }
  return { ...w, handler, state, diagnostics, workCalls, request };
}

function writes(tools: Record<string, unknown>) { return SAMS_WRITE_TOOLS.filter(name => name in tools); }
function signature(event: { system: SystemPart[]; tools: Record<string, unknown> }) {
  return { rules: event.system.slice(1), tools: Object.keys(event.tools).filter(name => name.startsWith('sams_')).sort() };
}

test('P2-T4: all hooks filter actual request identities against the current configured roster', async () => {
  const w = await shapedWorld();
  expect(SAMS_WRITE_TOOLS).toContain('sams_finding');
  expect(SAMS_WRITE_TOOLS).toContain('sams_citers');
  expect(SAMS_WRITE_TOOLS).toContain('sams_assessment');
  for (const kind of kinds) {
    for (const agent of ['ordinary-agent', 'associate-fresh', 'unknown', 'primary', 'unconfigured-state-manager']) {
      const filtered = (await w.request(kind, agent)).tools;
      expect(writes(filtered)).toEqual([]);
      expect(filtered.sams_status).toBeDefined();
      expect(filtered.sams_sql).toBeUndefined();
    }
    const missing = await w.request(kind);
    delete (missing as { agent?: string }).agent;
    // Exercise an actually absent hook agent, not the request helper's default.
    for (const name of SAMS_WRITE_TOOLS) missing.tools[name] = { description: 'restored fake tool' };
    await w.host.request(kind, missing as ShapingRequest);
    expect(writes(missing.tools)).toEqual([]);
    expect(writes((await w.request(kind, 'state-manager')).tools)).toEqual([...SAMS_WRITE_TOOLS]);
    w.host.agents = [{ id: 'ordinary-agent' }]; // no manager: fail closed, including a matching name
    expect(writes((await w.request(kind, 'state-manager')).tools)).toEqual([]);
    w.host.agents.push({ id: 'state-manager' }); // no stale roster cache across requests
    expect(writes((await w.request(kind, 'state-manager')).tools)).toEqual([...SAMS_WRITE_TOOLS]);
  }
});

test('P2-T4: manager visibility is deletion-only and preserves host user deny/ask', async () => {
  const w = await shapedWorld();
  expect(w.host.permissionHookCount()).toBe(0); // shaping must not install an allow/ask override
  for (const kind of kinds) {
    const request = await w.request(kind, 'state-manager');
    delete request.tools.sams_write; // host/user-denied tool is already absent
    const before = { ...request.tools };
    await w.host.request(kind, request as ShapingRequest);
    expect(request.tools).toEqual(before); // neither add nor replace definitions
    expect(w.host.permissionHookCount()).toBe(0);
    const denied = await w.host.permission.hook('evaluate', evaluation => { evaluation.effect = 'deny'; });
    await expect(w.host.permission.assert({ sessionID: 'ses_user', action: 'sams_update', resources: ['*'] })).rejects.toThrow('denied');
    await denied.dispose();
    const asked = await w.host.permission.hook('evaluate', evaluation => { evaluation.effect = 'ask'; });
    const prompts = w.host.prompts;
    await w.host.permission.assert({ sessionID: 'ses_user', action: 'sams_update', resources: ['*'] });
    expect(w.host.prompts).toBe(prompts + 1);
    await asked.dispose();
  }
});

test('P2-T4: disabling behavioral hooks never disables write-tool hiding', async () => {
  const w = await shapedWorld();
  w.state.resolvedConfig.hook_enabled = false;
  for (const kind of kinds) {
    const ordinary = await w.request(kind);
    expect(writes(ordinary.tools)).toEqual([]);
    expect(ordinary.system).toEqual([native('native baseline')]);
    const manager = await w.request(kind, 'state-manager');
    expect(writes(manager.tools)).toEqual([...SAMS_WRITE_TOOLS]);
    expect(manager.system).toEqual([native('native baseline')]);
  }
});

test('P2 system parts: hooks append the host-shaped stable text part', async () => {
  const w = await shapedWorld();
  for (const kind of kinds) {
    const expected = { type: 'text', text: w.handler.getStableInstructions('ordinary-agent', false, 'ses_part') };
    await expect(w.request(kind, 'ordinary-agent', 'ses_part')).resolves.toMatchObject({
      system: [native('native baseline'), expected],
    });
  }
});

test('fake host SystemPart validation discriminates structured text from a confusable bare string', async () => {
  const host = fakeHost('/system-part-fixture');
  const event = { sessionID: 'ses_part', agent: 'ordinary-agent', system: [native('same text')], tools: {} };
  await expect(host.request('context', event)).resolves.toBe(event);
  await expect(host.request('context', { ...event, system: ['same text'] } as unknown as ShapingRequest))
    .rejects.toThrow('Invalid SystemPart');
});

test('P2-T5: own rule bytes and tool names match across sessions, availability, kinds and cold activation reload', async () => {
  for (const agent of ['ordinary-agent', 'state-manager']) {
    const w = await shapedWorld();
    const baseline = signature(await w.request('context', agent, 'ses_first'));
    expect(baseline.rules).toHaveLength(1);
    expect(baseline.rules[0]!.text).not.toContain('ses_first');
    expect(signature(await w.request('context', agent, 'ses_second'))).toEqual(baseline);
    w.state.embeddingProvider = null; // native/tool baseline unchanged; semantic availability changes
    w.state.sessionRuntimeUnavailable = 'availability flipped';
    for (const kind of kinds) expect(signature(await w.request(kind, agent, 'ses_first'))).toEqual(baseline);
    const cold = await shapedWorld();
    expect(signature(await cold.request('context', agent, 'ses_cold'))).toEqual(baseline);
    for (const kind of kinds) expect(signature(await cold.request(kind, agent, 'ses_cold'))).toEqual(baseline);
  }
});

test('P2-T5: known parentID primes the shared snapshot for subsequent facts; unknown ancestry reports no freeze guarantee', async () => {
  const w = await shapedWorld();
  w.host.sessions.set('ses_child', { id: 'ses_child', parentID: 'ses_parent' });
  const getter = spyOn(w.handler, 'getStableInstructions');
  cleanups.push(() => { getter.mockRestore(); });
  await w.request('context', 'ordinary-agent', 'ses_child');
  expect(getter).toHaveBeenLastCalledWith('ordinary-agent', true, 'ses_child');
  const before = await w.request('context', 'ordinary-agent', 'ses_root');
  expect(getter).toHaveBeenLastCalledWith('ordinary-agent', false, 'ses_root');
  expect(w.handler.getSessionStartFacts('ordinary-agent', 'ses_root')).toStartWith('\n\nYour session ID: ses_root');
  w.db.query("UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'").run();
  expect((await w.request('generate', 'ordinary-agent', 'ses_root')).system).toEqual(before.system);
  expect(w.handler.getMigrationStatus()).toBe('not_started'); // frozen text is not authority
  const lookup = spyOn(w.host.session, 'get').mockRejectedValue(new Error('native lookup failed'));
  cleanups.push(() => { lookup.mockRestore(); });
  const fallback = await w.request('context', 'ordinary-agent', 'ses_unavailable');
  expect(fallback.system.length).toBe(2);
  expect(getter).toHaveBeenLastCalledWith('ordinary-agent', undefined, 'ses_unavailable');
  expect(w.diagnostics.at(-1)?.event).toBe('shaping-ancestry-unavailable');
  expect(w.diagnostics.at(-1)?.detail.fallback).toContain('no snapshot freeze guarantee');
});

test('P2-T6: compaction carries stable rules and filtered tools, with no selection, maintenance or notices', async () => {
  const w = await shapedWorld();
  const event = await w.request('compaction');
  expect(event.system).toHaveLength(2);
  expect(event.system[0]).toEqual(native('native baseline'));
  expect(writes(event.tools)).toEqual([]);
  expect(event.messages).toEqual([]); expect(event.tail).toEqual([]);
  expect(w.workCalls).toEqual([]);
  expect([...w.host.hooks.keys()].sort()).toEqual([...kinds].sort()); // no prompt/work/title registration
});

test('readiness route 2: actual server initializer is not ready; adopted push only; realm survives reload and cleanup', async () => {
  const root = createIsolatedTestDir('cp107-p2-shaping-ready');
  const directory = join(root, 'project'); const config = join(root, 'config');
  mkdirSync(directory, { recursive: true }); mkdirSync(config, { recursive: true });
  writeFileSync(join(directory, 'sams.json'), JSON.stringify({ federation_root: false }));
  const environment = { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config };
  const symbol = Symbol.for('dtd.sams.runtime-readiness.v1');
  const peer = join(root, 'realm-peer');
  readiness.publishSamsRuntimeReadiness(peer);
  const before = Object.getOwnPropertyDescriptor(globalThis, symbol)?.value;
  const publish = spyOn(readiness, 'publishSamsRuntimeReadiness');
  const release = spyOn(readiness, 'clearSamsRuntimeReadiness');
  cleanups.push(() => { publish.mockRestore(); release.mockRestore(); readiness.clearSamsRuntimeReadiness(peer); });
  const host = fakeHost(directory);
  host.sessions.set('ses_ready', { id: 'ses_ready' });
  let activation!: import('../../../src/host/v2/activation.js').Activation;
  let state!: SAMSPluginState;
  const mount = async () => {
    const cleanup = await setup(host, { environment, embeddingProvider: null, observe: (a, s) => { activation = a; state = s; } });
    cleanups.push(cleanup); return cleanup;
  };
  let cleanup = await mount();
  expect(activation.ready).toBe(false);
  const event = () => ({ sessionID: 'ses_ready', agent: 'ordinary-agent', system: [native('native')], tools: {} });
  await host.request('context', event());
  expect(activation.ready).toBe(false); // onboarding non-null does not confer readiness
  state.db!.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  const pushed = event(); await host.request('context', pushed);
  expect(pushed.system.length).toBe(2);
  expect(activation.ready).toBe(true); expect(activation.readinessRoute).toBe('authority');
  await cleanup();
  cleanup = await mount();
  expect(activation.ready).toBe(false);
  await host.request('generate', event());
  expect(activation.ready).toBe(true);
  await cleanup();
  expect(Object.getOwnPropertyDescriptor(globalThis, symbol)?.value).toBe(before);
  expect(readiness.isSamsRuntimeReady(peer)).toBe(true);
  expect(readiness.isSamsRuntimeReady(directory)).toBe(false);
  expect(publish).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();
});

test('readiness: null/excluded, disabled hooks and live non-adopted authority never publish, even with frozen adopted text', async () => {
  const w = await shapedWorld();
  const publish = spyOn(w.state.host!.readiness!, 'publish');
  cleanups.push(() => { publish.mockRestore(); });
  expect((await w.request('context', 'associate-fresh')).system).toEqual([native('native baseline')]);
  expect(w.activation.ready).toBe(false);
  await w.request('context'); expect(w.activation.ready).toBe(true);
  w.state.host!.readiness!.release(w.state.projectPath); publish.mockClear();
  for (const status of ['not_started', 'ADOPTED', 'adopted ', 'pending']) {
    w.db.query("UPDATE project_meta SET value = ? WHERE key = 'migration_status'").run(status);
    await w.request('context'); expect(w.activation.ready).toBe(false);
  }
  w.db.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  w.state.resolvedConfig.hook_enabled = false;
  expect((await w.request('compaction')).system).toEqual([native('native baseline')]);
  expect(publish).not.toHaveBeenCalled();
});

test('hook failure: roster or instruction exceptions stay contained and delete writes on all request kinds', async () => {
  for (const kind of kinds) {
    for (const failure of ['roster', 'instructions'] as const) {
      const w = await shapedWorld();
      const failing = failure === 'roster'
        ? spyOn(w.host.agent, 'list').mockRejectedValue(new Error('roster failed'))
        : spyOn(w.handler, 'getStableInstructions').mockImplementation(() => { throw new Error('instructions failed'); });
      try {
        const event = await w.request(kind, 'state-manager');
        expect(event.system).toEqual([native('native baseline')]);
        expect(writes(event.tools)).toEqual([]);
        expect(w.diagnostics.at(-1)?.event).toBe('shaping-failed');
      } finally { failing.mockRestore(); }
    }
  }
});

test('hook failure: publication exceptions roll back only SAMS append and fail closed as commissioned', async () => {
  for (const kind of kinds) {
    const w = await shapedWorld();
    const publish = spyOn(w.state.host!.readiness!, 'publish').mockImplementation(() => { throw new Error('publish failed'); });
    try {
      const event = await w.request(kind, 'state-manager');
      expect(event.system).toEqual([native('native baseline')]);
      expect(writes(event.tools)).toEqual([]);
      expect(w.activation.ready).toBe(false);
      expect(w.diagnostics.at(-1)?.event).toBe('shaping-failed');
    } finally { publish.mockRestore(); }
  }
});

test('shaping registrations are activation-owned; closing rejects no hooks and cannot retain write visibility', async () => {
  const w = await shapedWorld();
  const callback = w.host.hooks.get('context')![0]!;
  await w.activation.cleanup();
  for (const callbacks of w.host.hooks.values()) expect(callbacks).toEqual([]);
  const event = { sessionID: 'ses_late', agent: 'state-manager', system: [native('native')],
    tools: Object.fromEntries(SAMS_WRITE_TOOLS.map(name => [name, {}])) };
  await expect(callback(event)).resolves.toBeUndefined();
  expect(writes(event.tools)).toEqual([]); expect(event.system).toEqual([native('native')]);
});
