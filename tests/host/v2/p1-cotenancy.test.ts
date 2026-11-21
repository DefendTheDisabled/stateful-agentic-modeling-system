import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { registerShaping } from '../../../src/host/v2/shaping.js';
import { registerWork } from '../../../src/host/v2/work.js';
import type { SessionPrompt } from '@sams/opencode-v2';
import { fakeHost } from './fake-host.js';
import { registerCotenancyProbe } from '../../../src/host/v2/cotenancy-probe.js';
import { SEARCH_READER_SLOT, type SearchReader } from '../../../src/host/v2/search-reader.js';
import { setup } from '../../../src/host/v2/server.js';
import { initializePlugin, shutdownPlugin } from '../../../src/plugin/index.js';
import { releaseSingleFlightOwner, tryAcquireSingleFlight } from '../../../src/core/single-flight-registry.js';
import { publishSamsRuntimeReadiness, clearAllSamsRuntimeReadiness } from '../../../src/plugin/runtime-readiness.js';
import { activeBackupJobIds, launchBackupJob, type BackupLaunchRequest } from '../../../src/lifecycle/backup-launcher.js';
import { fixture, deferred } from './p1-fixtures.js';
import { powerShell7, rootOf, skipWithout } from '../../fixtures/external-material.js';

const key = Symbol.for('acf.cotenancy.assert');
type Result = boolean | 'UNESTABLISHED';
type Registry = Map<string, Map<string, (stage: string) => Promise<Result>>>;
let registry: Registry;
const cleanups: Array<() => unknown> = [];
// The probe observes realm-wide slots AND the module-wide backup-job set. A fresh Map
// alone cannot isolate it from unrelated Full-suite Workers or other files' realm slots.
// A child-only entry module sets this before importing the tests. The package
// supervisor strips unknown environment keys and Bun test hides its CLI flags.
const isolatedCase = Reflect.get(globalThis, Symbol.for('cp107.h4.child')) === true;
console.log('CP107-H4-DISPATCH ' + JSON.stringify({ isolated: isolatedCase, pid: process.pid }));
if (isolatedCase) {
  beforeEach(() => { registry = new Map(); Reflect.set(globalThis, key, registry); });
  afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); Reflect.deleteProperty(globalThis, key); clearAllSamsRuntimeReadiness(); });
}
async function runIsolated(name: string, timeout = 30_000) {
  const pattern = '^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
  const command = [process.execPath, '--no-env-file', 'tests/isolation/supervisor.ts', './tests/host/v2/p1-cotenancy-child.ts', '--test-name-pattern', pattern];
  console.log('CP107-H4-ISOLATION ' + JSON.stringify({ name, parentPid: process.pid, foreignBackupJobs: activeBackupJobIds() }));
  const child = Bun.spawn(command, { cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
  // This handle and its exact command identify our child; never terminate a peer process.
  const watchdog = setTimeout(() => child.kill(), timeout + 5_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([child.exited,
      new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exitCode !== 0) throw new Error(JSON.stringify({ command, pid: child.pid, exitCode, stdout, stderr }));
    expect(stderr).toContain('(pass) ' + name);
    for (const line of stdout.split(/\r?\n/)) if (line.startsWith('CP107-H4')) console.log(line);
  } finally { clearTimeout(watchdog); }
}
function h4Test(name: string, work: () => void | Promise<unknown>, timeout = 30_000, skip = false) {
  // Keep the case's own budget; only the parent's process-start/cleanup envelope is extra.
  test.skipIf(skip)(name, isolatedCase ? work : () => runIsolated(name, timeout), isolatedCase ? timeout : timeout + 10_000);
}
const receipt = (control: string, key: string, expected: Result, observed: Result) => {
  console.log('CP107-H4 ' + JSON.stringify({ control, key, expected, observed }));
  expect(observed).toBe(expected);
};
async function wait(check: () => boolean) {
  const end = Date.now() + 2000;
  while (!check()) { if (Date.now() > end) throw new Error('watcher startup did not settle'); await Bun.sleep(10); }
}
async function activate(f: ReturnType<typeof fixture>, directory: string, pid = false, ready = false, initializer = false,
  readerFixture = false, waitForWatcher = true) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'sams.json'), JSON.stringify({ federation_root: false, file_include_patterns: ['**/*.md'] }));
  const activation = new Activation(directory, () => {}, 5);
  if (pid) Object.defineProperty(activation, 'owner', { value: String(process.pid) });
  const host = capabilities(activation, () => {});
  const state = initializePlugin({ projectPath: directory, environment: f.environment, embeddingProvider: null, host });
  activation.own(`runtime:${state.dbPath}`, () => shutdownPlugin(state));
  activation.register(() => state.fileWatcher?.stop());
  cleanups.push(activation.cleanup);
  if (ready) publishSamsRuntimeReadiness(directory);
  if (initializer) activation.publishReady('authority');
  registerCotenancyProbe(activation, state, f.root, readerFixture);
  if (waitForWatcher) await wait(() => !!state.fileWatcher && state.backgroundTasks?.size === 0);
  return { activation, state };
}
const check = (key: string, a: Activation, stage = 'activated') => registry.get(key)!.get(a.owner)!(stage);
async function authorityTurn(world: Awaited<ReturnType<typeof activate>>) {
  const host = fakeHost(world.state.projectPath);
  const sessionID = 'cp107-route2-' + world.activation.owner;
  host.sessions.set(sessionID, { id: sessionID });
  world.state.db!.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  await registerShaping(host, world.activation, world.state);
  const event = { sessionID, agent: 'ordinary-agent', system: [] as Array<{ type: 'text'; text: string }>, tools: {} };
  await host.request('context', event);
  expect(event.system.length).toBe(1);
  expect(world.activation.ready).toBe(true);
  expect(world.activation.readinessRoute).toBe('authority');
}
async function admissionTurn(world: Awaited<ReturnType<typeof activate>>) {
  const host = fakeHost(world.state.projectPath);
  const sessionID = 'cp107-route1-' + world.activation.owner;
  host.agents = [{ id: 'ordinary-agent' }];
  host.sessions.set(sessionID, { id: sessionID });
  world.state.db!.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  world.state.sessionManager.getOrCreateSession(world.state.db!, sessionID, world.state.projectPath)
    .context.samsSessionStartupCompleted = true;
  await registerWork(host, world.activation, world.state);
  const event: SessionPrompt = { sessionID, messageID: 'msg_route1', prompt: { text: 'Review the synthetic project.' },
    delivery: 'steer', notices: [] };
  await host.dispatch('prompt', event);
  expect(event.notices).toHaveLength(1);
  expect(event.notices[0].text).toContain('Your session ID: ' + sessionID);
  expect(world.activation.ready).toBe(true);
  expect(world.activation.readinessRoute).toBe('admission');
}
async function sample(stage: string) {
  const results: Record<string, Array<{id: string; value: string}>> = {};
  for (const [item, callbacks] of registry) results[item] = await Promise.all([...callbacks].map(async ([id, callback]) => {
    const v = await callback(stage); return { id, value: v === true ? 'PASS' : v === false ? 'FAIL' : v };
  }));
  return results;
}

