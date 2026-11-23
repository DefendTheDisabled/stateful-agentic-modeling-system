import { afterAll, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, cpSync, mkdtempSync, writeFileSync, statSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeLinuxExecBlock, encodeLinuxServerCommit, LINUX_COMMIT_CAP, LINUX_SERVER_RELEASE_SCHEMA,
  type LinuxGuardAck, type LinuxServerRelease } from '../../src/embedding/broker/linux-bootstrap.js';
import { ensurePrivateLinuxDirectory, LinuxProcessReference, readLinuxScope, readLinuxIdentity, qualifyLinuxRuntime,
  readPrivateLinuxRecord, writePrivateLinuxRecord, LINUX_LLAMA_OWNERSHIP_SCHEMA } from '../../src/embedding/broker/linux-ownership.js';
import { LinuxCustody } from '../../src/embedding/broker/adapter-linux.js';
import { FrameReader, encodeRequestFrame } from '../../src/embedding/broker/framing.js';
import assert from 'node:assert/strict';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { compiledOpencode, linuxCpuBundle, rootOf, skipWithout } from '../fixtures/external-material.js';

// Real-bundle, capability-fixture and compiled-host cases need maintainer-supplied material; without it they skip and say why.
const CPU_BUNDLE = linuxCpuBundle(), COMPILED_HOST = compiledOpencode();
const withBundle = test.skipIf(skipWithout(CPU_BUNDLE, import.meta.path, 'real-bundle and capability-fixture tests'));
const withHost = test.skipIf(skipWithout(COMPILED_HOST, import.meta.path, 'the compiled-host Bun-mode test'));

