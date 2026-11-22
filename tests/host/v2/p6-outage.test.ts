import { afterEach, beforeEach, expect, test, spyOn } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FROZEN_TOAST_PAYLOADS as V1, enterUnavailable, clearUnavailable, resetEmbeddingHealthForTests,
  type FrozenToastPayload } from '../../../src/core/embedding-health.js';
import { attachOutageRoute, outageRouter, OUTAGE_ROUTER, registerOutage } from '../../../src/host/v2/outage.js';
import { rpc, TOASTS, outageToast, type Outage, type Availability, type Toast } from '../../../src/host/v2/rpc.js';
import { setupTui, type TuiContext } from '../../../src/host/v2/tui.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { setup } from '../../fixtures/native-setup.js';
import { fakeHost } from './fake-host.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import * as plugin from '../../../src/plugin/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => { resetEmbeddingHealthForTests(); });
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); resetEmbeddingHealthForTests(); });
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
function route(owner: string, directory = owner) {
  const events: Outage[] = [];
  const r = attachOutageRoute(owner, { directory }, async event => { events.push(event); });
  cleanups.push(r.detach);
  return { ...r, events };
}
function tui(directory: string, current: () => Promise<unknown> = async () => ({ location: { directory }, realmID: 'fixture', outages: [] })) {
  const events = new Set<(event: { data: unknown; location?: { directory: string } }) => void>();
  const rpcSubscribers = new Set<(event: { data: unknown; location?: { directory: string } }) => void>();
  const connected = new Set<() => void>();
  const updated = new Set<() => void>();
  const toasts: Toast[] = [];
  const state = { shown: {} as Record<string, Outage> };
  let calls = 0;
  const context: TuiContext = { location: { directory }, client: { rpc: definition => {
    expect(definition).toBe(rpc);
    return { currentAvailability: async (_input, options) => { expect(options.location).toEqual(context.location!); calls++; return current(); },
      events: { on: (_name, fn) => { rpcSubscribers.add(fn); return () => { rpcSubscribers.delete(fn); }; } } };
  } }, data: { on: ((type: string, fn: (...args: any[]) => void) => {
    const set = type === 'rpc.sams.outage' ? events : type === 'plugin.updated' ? updated : connected;
    set.add(fn); return () => { set.delete(fn); };
  }) as TuiContext['data']['on'] },
    storage: { memory: <T extends object>(_key: string, _options: { initial: T }) =>
      [state as unknown as T, (mutation: (draft: T) => void) => mutation(state as unknown as T)] as const },
    ui: { toast: { show: toast => { toasts.push(toast); } }, router: { current: () => ({ type: 'session', sessionID: 'session-a' }) } } };
  const attach = () => { const off = setupTui(context); cleanups.push(off); return off; };
  return { context, toasts, events, connected, attach, calls: () => calls,
    emit(data: unknown, location = { directory }) { for (const fn of [...events, ...rpcSubscribers]) fn({ data, location }); },
    disconnect() { rpcSubscribers.clear(); },
    updated() { for (const fn of updated) fn(); },
    reconnect() { for (const fn of connected) fn(); } };
}