h4Test('H4 reader: seeded peer, actual slot and Worker, owner drain and B continuity', async () => {
  const f = fixture('cp107-h4-reader-');
  const aDir = join(f.root, 'project-a'), bDir = join(f.root, 'project-b');
  const open = (path: string) => activate(f, path, false, false, false, true);
  const a = await open(aDir), b = await open(bDir);
  const ledger = join(f.root, 'cp107-h4', 'observations.jsonl');
  const latest = (event: string, stage?: string) => readFileSync(ledger, 'utf8').trim().split(/\r?\n/)
    .map(line => JSON.parse(line)).findLast(row => row.event === event && (stage === undefined || row.stage === stage));
  const activated = await sample('activated');
  if (latest('reader-fixture-failed')) throw new Error(JSON.stringify(latest('reader-fixture-failed')));
  expect(latest('reader-peer')).toMatchObject({ searched: true });
  expect(activated.singleton.every(row => row.value === 'UNESTABLISHED')).toBe(true); // Broker limb is separately unproven.
  const peer = latest('reader-peer');
  expect(peer).toMatchObject({ owner: a.activation.owner, searched: true });
  const slot = Reflect.get(globalThis, SEARCH_READER_SLOT) as SearchReader;
  const worker = slot.worker;
  expect(worker).toBeDefined();
  expect(latest('reader-singleton', 'activated')).toMatchObject({ same: true, value: true });

  // A structurally identical realm slot or a replacement Worker is not the same retained reader.
  const clone = Object.assign(Object.create(Object.getPrototypeOf(slot)), slot);
  try {
    Reflect.set(globalThis, SEARCH_READER_SLOT, clone);
    receipt('reader-replaced-with-clone', 'singleton', false, await check('singleton', b.activation));
  } finally { Reflect.set(globalThis, SEARCH_READER_SLOT, slot); }
  try {
    slot.worker = undefined;
    receipt('reader-worker-reset', 'singleton', false, await check('singleton', b.activation));
  } finally { slot.worker = worker; }

  // Supplement to the pinned native walk: its child does not enable controlled test jobs.
  // A real WAL mark is held in a synthetic Worker job while A disposes. Never use C as a Location.
  const writer = new Database(peer.path);
  writer.exec('PRAGMA busy_timeout=0; PRAGMA wal_autocheckpoint=0; CREATE TABLE h4_reader_mark(v); INSERT INTO h4_reader_mark VALUES(0)');
  const checkpoint = () => writer.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()!;
  expect(checkpoint().busy).toBe(0);
  const reader = a.state.host!.searchReader!;
  const job = { kind: 'test-hold', db: { path: peer.path, route: 'file-peer' }, input: { projectId: 'h4-peer', ms: 3_200 } } as const;
  const submit = () => reader.read(job, a.activation.abort.signal, () => {}).then(() => 'unexpected success', String);
  const held = submit();
  try {
    await wait(() => {
      if (slot.running?.pending.activation !== a.activation) return false;
      writer.exec('INSERT INTO h4_reader_mark VALUES(1)');
      return checkpoint().busy === 1;
    });
    const queued = submit();
    const waiting = slot.queue.at(-1)!;
    expect(waiting.activation).toBe(a.activation);
    await a.activation.cleanup();
    expect(await queued).toContain('SEARCH_READER_DISPOSED');
    expect(checkpoint().busy).toBe(1);
    receipt('reader-real-held-mark', 'resources', 'UNESTABLISHED', await check('resources', a.activation, 'disposed'));

    slot.queue.push(waiting);
    try { receipt('reader-queue-not-cleared', 'resources', false, await check('resources', a.activation, 'disposed')); }
    finally { slot.queue.pop(); }
    const op = [...a.activation.operations.values()].find(value => value.kind === 'search-read')!;
    expect(op).toBeTruthy();
    const retained = a.activation.registry.residuals.get(op.id)!;
    expect(retained).toBeTruthy();
    a.activation.operations.delete(op.id); a.activation.registry.residuals.delete(op.id);
    try { receipt('reader-custody-reported-complete-too-early', 'resources', false, await check('resources', a.activation, 'disposed')); }
    finally { a.activation.operations.set(op.id, op); a.activation.registry.residuals.set(op.id, retained); }

    // The predecessor still holds its file-index single flight during the residual.
    // Reopening the Location need not and must not wait for its watcher to publish.
    const replacement = await activate(f, aDir, false, false, false, true, false);
    expect(replacement.activation.admitting).toBe(true);
    expect(await held).toContain('SEARCH_READER_DISPOSED');
    await wait(() => a.activation.disposed);
    expect(checkpoint()).toEqual({ busy: 0, log: 0, checkpointed: 0 });
  } finally { await held; writer.close(true); }
  const reloaded = await sample('reload-1');
  expect(reloaded.singleton.every(row => row.value === 'UNESTABLISHED')).toBe(true);
  expect(latest('reader-singleton', 'reload-1')).toMatchObject({ same: true, value: true });
  expect(latest('reader-peer-continuity', 'reload-1')).toMatchObject({ owner: b.activation.owner, value: true });
  expect(reloaded.resources.find(row => row.id === a.activation.owner)?.value).toBe('PASS');
  expect(Reflect.get(globalThis, SEARCH_READER_SLOT)).toBe(slot);
  expect(slot.worker).toBe(worker);
});