const root = mkdtempSync(join(tmpdir(), 'cp121-shim-'));
writeFileSync(join(root, 'OWNER.txt'), 'CP121 A model-free generated shim tests; retained by run121 owner\n');
const children = new Set<ReturnType<typeof Bun.spawn>>();
const parent = join(import.meta.dir, '../fixtures/embedding-broker/cp121-shim-parent.ts');
const target = join(import.meta.dir, '../fixtures/embedding-broker/cp121-exec-target.py');
const scope = readLinuxScope();
afterAll(async () => { for (const c of children) { if (c.exitCode === null) c.kill('SIGKILL'); await c.exited; } });
async function start(mode = 'normal', executable = process.execPath) {
  const directory = ensurePrivateLinuxDirectory(join(root, `run-${children.size}`));
  const child = Bun.spawn([executable, '--no-env-file', '--conditions=browser', parent, directory, mode],
    { env: { ...process.env, BUN_BE_BUN: '1', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  children.add(child);
  const reader = child.stdout.getReader(); let bytes = Buffer.alloc(0);
  while (!bytes.includes(10)) {
    const next = await reader.read(); if (next.done) throw new Error(`parent_ended_${await child.exited}:${await new Response(child.stderr).text()}`);
    bytes = Buffer.concat([bytes, next.value]);
  }
  const e = bytes.indexOf(10), first = JSON.parse(bytes.subarray(0, e).toString());
  let output = bytes.subarray(e + 1).toString();
  const done = (async () => { for (;;) { const next = await reader.read(); if (next.done) break; output += Buffer.from(next.value).toString(); } return output; })();
  const ack: LinuxGuardAck = first.ack;
  const release: LinuxServerRelease = { ...scope, schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go', workerGeneration: 'a'.repeat(32),
    server: { pid: ack.pid, startTicks: ack.startTicks }, worker: ack.parent };
  return { child, first, release, done, getOutput: () => output };
}
const block = () => encodeLinuxExecBlock('/usr/bin/python3', [target], {});
test('STACKED FILTER GATE: freeze -> Bun shim -> five-thread exec preserves guards and denies guard changes/processes', async () => {
  const r = await start();
  expect(r.first.actualPid).toBe(r.release.server.pid);
  expect(r.first.workerGuard.guardPolicy).toBe('linux-x64-llama-worker/1');
  expect(r.first.ack.guards.seccompFilters).toBeGreaterThanOrEqual(r.first.workerGuard.guards.seccompFilters + 1);
  r.child.stdin.write(encodeLinuxServerCommit(r.release, block())); await r.child.stdin.end();
  expect(await r.child.exited, await new Response(r.child.stderr).text()).toBe(0);
  const observed = JSON.parse((await r.done).trim());
  expect(observed.pid).toBe(r.release.server.pid); expect(observed.parent).toBe(r.child.pid);
  expect(observed.core).toEqual([1, 1]); expect(observed.pdeath).toBe(9);
  expect(observed.threads).toHaveLength(5);
  for (const t of observed.threads) { expect(t.slice(0, 2)).toEqual([1, 2]); expect(t[2]).toBeGreaterThanOrEqual(2); }
  for (const key of ['setcore', 'prlimit', 'pdeath_change']) expect(observed[key]).toEqual([-1, 1]);
  expect(observed.readlimit).toEqual([0, 0]); expect(observed.clone3).toEqual([-1, 38]);
  expect(observed.fork).toBe(1); expect(observed.subprocess).toBe(1);
}, 15000);
test('opposite process-closure control: public fixture without filters can fork and exec a subprocess', async () => {
  const c = Bun.spawn(['/usr/bin/python3', target], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }); children.add(c);
  expect(await c.exited).toBe(0); const out = JSON.parse(await new Response(c.stdout).text());
  expect(out.fork).toBe(0); expect(out.subprocess).toBe(0);
});
for (const mode of ['one-piece', 'bytewise', 'truncated', 'trailing', 'oversized', 'malformed', 'wrong-parent-ticks', 'wrong-generation', 'copied-packet']) {
  test(`finite commit grammar / exact identity: ${mode}`, async () => {
    const r = await start(); let release = r.release;
    if (mode === 'wrong-parent-ticks') release = { ...release, worker: { ...release.worker, startTicks: (BigInt(release.worker.startTicks) + 1n).toString() } };
    if (mode === 'wrong-generation') release = { ...release, workerGeneration: 'b'.repeat(32) };
    if (mode === 'copied-packet') { const other = await start(); release = other.release; await other.child.stdin.end(); expect(await other.child.exited).toBe(82); }
    let packet = encodeLinuxServerCommit(release, block());
    if (mode === 'truncated') packet = packet.subarray(0, packet.length - 1);
    if (mode === 'trailing') packet = Buffer.concat([packet, Buffer.from('X')]);
    if (mode === 'oversized') packet = Buffer.alloc(LINUX_COMMIT_CAP + 1, 67);
    if (mode === 'malformed') packet[0] = 0;
    if (mode === 'bytewise') { for (const b of packet) { r.child.stdin.write(Uint8Array.of(b)); await Bun.sleep(1); } }
    else r.child.stdin.write(packet);
    await r.child.stdin.end();
    const valid = mode === 'one-piece' || mode === 'bytewise';
    expect(await r.child.exited).toBe(valid ? 0 : 82);
    expect((await r.done).trim().length > 0).toBe(valid);
  }, 15000);
}
test('worker kill settles the recorded exec incarnation within 1s, independent of reparenting', async () => {
  const r = await start(); const packet = encodeLinuxServerCommit(r.release, encodeLinuxExecBlock('/usr/bin/python3', [target, 'hold'], {}));
  r.child.stdin.write(packet); await r.child.stdin.end();
  const end = performance.now() + 3000; while (!r.getOutput().includes('\n') && performance.now() < end) await Bun.sleep(10);
  expect(r.getOutput()).toContain('"pdeath": 9');
  const captured = LinuxProcessReference.capture(scope, r.release.server); expect(captured.status).toBe('live');
  try {
    r.child.kill('SIGKILL'); await r.child.exited;
    const limit = performance.now() + 1000;
    if (captured.status === 'live') {
      while (captured.reference.liveness() === 'alive' && performance.now() < limit) await Bun.sleep(10);
      expect(captured.reference.liveness()).toBe('dead');
    }
  } finally { if (captured.status === 'live') { await captured.reference.terminate(); captured.reference.close(); } }
}, 10000);
test('exec target metadata: ordinary CPU executable passes; set-ID target cannot exec', async () => {
  const copied = join(root, 'setid-true'); copyFileSync('/usr/bin/true', copied);
  // Bun 1.3.14 chmodSync masks special bits: use the actual chmod tool, then
  // prove the fixture's metadata before testing the native refusal.
  const chmod = Bun.spawn(['/usr/bin/chmod', '4755', copied]); expect(await chmod.exited).toBe(0);
  expect(statSync(copied).mode & 0o7777).toBe(0o4755);
  const r = await start(); r.child.stdin.write(encodeLinuxServerCommit(r.release, encodeLinuxExecBlock(copied, [], {}))); await r.child.stdin.end();
  expect(await r.child.exited).toBe(83); expect(await r.done).toBe('');
});
withBundle('real b11811 CPU-only executable runs through the stacked shim (no CUDA backend supplied)', async () => {
  const bundle = rootOf(CPU_BUNDLE);
  const r = await start(); r.child.stdin.write(encodeLinuxServerCommit(r.release,
    encodeLinuxExecBlock(join(bundle!, 'llama-server'), ['--list-devices'], { HOME: root, XDG_CONFIG_HOME: root, LLAMA_API_KEY: 'fixture' })));
  await r.child.stdin.end(); expect(await r.child.exited, await new Response(r.child.stderr).text()).toBe(0);
  expect(await r.done).not.toContain('CUDA0');
}, 10000);
test('a full packet without EOF cannot exec; the same packet commits after EOF', async () => {
  const r = await start(); r.child.stdin.write(encodeLinuxServerCommit(r.release, block())); await r.child.stdin.flush();
  await Bun.sleep(100); expect(r.child.exitCode).toBeNull(); expect(r.getOutput()).toBe('');
  await r.child.stdin.end(); expect(await r.child.exited).toBe(0); expect(await r.done).toContain('"pdeath": 9');
});
test('pre-filter helper receives the victim packet but cannot accept its exact process permission', async () => {
  const r = await start('prefilter-copy'); r.child.stdin.write(encodeLinuxServerCommit(r.release, block())); await r.child.stdin.end();
  expect(await r.child.exited).toBe(0);
  const lines = (await r.done).trim().split('\n').map(line => JSON.parse(line));
  const helper = lines.find(line => line.helper)?.helper;
  expect(helper).toBeDefined(); expect(helper.accepted).toBe(false); expect(helper.pid).not.toBe(r.release.server.pid);
  expect(lines.find(line => line.pid === r.release.server.pid)?.pdeath).toBe(9);
});
test('unarmed opposite control: worker death leaves the same public target alive', async () => {
  const c = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/cp121-unarmed-parent.ts')],
    { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env: buildCurrentIsolatedChildEnvironment() }); children.add(c);
  const reader = c.stdout.getReader(); let text = '';
  while (!text.includes('\n')) { const part = await reader.read(); if (part.done) throw new Error('unarmed_target_missing'); text += Buffer.from(part.value).toString(); }
  const observed = JSON.parse(text.split('\n')[0]!); expect(observed.pdeath).toBe(0);
  const identity = { pid: observed.pid, startTicks: (await import('../../src/embedding/broker/linux-ownership.js')).readLinuxIdentity(observed.pid, scope)!.startTicks };
  const capture = LinuxProcessReference.capture(scope, identity); expect(capture.status).toBe('live');
  try { c.kill('SIGKILL'); await c.exited; await Bun.sleep(100); if (capture.status === 'live') expect(capture.reference.liveness()).toBe('alive'); }
  finally { if (capture.status === 'live') { await capture.reference.terminate(); capture.reference.close(); } await reader.cancel(); }
});
for (const mode of ['service', 'wrong-go', 'wrong-ack', 'probe']) (mode === 'probe' ? withBundle : test)(`product worker launch boundary / fake supervisor: ${mode}`, async () => {
  const directory = ensurePrivateLinuxDirectory(join(root, `native-${mode}`));
  const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
    join(import.meta.dir, '../fixtures/embedding-broker/cp121-native-parent.ts'), directory, mode, process.env.SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE!],
    { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }); children.add(c);
  const output = new Response(c.stdout).text(), errors = new Response(c.stderr).text();
  expect(await c.exited, await errors).toBe(0);
  const lines = (await output).trim().split('\n').map(line => JSON.parse(line));
  if (mode === 'service') { expect(lines[0].frame.type).toBe('server_guarded'); expect(lines[1].calls).toBe(1);
    expect(lines[1].observed.pid).toBe(lines[0].frame.server.pid); expect(lines[1].observed.pdeath).toBe(9); }
  else expect(lines.at(-1)).toMatchObject({ kind: mode === 'probe' ? 'model_setup_refused' : 'gpu_incident',
    cause: mode === 'probe' ? 'device' : 'none', calls: mode === 'wrong-go' ? 1 : 0 });
}, 15000);
test('CPU /1 initial record bytes retain the exact 34fe8b3d property order', async () => {
  const directory = qualifyLinuxRuntime(join(root, 'cpu-byte-pin')).runtimeDirectory, custody = new LinuxCustody(directory);
  const generation = { endpoint: '/tmp/cp121-cpu-byte-pin', supervisorGeneration: 1 };
  const owner = await custody.spawnSupervisor({ executablePath: process.execPath, arguments: ['--no-env-file',
    join(import.meta.dir, '../fixtures/embedding-broker/linux-native-role.ts'), 'launch-child', directory],
    workingDirectory: directory, environment: { ...process.env } as Record<string, string> }, generation, async (boundary, identity) => {
      if (boundary !== 'ownership_published') return;
      // Literal construction from adapter-linux.ts at 34fe8b3d; do not derive its
      // ordering from the record under test. A1's realmFields spread fails this.
      const expected = { ...custody.scope, ...generation, schema: 'sams.broker.linux-ownership/1', platform: 'linux',
        realmId: custody.realmId, supervisor: identity, worker: null, workerAttempt: null, socketIdentity: null,
        guardPolicy: 'linux-x64-process-closure-core1/1', phase: 'admitting' };
      expect(readPrivateLinuxRecord(join(directory, 'linux-ownership'), 4096)).toBe(JSON.stringify(expected));
    });
  const capture = LinuxProcessReference.capture(scope, owner.identity);
  try { if (capture.status === 'live') expect(await capture.reference.terminate()).not.toBeNull(); }
  finally { if (capture.status === 'live') capture.reference.close(); owner.dispose(); }
});
async function llamaWorker(directory: string) {
  const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
    join(import.meta.dir, '../../src/embedding/broker/worker-llama.ts'), '--profile', 'llamacpp-cuda/q8_0', '--models-root', '/absent-public-models'],
    { cwd: directory, env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }); children.add(c);
  const reader = c.stdout.getReader(), frames = new FrameReader('response'); let ack: LinuxGuardAck | null = null;
  while (!ack) { const part = await reader.read(); if (part.done) throw new Error(`missing_guard:${await new Response(c.stderr).text()}`);
    frames.push(part.value); const first = frames.drain()[0]; if (first) ack = JSON.parse(Buffer.from(first.jsonBytes).toString()); }
  return { c, ack, reader };
}
test('real Linux llama worker: no model permission before release; released without model files is an artifact refusal', async () => {
  const directory = ensurePrivateLinuxDirectory(join(root, 'worker-release'));
  const { c, ack, reader } = await llamaWorker(directory);
  expect(ack.guardPolicy).toBe('linux-x64-llama-worker/1'); await Bun.sleep(50); expect(c.exitCode).toBeNull();
  c.stdin.write(encodeRequestFrame(JSON.stringify({ schema: 'sams.broker.linux-worker-release/1', type: 'go',
    workerGeneration: 'e'.repeat(32), bootId: ack.bootId, pidNamespace: ack.pidNamespace,
    worker: { pid: ack.pid, startTicks: ack.startTicks }, supervisor: ack.parent }))); await c.stdin.flush();
  expect(await c.exited).not.toBe(0);
  const errors = await new Response(c.stderr).text();
  // Admitted since G1, so release reaches artifact verification. The unadmitted refusal is covered on an
  // unadmitted loader (composed actor 'unadmitted', a2 actor wire_admission).
  expect(errors).toContain('llama_failure=model_setup_refused cause=artifact');
  expect(errors).not.toContain('llama_failure=gpu_incident'); await reader.cancel();
});
test('unreadable post-death /2 record returns unverified and retains the generation fence', async () => {
  const directory = qualifyLinuxRuntime(join(root, 'unreadable-death')).runtimeDirectory, custody = new LinuxCustody(directory, 'llama');
  const worker = await llamaWorker(ensurePrivateLinuxDirectory(join(root, 'death-worker')));
  writePrivateLinuxRecord(join(directory, 'linux-ownership'), { ...scope, schema: LINUX_LLAMA_OWNERSHIP_SCHEMA,
    platform: 'linux', realmId: custody.realmId, supervisor: readLinuxIdentity(process.pid, scope), supervisorGeneration: 1,
    endpoint: '/tmp/cp121-death', worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: 'linux-x64-llama-worker/1',
    phase: 'admitting', server: null }, 4096);
  custody.beginWorkerAttempt(worker.c.pid, 'f'.repeat(32));
  const admitted = custody.admitWorker(worker.c.pid, 'f'.repeat(32), worker.ack); expect(admitted).not.toBeNull();
  if (!admitted) throw new Error('fixture_admission_failed');
  const original = custody.readOwnership.bind(custody);
  custody.readOwnership = () => ({ status: 'unusable' });
  try { expect(await admitted.terminate(2000)).toBe(false); }
  finally { custody.readOwnership = original; admitted.dispose(); await worker.c.exited; await worker.reader.cancel(); }
  let checkedCurrent = 0;
  expect(custody.admitServer(worker.c.pid, 'f'.repeat(32), {}, () => { checkedCurrent++; return true; })).toBeNull();
  expect(checkedCurrent).toBe(0); // fence rejects even before caller/current or ACK checks
});
withBundle('capability-bearing target is refused; ordinary executable is the confusable positive', async () => {
  const capTarget = join(dirname(rootOf(CPU_BUNDLE)), 'a2-fixtures', 'cap-true');
  const r = await start(); r.child.stdin.write(encodeLinuxServerCommit(r.release, encodeLinuxExecBlock(capTarget, [], {})));
  await r.child.stdin.end(); expect(await r.child.exited).toBe(83);
  const positive = await start(); positive.child.stdin.write(encodeLinuxServerCommit(positive.release, encodeLinuxExecBlock('/usr/bin/true', [], {})));
  await positive.child.stdin.end(); expect(await positive.child.exited).toBe(0);
});
withHost('compiled host Bun mode executes the actual shim; missing Bun mode cannot mint its script proof', async () => {
  const host = rootOf(COMPILED_HOST);
  const r = await start('normal', host!); r.child.stdin.write(encodeLinuxServerCommit(r.release, block()));
  await r.child.stdin.end(); expect(await r.child.exited).toBe(0); expect(await r.done).toContain('"pdeath": 9');
  // The ordinary Bun runtime still executes the script without this variable,
  // so proof refusal discriminates the launch contract rather than no execution.
  const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', parent, ensurePrivateLinuxDirectory(join(root, 'no-bun-mode'))],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BUN_BE_BUN: '' } }); children.add(c);
  expect(await c.exited).not.toBe(0);
  expect(await new Response(c.stderr).text()).toContain('executing Bun script proof unavailable');
});
withBundle('real copied CPU bundle with libgomp removed classifies runtime_library, not a GPU incident', async () => {
  const copy = join(root, 'missing-lib-bundle'); cpSync(rootOf(CPU_BUNDLE), copy, { recursive: true, dereference: true });
  const library = join(copy, 'libggml-base.so.0'), bytes = readFileSync(library);
  // This host also has system libgomp. Model a distro WITHOUT it in this COPY:
  // replace optional DT_RELACOUNT optimisation with DT_FLAGS_1 NODEFLIB. Keep
  // RUNPATH=$ORIGIN; the present-copy control must run before removing libgomp.
  const phoff = Number(bytes.readBigUInt64LE(32)), phsize = bytes.readUInt16LE(54), phnum = bytes.readUInt16LE(56);
  let changed = false;
  for (let i = 0; i < phnum; i++) { const ph = phoff + i * phsize; if (bytes.readUInt32LE(ph) !== 2) continue;
    const off = Number(bytes.readBigUInt64LE(ph + 8)), size = Number(bytes.readBigUInt64LE(ph + 32));
    for (let d = off; d < off + size; d += 16) if (bytes.readBigUInt64LE(d) === 0x6ffffff9n) {
      bytes.writeBigUInt64LE(0x6ffffffbn, d); bytes.writeBigUInt64LE(0x800n, d + 8); changed = true;
    }
  }
  expect(changed).toBe(true); writeFileSync(library, bytes);
  const run = async (suffix: string) => {
    const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
      join(import.meta.dir, '../fixtures/embedding-broker/cp121-native-parent.ts'), ensurePrivateLinuxDirectory(join(root, suffix)), 'library', copy],
      { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }); children.add(c);
    const out = new Response(c.stdout).text(), errors = new Response(c.stderr).text();
    expect(await c.exited, await errors).toBe(0); return JSON.parse((await out).trim());
  };
  expect(await run('lib-present')).toMatchObject({ kind: 'model_setup_refused', cause: 'device', calls: 0 });
  unlinkSync(join(copy, 'libgomp.so.1'));
  expect(await run('lib-absent')).toMatchObject({ kind: 'model_setup_refused', cause: 'runtime_library', calls: 0 });
}, 15000);
for (const mode of ['generation', 'metadata', 'eof']) withBundle(`actual shim source mutant is discriminated: ${mode}`, async () => {
  const r = await start(`shim-mutant-${mode}`);
  const release = mode === 'generation' ? { ...r.release, workerGeneration: 'b'.repeat(32) } : r.release;
  const cap = join(dirname(rootOf(CPU_BUNDLE)), 'a2-fixtures', 'cap-empty-true');
  const exec = mode === 'metadata' ? encodeLinuxExecBlock(cap, [], {}) : block();
  r.child.stdin.write(encodeLinuxServerCommit(release, exec)); await r.child.stdin.flush();
  if (mode === 'eof') { await Bun.sleep(200); const observed = r.getOutput();
    // Execute the production assertion against the mutant result: it MUST fail.
    expect(() => assert.equal(observed, '', 'no_exec_before_eof')).toThrow('no_exec_before_eof'); }
  await r.child.stdin.end(); const code = await r.child.exited;
  if (mode !== 'eof') expect(() => assert.equal(code, mode === 'generation' ? 82 : 83, `${mode}_must_refuse`)).toThrow(`${mode}_must_refuse`);
  expect(await new Response(r.child.stderr).text()).toContain(`cp121_mutant_installed=${mode}`);
  await r.done;
}, 15000);
test('actual worker relays server_guarded, drops stale server_go, then accepts only its current attempt', async () => {
  const directory = ensurePrivateLinuxDirectory(join(root, 'worker-relay'));
  const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
    join(import.meta.dir, '../fixtures/embedding-broker/cp121-relay-worker.ts'), '--profile', 'llamacpp-cuda/q8_0', '--models-root', '/absent-public-models'],
    { cwd: directory, env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }); children.add(c);
  const reader = c.stdout.getReader(), frames = new FrameReader('response'), pending: any[] = [];
  const next = async () => { while (!pending.length) { const part = await reader.read(); if (part.done) throw new Error(`relay_ended_${await c.exited}: ${await new Response(c.stderr).text()}`);
    frames.push(part.value); pending.push(...frames.drain().map(f => JSON.parse(Buffer.from(f.jsonBytes).toString()))); } return pending.shift(); };
  const ack = await next();
  c.stdin.write(encodeRequestFrame(JSON.stringify({ schema: 'sams.broker.linux-worker-release/1', type: 'go', workerGeneration: '9'.repeat(32),
    bootId: ack.bootId, pidNamespace: ack.pidNamespace, worker: { pid: ack.pid, startTicks: ack.startTicks }, supervisor: ack.parent })));
  await c.stdin.flush(); const frame = await next();
  expect(frame.type).toBe('server_guarded'); expect(frame.workerGeneration).toBe('9'.repeat(32));
  const go = { schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go', workerGeneration: frame.workerGeneration, bootId: frame.bootId,
    uid: frame.uid, pidNamespace: frame.pidNamespace, server: frame.server, worker: frame.worker };
  c.stdin.write(encodeRequestFrame(JSON.stringify({ ...go, workerGeneration: '8'.repeat(32) }))); await c.stdin.flush();
  const waiting = next(); let ready = false; void waiting.then(() => { ready = true; });
  await Bun.sleep(100); expect(ready).toBe(false);
  c.stdin.write(encodeRequestFrame(JSON.stringify(go))); await c.stdin.flush(); expect((await waiting).status).toBe('ready');
  await c.stdin.end(); expect(await c.exited, await new Response(c.stderr).text()).toBe(0); await reader.cancel();
});