test('P6-T1: closed five selectors preserve urgency, duration and factual v2 recovery', () => {
  expect(Object.keys(TOASTS).filter(key => !key.startsWith('disabled:'))).toEqual(Object.keys(V1));
  expect(rpc.events.outage.schema.properties.selector.enum).toEqual([...Object.keys(V1), 'disabled:newer_database', 'disabled:backup_failed', 'disabled:outside_project_roots', 'disabled:unsafe_project_location', 'disabled:invalid_options']);
  expect(rpc.events.outage.schema.additionalProperties).toBe(false);
  expect(rpc.events.outage.schema.required).toContain('location');
  for (const selector of Object.keys(V1) as Array<keyof typeof V1>) {
    expect(TOASTS[selector].title).toBe(V1[selector].title);
    expect(TOASTS[selector].variant).toBe(V1[selector].variant);
    expect(TOASTS[selector].duration).toBe(V1[selector].duration);
    expect(Object.isFrozen(TOASTS[selector])).toBe(true);
  }
  expect(TOASTS['entered:replace_realm'].message).toContain('Restart the shared service');
  expect(TOASTS['escalated:replace_realm'].message).toContain('reopening this window is not enough');
  expect(TOASTS['entered:may_self_clear'].message).toContain('operation settles');
  expect(TOASTS['entered:broker_may_recover'].message).toContain('embedding service returns');
  expect(TOASTS['entered:operator_change'].message).not.toContain('embedding_broker_enabled');
  expect(V1['entered:operator_change'].message).toContain('embedding_broker_enabled');
});
test('S04 setup-action payload is a string: confusable invalid live/late events cannot reach the toast', async () => {
  const event: Outage = { location: { directory: 's04-root' }, scope: 'local', episode: 's04-root', selector: 'entered:operator_change', setupAction: 'Correct SAMS_MODELS_ROOT.' };
  const ui = tui('s04-root'); ui.attach();
  ui.emit({ ...event, setupAction: 17 }); await tick(); expect(ui.toasts).toEqual([]);
  ui.emit(event); await tick(); expect(ui.toasts[0].message).toBe(event.setupAction!);
  const late = tui('s04-root', async () => ({ location: event.location, realmID: 's04', outages: [{ ...event, setupAction: {} }] }));
  late.attach(); await tick(); expect(late.toasts).toEqual([]);
});
test('packet b refusal: one Location-only warning survives owner reload and late TUI synchronization', async () => {
  const a = route('refused-a', 'project-a'), b = route('refused-b', 'project-b');
  const ui = tui('project-a', async () => a.current()); ui.attach();
  const peer = tui('project-b'); peer.attach();
  a.refuseNewerDatabase(); a.refuseNewerDatabase();
  expect(a.events).toHaveLength(1); expect(b.events).toEqual([]);
  expect(a.events[0]).toMatchObject({ scope: 'local', selector: 'disabled:newer_database', location: { directory: 'project-a' } });
  expect(a.events[0]).not.toHaveProperty('sessionID');
  ui.emit(a.events[0]); peer.emit(a.events[0], { directory: 'project-a' }); await tick();
  const expected = { title: 'SAMS: off for this project',
    message: "This project's SAMS database was migrated by a newer SAMS version, so SAMS is off here and has changed nothing.",
    variant: 'warning', duration: 16000 } as const;
  expect(ui.toasts).toEqual([expected]); expect(peer.toasts).toEqual([]);
  a.detach(); const replacement = route('refused-a-new', 'project-a'); replacement.refuseNewerDatabase();
  expect(replacement.events[0].episode).toBe(a.events[0].episode);
  ui.emit(replacement.events[0]); ui.reconnect(); await tick();
  expect(ui.toasts).toHaveLength(1);
  const late = tui('project-a', async () => replacement.current()); late.attach(); await tick();
  expect(late.toasts).toEqual([expected]);
});
for (const selector of ['disabled:outside_project_roots', 'disabled:unsafe_project_location', 'disabled:invalid_options'] as const)
test(`packet c refusal carrier: ${selector} is local, once-only and available to late clients`, async () => {
  const a = route('root-a', 'root-a'), b = route('root-b', 'root-b');
  const ui = tui('root-a', async () => a.current()); ui.attach();
  const peer = tui('root-b'); peer.attach();
  const names = selector === 'disabled:invalid_options' ? ['projectRoots'] as const : undefined;
  a.disable(selector, names); a.disable(selector, names);
  expect(a.events).toHaveLength(1); expect(b.events).toEqual([]);
  expect(a.events[0]).toMatchObject({ location: { directory: 'root-a' }, scope: 'local', selector });
  ui.emit(a.events[0]); peer.emit(a.events[0], { directory: 'root-a' }); await tick();
  expect(ui.toasts).toEqual([outageToast(a.events[0])]); expect(peer.toasts).toEqual([]);
  a.detach(); const replacement = route('root-a-next', 'root-a'); replacement.disable(selector, names);
  ui.emit(replacement.events[0]); ui.reconnect(); await tick(); expect(ui.toasts).toHaveLength(1);
  const late = tui('root-a', async () => replacement.current()); late.attach(); await tick(); expect(late.toasts).toEqual([outageToast(a.events[0])]);
});
for (const selector of ['disabled:outside_project_roots', 'disabled:unsafe_project_location', 'disabled:invalid_options', 'disabled:newer_database'] as const)
test(`S3 refused route skips live realm events and current snapshots: ${selector}`, async () => {
  const off = route('off', 'off'), on = route('on', 'on');
  off.disable(selector, selector === 'disabled:invalid_options' ? ['stateManager'] : undefined);
  const ui = tui('off', async () => off.current()); ui.attach(); await tick();
  enterUnavailable('broker_unavailable', 7, 9);
  expect(off.events.map(event => event.selector)).toEqual([selector]);
  expect(on.events.map(event => event.selector)).toEqual(['entered:broker_may_recover']);
  expect(off.current().outages).toEqual([off.events[0]]);
  off.local(V1['entered:may_self_clear']);
  clearUnavailable(7, 9); ui.reconnect(); await tick();
  expect(off.events.map(event => event.selector)).toEqual([selector]);
  expect(on.events.map(event => event.selector)).toEqual(['entered:broker_may_recover', 'cleared:broker_may_recover']);
  expect(ui.toasts).toEqual([outageToast(off.events[0])]);
});
test('S3 a refusal snapshot does not manufacture recovery for an earlier admitted realm toast', async () => {
  const a = route('switch'), ui = tui('switch', async () => a.current()); ui.attach(); await tick();
  enterUnavailable('broker_unavailable', 2, 8); ui.emit(a.events[0]);
  a.refuseNewerDatabase(); ui.emit(a.events[1]); ui.reconnect(); await tick();
  expect(ui.toasts).toEqual([TOASTS['entered:broker_may_recover'], TOASTS['disabled:newer_database']]);
});
test('S3 a pending admission snapshot is not evidence of realm recovery either', async () => {
  let current: Availability = { location: { directory: 'pending' }, realmID: 'same', outages: [
    { location: { directory: 'pending' }, scope: 'realm', episode: 'same:1', selector: 'entered:broker_may_recover' }] };
  const ui = tui('pending', async () => current); ui.attach(); await tick();
  current = { location: { directory: 'pending' }, realmID: 'same', realmEnabled: false, outages: [] };
  ui.reconnect(); await tick(); expect(ui.toasts).toEqual([TOASTS['entered:broker_may_recover']]);
});
test('S3 setup route stays off shared events until admission is explicit', async () => {
  const h = fakeHost('pending'), activation = new Activation('pending');
  cleanups.push(activation.cleanup);
  const r = await registerOutage(h, activation);
  enterUnavailable('broker_unavailable', 3, 4);
  expect(h.rpcEvents).toEqual([]); expect(r.current().outages).toEqual([]);
  r.admit(); expect(r.current().outages[0].selector).toBe('entered:broker_may_recover');
  r.refuseNewerDatabase(); expect(r.current().outages.map(event => event.selector)).toEqual(['disabled:newer_database']);
});
test('C1 invalid-option names are rendered, validated and updated without replaying identical warnings', async () => {
  const a = route('options'), ui = tui('options', async () => a.current()); ui.attach(); await tick();
  a.disable('disabled:invalid_options', ['federationRoot']); ui.emit(a.events.at(-1)!);
  expect(ui.toasts[0]).toEqual({ title: 'SAMS: off (configuration error)', variant: 'warning', duration: 16000,
    message: "SAMS's plugin options in this OpenCode home are invalid (federationRoot), so SAMS is off everywhere in this OpenCode home and has changed nothing." });
  ui.emit({ ...a.events[0], invalidOptions: ['arbitrary text'] });
  ui.emit({ ...a.events[0], invalidOptions: undefined }); expect(ui.toasts).toHaveLength(1);
  a.disable('disabled:invalid_options', ['stateManager']); ui.emit(a.events.at(-1)!);
  ui.reconnect(); await tick(); expect(ui.toasts).toHaveLength(2);
  expect(ui.toasts[1].message).toContain('(stateManager)');
});
test('C3 excluded-root option survives live and late TUI validation; a confusable name does not', async () => {
  const a = route('exclude-options'), ui = tui('exclude-options', async () => a.current()); ui.attach(); await tick();
  expect(rpc.events.outage.schema.properties.invalidOptions.items.enum).toContain('projectRootsExclude');
  a.disable('disabled:invalid_options', ['projectRootsExclude']); ui.emit(a.events[0]);
  expect(ui.toasts).toEqual([outageToast(a.events[0])]);
  expect(ui.toasts[0].message).toContain('(projectRootsExclude)');
  ui.emit({ ...a.events[0], invalidOptions: ['projectRootsExcluded'] });
  expect(ui.toasts).toHaveLength(1);
  const late = tui('exclude-options', async () => a.current()); late.attach(); await tick();
  expect(late.toasts).toEqual([outageToast(a.events[0])]);
});
test('P6-T1: realm fans out once to each Location; repeat, escalation and clear follow health', () => {
  const a = route('a'), b = route('b');
  expect(enterUnavailable('ownership_stall', 1, 1).toastClaimed).toBe(true);
  expect(enterUnavailable('ownership_stall', 1, 1).toastClaimed).toBe(false);
  expect(a.events.map(e => e.selector)).toEqual(['entered:may_self_clear']);
  expect(b.events.map(e => e.location.directory)).toEqual(['b']);
  expect(Object.isFrozen(a.events[0])).toBe(true);
  expect(enterUnavailable('terminal_device_loss').transition).toBe('escalated');
  expect(a.events.map(e => e.selector)).toEqual(['entered:may_self_clear', 'escalated:replace_realm']);
  expect(b.events.map(e => e.selector)).toEqual(a.events.map(e => e.selector));
  expect(clearUnavailable(1, 1)).toBe(false);
  expect(enterUnavailable('terminal_device_loss').transition).toBe('unchanged');
  expect(a.events).toHaveLength(2);
});
test('P6-T1: broker repeat/stale clear/recovery and no historical attach replay', () => {
  const a = route('a');
  enterUnavailable('broker_unavailable', 4, 5);
  enterUnavailable('broker_composition_refused', 4, 5);
  expect(clearUnavailable(4, 6)).toBe(false);
  expect(clearUnavailable(4, 5)).toBe(true);
  expect(a.events.map(e => e.selector)).toEqual(['entered:broker_may_recover', 'cleared:broker_may_recover']);
  const late = route('late');
  expect(late.events).toEqual([]);
  expect(late.current().outages).toEqual([]);
  resetEmbeddingHealthForTests();
  // No adapter: registration never retroactively emits an already claimed event.
  enterUnavailable('terminal_device_loss');
  const active = route('active');
  expect(active.events).toEqual([]);
  expect(active.current().outages[0].selector).toBe('entered:replace_realm');
});
test('P6-T1: peer survives owner reload; router identity, local ownership and closure hold', async () => {
  const a = route('a'), b = route('b'), singleton = outageRouter();
  a.local(V1['entered:broker_may_recover'], 'session-a');
  a.local(V1['entered:broker_may_recover'], 'session-a');
  expect(a.events).toHaveLength(1); expect(b.events).toEqual([]);
  expect(a.current().outages[0].sessionID).toBe('session-a');
  expect(a.current().outages[0].scope).toBe('local');
  a.local({ ...V1['entered:replace_realm'] } as FrozenToastPayload);
  expect(a.events).toHaveLength(1); // structural copy is not a frozen member
  a.detach(); a.local(V1['cleared:broker_may_recover'], 'session-a');
  const replacement = route('a-new', 'a');
  expect(outageRouter()).toBe(singleton);
  expect(replacement.current().outages).toEqual([]);
  enterUnavailable('terminal_device_loss');
  expect(a.events).toHaveLength(1);
  expect(b.events.map(e => e.location.directory)).toEqual(['b']);
  expect(replacement.events.map(e => e.location.directory)).toEqual(['a']);
  // Module reevaluation must not replace the shared slot or touch live routes.
  const reloadPath = '../../../src/host/v2/outage.ts?cp107-p6-reload';
  const reloaded = await import(reloadPath);
  expect(reloaded.outageRouter()).toBe(singleton);
});
test('P6-T1: incompatible router fails loudly without replacing it', () => {
  const realm = globalThis as unknown as Record<symbol, unknown>, prior = realm[OUTAGE_ROUTER];
  const bad = { version: 1, id: 'lookalike' }; realm[OUTAGE_ROUTER] = bad;
  try { expect(() => outageRouter()).toThrow('incompatible'); expect(realm[OUTAGE_ROUTER]).toBe(bad); }
  finally { realm[OUTAGE_ROUTER] = prior; }
});
test('P6-T1: failing or unsettled emitter cannot block containment or another activation', () => {
  const hanging = attachOutageRoute('hang', { directory: 'a' }, () => new Promise(() => {}));
  const throwing = attachOutageRoute('throw', { directory: 'a' }, () => { throw new Error('offline'); });
  const rejecting = attachOutageRoute('reject', { directory: 'a' }, async () => { throw new Error('offline'); });
  cleanups.push(hanging.detach, throwing.detach, rejecting.detach);
  const b = route('b');
  expect(enterUnavailable('terminal_device_loss').transition).toBe('entered');
  expect(b.events).toHaveLength(1);
});
test('P6-T1: TUI receives only its Location/workspace/session and only closed selectors', async () => {
  const a = tui('a'), b = tui('b'); a.attach(); b.attach(); await tick();
  const event: Outage = { location: { directory: 'a' }, scope: 'local', sessionID: 'session-a', episode: '1', selector: 'entered:broker_may_recover' };
  for (const client of [a, b]) client.emit(event, { directory: 'a' });
  expect(a.toasts).toEqual([TOASTS[event.selector]]); expect(b.toasts).toEqual([]);
  a.emit(event); // duplicate transport notification
  a.emit({ ...event, episode: '2', sessionID: 'other' });
  a.emit({ ...event, episode: '3', location: { directory: 'a', workspaceID: 'other' } });
  a.emit({ ...event, episode: '4' }, { directory: 'b' });
  a.emit({ ...event, episode: '5', selector: 'entered:invented' });
  a.emit({ ...event, episode: '6', location: undefined });
  expect(a.toasts).toHaveLength(1);
  a.emit({ ...event, episode: '7', selector: 'cleared:broker_may_recover' });
  expect(a.toasts.at(-1)).toBe(TOASTS['cleared:broker_may_recover']);
});
test('P6-T1: attach/reconnect sync current, dedupe terminal escalation, no self-recovered replay', async () => {
  const a = route('a'); enterUnavailable('ownership_stall', 1, 1);
  const t = tui('a', async () => a.current()); const off = t.attach();
  await tick(); expect(t.toasts).toEqual([TOASTS['entered:may_self_clear']]);
  t.reconnect(); await tick(); expect(t.calls()).toBe(2); expect(t.toasts).toHaveLength(1);
  enterUnavailable('terminal_device_loss'); t.emit(a.events.at(-1)!);
  t.reconnect(); await tick(); expect(t.toasts).toHaveLength(2);
  expect(t.toasts[1]).toBe(TOASTS['escalated:replace_realm']);
  off(); t.attach(); await tick(); expect(t.toasts).toHaveLength(2);
  resetEmbeddingHealthForTests();
  route('reset'); enterUnavailable('broker_unavailable', 2, 3); clearUnavailable(2, 3);
  const late = tui('a', async () => a.current()); late.attach(); await tick();
  expect(late.toasts).toEqual([]);
});
test('P6-T1: stale sync cannot resurrect a clear; cleanup suppresses pending work and unsubscribes', async () => {
  let finish!: (current: Availability) => void;
  const t = tui('a', () => new Promise(resolve => { finish = resolve; }));
  const off = t.attach();
  const event: Outage = { location: { directory: 'a' }, scope: 'realm', episode: '1', selector: 'entered:broker_may_recover' };
  t.emit({ ...event, selector: 'cleared:broker_may_recover' });
  finish({ location: { directory: 'a' }, realmID: 'fixture', outages: [event] }); await tick();
  expect(t.toasts).toEqual([TOASTS['cleared:broker_may_recover']]);
  t.reconnect(); off(); finish({ location: { directory: 'a' }, realmID: 'fixture', outages: [event] }); await tick();
  expect(t.events.size).toBe(0); expect(t.connected.size).toBe(0); expect(t.toasts).toHaveLength(1);
});
test('P6-T1 H1: transport subscriber ends on disconnect; host emitter still delivers after reconnect', async () => {
  const t = tui('a'); t.attach(); await tick();
  t.disconnect(); t.reconnect(); await tick();
  t.emit({ location: { directory: 'a' }, scope: 'realm', episode: 'new', selector: 'entered:replace_realm' });
  expect(t.toasts).toEqual([TOASTS['entered:replace_realm']]);
});
test('P6-1: reverse availability responses cannot reopen an already-cleared outage', async () => {
  const opening: Availability = { location: { directory: 'a' }, realmID: 'ordered', outages: [
    { location: { directory: 'a' }, scope: 'realm', episode: 'ordered:1', selector: 'entered:broker_may_recover' },
  ] };
  let resolveOlder!: (value: Availability) => void, resolveNewer!: (value: Availability) => void;
  const older = new Promise<Availability>(resolve => { resolveOlder = resolve; });
  const newer = new Promise<Availability>(resolve => { resolveNewer = resolve; });
  let request = 0;
  const t = tui('a', () => ++request === 1 ? Promise.resolve(opening) : request === 2 ? older : newer);
  t.attach(); await tick(); await tick();
  expect(t.toasts).toEqual([TOASTS['entered:broker_may_recover']]);
  t.reconnect(); t.updated();
  expect(t.calls()).toBe(3);
  // No live events intervene: per-key revisions cannot mask the request-order guard.
  resolveNewer({ location: { directory: 'a' }, realmID: 'ordered', outages: [] });
  await tick(); await tick();
  expect(t.toasts).toEqual([TOASTS['entered:broker_may_recover'], TOASTS['cleared:broker_may_recover']]);
  resolveOlder(opening); await tick(); await tick();
  expect(t.toasts).toEqual([TOASTS['entered:broker_may_recover'], TOASTS['cleared:broker_may_recover']]);
});
test('P6-T1 M1: late Location, navigation and plugin reload resync current availability', async () => {
  let directory = 'a';
  const t = tui('a', async () => ({ location: { directory }, realmID: 'fixture', outages: [
    { location: { directory }, scope: 'realm', episode: directory, selector: 'entered:replace_realm' },
  ] }));
  Object.assign(t.context, { location: undefined }); t.attach(); await tick(); expect(t.calls()).toBe(0);
  Object.assign(t.context, { location: { directory } }); await Bun.sleep(1100);
  expect(t.toasts).toHaveLength(1);
  directory = 'b'; Object.assign(t.context, { location: { directory } }); await Bun.sleep(1100);
  expect(t.toasts).toHaveLength(2);
  t.updated(); await tick(); expect(t.calls()).toBe(3); expect(t.toasts).toHaveLength(2);
});
test('P6-T1 L1/L2: unrelated local event does not discard realm snapshot; missed broker clear closes shown statement', async () => {
  let finish!: (current: Availability) => void;
  const t = tui('a', () => new Promise(resolve => { finish = resolve; })); t.attach();
  t.emit({ location: { directory: 'a' }, scope: 'local', episode: 'local', selector: 'entered:may_self_clear' });
  finish({ location: { directory: 'a' }, realmID: 'fixture', outages: [
    { location: { directory: 'a' }, scope: 'realm', episode: 'fixture:realm', selector: 'entered:broker_may_recover' },
  ] }); await tick(); expect(t.toasts).toHaveLength(2);
  t.disconnect(); t.reconnect(); finish({ location: { directory: 'a' }, realmID: 'fixture', outages: [] }); await tick();
  expect(t.toasts.at(-1)).toBe(TOASTS['cleared:broker_may_recover']);
});
test('P6-T1 N1: a new realm or local-owner reload is not proof of broker recovery', async () => {
  let current: Availability = { location: { directory: 'a' }, realmID: 'old', outages: [
    { location: { directory: 'a' }, scope: 'realm', episode: 'old:1', selector: 'entered:broker_may_recover' },
    { location: { directory: 'a' }, scope: 'local', episode: 'old:local:1', selector: 'entered:broker_may_recover' },
  ] };
  const t = tui('a', async () => current); t.attach(); await tick(); expect(t.toasts).toHaveLength(2);
  // Same realm, but a local owner's empty map still does not establish recovery.
  current = { location: { directory: 'a' }, realmID: 'old', outages: [current.outages[0]] };
  t.updated(); await tick();
  expect(t.toasts).toHaveLength(2);
  current = { location: { directory: 'a' }, realmID: 'new', outages: [] };
  t.reconnect(); await tick(); expect(t.toasts).toHaveLength(2);
});
test('P6-T1: real setup attaches before initialization and Cleanup removes RPC and router routes', async () => {
  const root = createIsolatedTestDir('cp107-p6-setup'), project = join(root, 'project'), config = join(root, 'config');
  mkdirSync(project, { recursive: true }); mkdirSync(config, { recursive: true });
  writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: false }));
  const host = fakeHost(project);
  const original = plugin.initializePlugin;
  const order = spyOn(plugin, 'initializePlugin').mockImplementation(options => {
    expect(host.rpcRoutes.has('sams')).toBe(true);
    expect([...outageRouter().routes.values()].some(r => r.location.directory === project)).toBe(true);
    return original(options);
  });
  let off!: () => Promise<void>;
  try { off = await setup(host, { environment: { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config },
    embeddingProvider: null, observe: (activation) => {
      expect(host.rpcRoutes.has('sams')).toBe(true);
      expect(outageRouter().routes.has(activation.owner)).toBe(true);
    } }); } finally { order.mockRestore(); }
  cleanups.push(off);
  enterUnavailable('terminal_device_loss'); expect(host.rpcEvents).toHaveLength(1);
  const active = await host.rpcRoutes.get('sams')!.currentAvailability({});
  expect(active.outages[0].selector).toBe('entered:replace_realm');
  await off(); expect(host.rpcRoutes.size).toBe(0);
  expect([...outageRouter().routes.values()].some(r => r.location.directory === project)).toBe(false);
});
test('P6-T1 L3/L5: local clear requires a broker opening; identity disposal preserves overlapping RPC owners', async () => {
  const r = route('local'); r.local(V1['cleared:broker_may_recover']); expect(r.events).toEqual([]);
  r.local(V1['entered:may_self_clear']); r.local(V1['cleared:broker_may_recover']); expect(r.events).toHaveLength(1);
  r.local(V1['entered:broker_may_recover']); r.local(V1['cleared:broker_may_recover']);
  r.local(V1['cleared:broker_may_recover']); expect(r.events).toHaveLength(3);
  const host = fakeHost('a'), a = new Activation('a'), b = new Activation('a');
  cleanups.push(a.cleanup, b.cleanup); await registerOutage(host, a); await registerOutage(host, b);
  const latest = host.rpcRoutes.get('sams'); await a.cleanup();
  expect(host.rpcRoutes.get('sams')).toBe(latest);
  await b.cleanup(); expect(host.rpcRoutes.has('sams')).toBe(false);
});
test('P6-T1: failed setup with incompatible router unwinds its RPC registration', async () => {
  const root = createIsolatedTestDir('cp107-p6-failure'), project = join(root, 'project'), config = join(root, 'config');
  mkdirSync(project, { recursive: true }); mkdirSync(config, { recursive: true });
  const host = fakeHost(project), realm = globalThis as unknown as Record<symbol, unknown>, prior = realm[OUTAGE_ROUTER];
  realm[OUTAGE_ROUTER] = { version: 'bad' };
  try {
    await expect(setup(host, { environment: { ...buildCurrentIsolatedChildEnvironment(), HOME: root, OPENCODE_CONFIG_DIR: config }, embeddingProvider: null })).rejects.toThrow('incompatible');
    expect(host.rpcRoutes.size).toBe(0);
  } finally { realm[OUTAGE_ROUTER] = prior; }
});
test('P6-T1: registration withdrawn on Cleanup admission edge, even with a residual', async () => {
  const a = new Activation('a', () => {}, 1), host = fakeHost('a');
  await registerOutage(host, a); cleanups.push(a.cleanup);
  let settle!: () => void; void a.run('hang', () => new Promise<void>(resolve => { settle = resolve; }));
  await a.cleanup(); expect(host.rpcRoutes.size).toBe(0);
  expect(outageRouter().routes.has(a.owner)).toBe(false);
  settle(); await tick();
});