h4Test('H4 probe: absent harness Map remains inert', async () => {
  const f = fixture('cp107-h4-inert');
  Reflect.deleteProperty(globalThis, key);
  const a = await activate(f, f.directory);
  expect(existsSync(join(f.root, 'cp107-h4'))).toBe(false);
  expect(registry.size).toBe(0);
  await a.activation.cleanup();
});

h4Test('H4 actual manifest callbacks cover A/B/replacement/disposal; readiness stays unestablished', async () => {
  const f = fixture('cp107-h4-positive');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  const bOwner = b.activation, bWatcher = b.state.fileWatcher;
  const activated = await sample('activated');
  for (const item of ['identity', 'locks', 'resources']) expect(activated[item].every(r => r.value === 'PASS')).toBe(true);
  expect(activated.singleton.every(r => r.value === 'UNESTABLISHED')).toBe(true); // No broker was exercised.
  expect(activated.readiness.every(r => r.value === 'UNESTABLISHED')).toBe(true);
  await a.activation.cleanup();
  const replacement = await activate(f, f.directory);
  expect(replacement.activation).not.toBe(a.activation);
  expect(b.activation).toBe(bOwner); expect(b.state.fileWatcher).toBe(bWatcher);
  const reloaded = await sample('reload-1');
  for (const item of ['identity', 'locks', 'resources']) expect(reloaded[item].map(r => r.value)).toEqual(['PASS','PASS','PASS']);
  expect(reloaded.singleton.map(r => r.value)).toEqual(['UNESTABLISHED','UNESTABLISHED','UNESTABLISHED']);
  expect(reloaded.readiness.map(r => r.value)).toEqual(['UNESTABLISHED','UNESTABLISHED','UNESTABLISHED']);
  await b.activation.cleanup(); const changedB = await activate(f, join(f.root, 'project-b'));
  receipt('B-owner-replaced-on-A-walk', 'identity', false, await check('identity', changedB.activation, 'reload-2'));
  await changedB.activation.cleanup();
  await replacement.activation.cleanup(); await b.activation.cleanup();
  const disposed = await sample('disposed');
  for (const item of ['identity', 'locks', 'resources']) expect(disposed[item].map(r => r.value)).toEqual(['PASS','PASS','PASS','PASS']);
  expect(disposed.singleton.map(r => r.value)).toEqual(['UNESTABLISHED','UNESTABLISHED','UNESTABLISHED','UNESTABLISHED']);
  console.log('CP107-H4-SNAPSHOTS ' + JSON.stringify({ home: f.root, pid: process.pid, activated, reloaded, disposed }));
});

h4Test('H4 identity broken variant: actual owner is process.pid', async () => {
  const f = fixture('cp107-h4-pid'); const a = await activate(f, f.directory, true);
  receipt('owner=process.pid', 'identity', false, await check('identity', a.activation));
});

h4Test('H4 singleton broken variant: replacement has the same printed schema/name', async () => {
  const f = fixture('cp107-h4-singleton'); const a = await activate(f, f.directory);
  const slot = Symbol.for('dtd.sams.v2.settlement.v1');
  const original = Object.getOwnPropertyDescriptor(globalThis, slot)!;
  const clone = { ...original.value };
  expect(JSON.stringify(clone)).toBe(JSON.stringify(original.value));
  try {
    Object.defineProperty(globalThis, slot, { ...original, value: clone });
    receipt('same-name-slot-replacement', 'singleton', false, await check('singleton', a.activation));
  } finally { Object.defineProperty(globalThis, slot, original); }
});

// CP-stm-132 D (porter ISC 19256): the OWL corpus registry is one of the probe's singleton slots.
h4Test('H4 singleton broken variant: the OWL corpus registry replaced by an identical-schema clone', async () => {
  const f = fixture('cp132-h4-corpus-registry'); const a = await activate(f, f.directory);
  const slot = Symbol.for('dtd.sams.owl-corpus-registry.v1');
  const original = Object.getOwnPropertyDescriptor(globalThis, slot)!;
  expect(original.value.entries.has(a.activation.owner)).toBe(true); // installed at activation setup, before the probe
  // Unchanged: the slot comparison holds, so the key is not FAIL (UNESTABLISHED only because no broker was exercised).
  receipt('corpus-registry-unchanged', 'singleton', 'UNESTABLISHED', await check('singleton', a.activation));
  const clone = { schema: original.value.schema, entries: new Map(original.value.entries) };
  expect([clone.schema, [...clone.entries.keys()]]).toEqual([original.value.schema, [...original.value.entries.keys()]]);
  try {
    Object.defineProperty(globalThis, slot, { ...original, value: clone });
    receipt('corpus-registry-replacement', 'singleton', false, await check('singleton', a.activation));
  } finally { Object.defineProperty(globalThis, slot, original); }
});

h4Test('H4 resources broken variant: disposed is true but the real DB remains usable', async () => {
  const f = fixture('cp107-h4-resource'); const a = await activate(f, f.directory);
  await check('resources', a.activation); // capture the actual running watcher before disposal
  const runtime = a.activation.resources.find(r => r.name.startsWith('runtime:'))!;
  const close = runtime.close; runtime.close = () => {};
  cleanups.push(close);
  await a.activation.cleanup(); expect(a.activation.disposed).toBe(true);
  expect(a.state.db!.query('SELECT 1').get()).toBeTruthy();
  const observed = await check('resources', a.activation, 'disposed');
  receipt('disposed-with-live-db', 'resources', false, observed);
  console.log('CP107-H4-BROKEN-RESOURCE ' + JSON.stringify({ resources: [{ id: a.activation.owner, value: observed === false ? 'FAIL' : observed }] }));
}, 20_000);

h4Test('H4 locks broken variant: release residual backup/file leases at Cleanup', async () => {
  const f = fixture('cp107-h4-locks'); const a = await activate(f, f.directory);
  const gate = deferred(); cleanups.push(() => gate.resolve());
  const lease = tryAcquireSingleFlight('backup', a.state.dbPath!, a.activation.owner)!;
  a.activation.own(lease.key, () => { lease.release(); });
  void a.activation.run('h4-uncooperative', () => gate.promise, [lease.key]);
  await a.activation.cleanup();
  expect(a.activation.registry.residuals.size).toBeGreaterThan(0);
  receipt('residual-retained-positive', 'locks', true, await check('locks', a.activation, 'disposed'));
  receipt('residual-is-not-closed', 'resources', 'UNESTABLISHED', await check('resources', a.activation, 'disposed'));
  releaseSingleFlightOwner(a.activation.owner);
  receipt('release-all-including-residual', 'locks', false, await check('locks', a.activation, 'disposed'));
  gate.resolve(); await wait(() => a.activation.disposed);
});

h4Test('H4 readiness snapshot: never-ready peer unchanged by A reload stays UNESTABLISHED', async () => {
  const f = fixture('cp107-h4-never-ready');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  expect((await sample('activated')).readiness.map(row => row.value)).toEqual(['UNESTABLISHED','UNESTABLISHED']);
  await a.activation.cleanup();
  const replacement = await activate(f, f.directory);
  expect(b.activation.ready).toBe(false);
  expect((await sample('reload-1')).readiness.map(row => row.value)).toEqual(['UNESTABLISHED','UNESTABLISHED','UNESTABLISHED']);
  const rows = readFileSync(join(f.root, 'cp107-h4/observations.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const observation = rows.findLast(row => row.event === 'readiness-observed');
  expect(observation.peerChanged).toBe(false);
  expect(observation.reason).toBe('Missing two-location baseline or successful adopted admission/shaping publication for an activation');
  expect(replacement.activation.ready).toBe(false);
});

h4Test('H4 readiness snapshot: ready peer cleared by A reload FAILs', async () => {
  const f = fixture('cp107-h4-ready-lost');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  await authorityTurn(a); await authorityTurn(b); await sample('activated');
  await a.activation.cleanup(); const replacement = await activate(f, f.directory); await authorityTurn(replacement);
  b.activation.ready = false; // Broken A reload: the peer loses its real ready bit.
  expect(await check('readiness', replacement.activation, 'reload-1')).toBe(false);
  const rows = readFileSync(join(f.root, 'cp107-h4/observations.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows.findLast(row => row.event === 'readiness-observed').peerChanged).toBe(true);
});

h4Test('H4 readiness snapshot: ready peer unchanged by A reload PASSes', async () => {
  const f = fixture('cp107-h4-ready-unchanged');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  await authorityTurn(a); await authorityTurn(b); await sample('activated');
  await a.activation.cleanup(); const replacement = await activate(f, f.directory); await authorityTurn(replacement);
  expect((await sample('reload-1')).readiness.map(row => row.value)).toEqual(['PASS','PASS','PASS']);
});

h4Test('H4 readiness snapshot: a legitimately changed earned route is not a loss', async () => {
  const f = fixture('cp107-h4-route-changed');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  await authorityTurn(a); await authorityTurn(b); await sample('activated');
  await a.activation.cleanup(); const replacement = await activate(f, f.directory); await authorityTurn(replacement);
  await admissionTurn(b); // B's own legitimate turn may earn a different route.
  expect(b.activation.ready).toBe(true);
  expect(await check('readiness', replacement.activation, 'reload-1')).toBe(true);
});

h4Test('H4 readiness snapshot: B legitimately gains readiness during the walk without FAIL', async () => {
  const f = fixture('cp107-h4-readiness-gain');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  await authorityTurn(a); await sample('activated');
  expect(b.activation.ready).toBe(false);
  await a.activation.cleanup(); const replacement = await activate(f, f.directory); await authorityTurn(replacement);
  await authorityTurn(b);
  expect((await sample('reload-1')).readiness.map(row => row.value)).toEqual(['PASS','PASS','PASS']);
});

h4Test('H4 readiness: route 2 survives A reload and detects a live B losing readiness', async () => {
  const f = fixture('cp107-h4-route2');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  expect(await check('readiness', b.activation)).toBe('UNESTABLISHED');
  await authorityTurn(a); await authorityTurn(b);
  const activated = await sample('activated');
  expect(activated.readiness.map(row => row.value)).toEqual(['PASS', 'PASS']);
  await a.activation.cleanup();
  const replacement = await activate(f, f.directory);
  expect(await check('readiness', b.activation, 'reload-1')).toBe('UNESTABLISHED');
  await authorityTurn(replacement);
  expect(await check('readiness', b.activation, 'reload-1')).toBe(true);
  b.activation.ready = false;
  receipt('B-loses-ready-after-A-reload', 'readiness', false, await check('readiness', replacement.activation, 'reload-2'));
  b.activation.ready = true;
  await b.activation.cleanup();
  const changedB = await activate(f, join(f.root, 'project-b'));
  await authorityTurn(changedB);
  receipt('B-replaced-after-A-reload', 'readiness', false, await check('readiness', replacement.activation, 'reload-3'));
  await changedB.activation.cleanup();
  await replacement.activation.cleanup(); await b.activation.cleanup();
  expect(await check('readiness', b.activation, 'disposed')).toBe(true);
});

h4Test('H4 readiness: successful admission route 1 survives replacement and cleanup', async () => {
  const f = fixture('cp107-h4-route1');
  const a = await activate(f, f.directory), b = await activate(f, join(f.root, 'project-b'));
  await admissionTurn(a); await admissionTurn(b);
  expect((await sample('activated')).readiness.map(row => row.value)).toEqual(['PASS', 'PASS']);
  await a.activation.cleanup();
  const replacement = await activate(f, f.directory);
  expect(await check('readiness', b.activation, 'reload-1')).toBe('UNESTABLISHED');
  await admissionTurn(replacement);
  expect(await check('readiness', b.activation, 'reload-1')).toBe(true);
  // A normal context publication may subsequently earn route 2 for the same activation.
  await authorityTurn(replacement);
  expect(await check('readiness', replacement.activation, 'reload-1')).toBe(true);
  await replacement.activation.cleanup(); await b.activation.cleanup();
  expect(await check('readiness', b.activation, 'disposed')).toBe(true);
});

for (const kind of ['initializer', 'work:context', 'shaping:context', 'non-adopted'] as const)
  h4Test(`H4 readiness broken admission variant: ${kind}`, async () => {
    const f = fixture('cp107-h4-invalid-admission-' + kind.replace(':', '-'));
    const a = await activate(f, f.directory);
    if (kind !== 'non-adopted') a.state.db!.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
    if (kind === 'initializer') a.activation.publishReady('admission');
    else await a.activation.run(kind === 'non-adopted' ? 'work:prompt' : kind,
      () => a.activation.publishReady('admission'), [], 'cp107-invalid-admission');
    receipt('invalid-admission-' + kind, 'readiness', false, await check('readiness', a.activation));
    // A later valid attachment cannot erase the premature/wrong-route publication.
    await admissionTurn(a);
    expect(await check('readiness', a.activation)).toBe(false);
  });

h4Test('H4 readiness: an authority label cannot borrow the admission operation', async () => {
  const f = fixture('cp107-h4-authority-in-admission');
  const a = await activate(f, f.directory);
  a.state.db!.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
  await a.activation.run('work:prompt', () => a.activation.publishReady('authority'), [], 'cp107-wrong-authority');
  receipt('authority-inside-work-prompt', 'readiness', false, await check('readiness', a.activation));
});

for (const mode of ['publish', 'clear', 'initializer'] as const) h4Test(`H4 readiness broken variant: ${mode} changes an actual predicate`, async () => {
  const f = fixture('cp107-h4-ready-' + mode);
  const a = await activate(f, f.directory, false, mode === 'clear', mode === 'initializer');
  const b = await activate(f, join(f.root, 'project-b'));
  await authorityTurn(b);
  if (mode === 'initializer') {
    receipt('readiness-initializer-before-route2', 'readiness', false, await check('readiness', a.activation));
    await authorityTurn(a); // A later valid push cannot erase the early-ready defect.
  } else {
    await authorityTurn(a);
    receipt('readiness-route2-positive', 'readiness', true, await check('readiness', a.activation));
  }
  if (mode === 'publish') publishSamsRuntimeReadiness(f.directory);
  if (mode === 'clear') clearAllSamsRuntimeReadiness();
  receipt('readiness-' + mode, 'readiness', false, await check('readiness', a.activation));
});

h4Test('H4 readiness broken variant: actual setup publishes authority on initializer return', async () => {
  const f = fixture('cp107-h4-ready-late-initializer');
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, 'sams.json'), JSON.stringify({ federation_root: false }));
  let actual!: Activation;
  cleanups.push(await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null,
    observe: activation => { actual = activation; activation.publishReady('authority'); } }));
  receipt('late-initializer-authority-label', 'readiness', false, await check('readiness', actual));
});

h4Test('H4 readiness: non-adopted shaping publication cannot earn a guarded-route witness', async () => {
  const f = fixture('cp107-h4-ready-not-adopted');
  const a = await activate(f, f.directory);
  await a.activation.run('shaping:context', () => a.activation.publishReady('authority'), [], 'non-adopted-session');
  receipt('non-adopted-shaping-publication', 'readiness', false, await check('readiness', a.activation));
});

const PWSH = powerShell7();
h4Test('H4 specifics: actual files, a live owned child and false residual completion discriminate', async () => {
  const f = fixture('cp107-h4-specifics'); const a = await activate(f, f.directory);
  await sample('activated'); await a.activation.cleanup(); await sample('disposed');
  const snapshot = join(f.root, 'snapshot.json');
  writeFileSync(snapshot, JSON.stringify({ pid: process.pid, stage: 'disposed' }));
  const script = fileURLToPath(new URL('../../../scripts/v2/h4/check-specifics.ps1', import.meta.url));
  const run = () => {
    const began = performance.now();
    const r = Bun.spawnSync([rootOf(PWSH),'-NoProfile','-File',script,'-Home',f.root,'-Snapshot',snapshot], { stdout:'pipe',stderr:'pipe' });
    console.log('CP107-H4-SPECIFICS-STEP ' + JSON.stringify({ ms: performance.now() - began }));
    expect(r.exitCode).toBe(0); expect(r.stderr.toString()).toBe('');
    const text=r.stdout.toString().trim();expect(['true','false','UNESTABLISHED']).toContain(text);
    return text === 'UNESTABLISHED' ? 'UNESTABLISHED' : text === 'true';
  };
  const ledger = join(f.root, 'cp107-h4/observations.jsonl');
  const before = readFileSync(ledger, 'utf8');
  receipt('specifics-without-broker-proof','specifics','UNESTABLISHED',run());
  const outside = join(f.root, '..', 'cp107-owned-outside-home.txt');
  writeFileSync(outside, 'owned negative control, outside THIS scratch home only');
  appendFileSync(ledger, JSON.stringify({ owner:a.activation.owner,event:'write',path:outside })+'\n');
  receipt('specifics-outside-write','specifics',false,run()); writeFileSync(ledger,before);
  const childFile = join(f.root,'cp107-activation-child.ts');
  writeFileSync(childFile,'await Bun.sleep(2500);\n');
  const child = Bun.spawn([process.execPath,'--no-env-file',childFile],{stdout:'ignore',stderr:'ignore'});
  appendFileSync(ledger,JSON.stringify({owner:a.activation.owner,event:'owned-child',pid:child.pid,operation:'none'})+'\n');
  receipt('specifics-orphaned-owned-child','specifics',false,run());
  await child.exited; writeFileSync(ledger,before);
  const b = await activate(f,join(f.root,'residual-project'));
  const gate=deferred(); cleanups.push(()=>gate.resolve());
  void b.activation.run('h4-specifics-residual',()=>gate.promise);
  await b.activation.cleanup(); await sample('disposed');
  const residual=[...b.activation.registry.residuals.values()].find(op=>op.owner===b.activation.owner)!;
  expect(residual).toBeTruthy();
  receipt('specifics-live-residual-without-broker-proof','specifics','UNESTABLISHED',run());
  appendFileSync(ledger,JSON.stringify({owner:b.activation.owner,event:'residual-complete',operations:[{id:residual.id}]})+'\n');
  receipt('specifics-false-completion','specifics',false,run());
  gate.resolve(); await wait(()=>b.activation.disposed);
// Five external PowerShell/process censuses plus the live-child wait need an
// execution envelope, not a weakened resource/lease/false-completion predicate.
}, 40_000, skipWithout(PWSH, import.meta.path, 'the PowerShell 7 H4 specifics check'));

h4Test('H4 fixture isolation discriminates an unrelated active backup job', async () => {
  const f = fixture('cp107-h4-foreign-job');
  const a = await activate(f, f.directory);
  await check('resources', a.activation);
  await a.activation.cleanup();
  const controller = new AbortController();
  // A non-I/O Worker fixture exercises the real launcher's active-job bookkeeping.
  const foreign = launchBackupJob({ db: a.state.db!, owner: 'cp107-h4-foreign', signal: controller.signal,
    config: {} as BackupLaunchRequest['config'],
    federation: { dbPath: join(f.root, 'foreign-federation.db') } as BackupLaunchRequest['federation'],
    workerFactory: () => ({ postMessage() {}, addEventListener() {}, terminate() {} }) });
  try {
    expect(foreign.status).toBe('started');
    expect(activeBackupJobIds()).toContain(foreign.jobId!);
    receipt('foreign-job-contaminates-same-realm', 'resources', false, await check('resources', a.activation, 'disposed'));
    await runIsolated('H4 actual manifest callbacks cover A/B/replacement/disposal; readiness stays unestablished');
    expect(activeBackupJobIds()).toContain(foreign.jobId!); // not a pass caused by the foreign job settling
  } finally { controller.abort(); await foreign.done; }
});
