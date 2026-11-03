import { afterAll, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeLinuxExecBlock, encodeLinuxServerCommit, LINUX_COMMIT_CAP, LINUX_SERVER_RELEASE_SCHEMA,
  type LinuxGuardAck, type LinuxServerRelease } from '../../src/embedding/broker/linux-bootstrap.js';
import { ensurePrivateLinuxDirectory, LinuxProcessReference, readLinuxScope } from '../../src/embedding/broker/linux-ownership.js';

const root = mkdtempSync(join(tmpdir(), 'cp121-shim-'));
writeFileSync(join(root, 'OWNER.txt'), 'CP121 A model-free generated shim tests; retained by run121 owner\n');
const children = new Set<ReturnType<typeof Bun.spawn>>();
const parent = join(import.meta.dir, '../fixtures/embedding-broker/cp121-shim-parent.ts');
const target = join(import.meta.dir, '../fixtures/embedding-broker/cp121-exec-target.py');
const scope = readLinuxScope();
afterAll(async () => { for (const c of children) { if (c.exitCode === null) c.kill('SIGKILL'); await c.exited; } });
async function start(mode = 'normal') {
  const directory = ensurePrivateLinuxDirectory(join(root, `run-${children.size}`));
  const child = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', parent, directory, mode],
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
for (const mode of ['one-piece', 'bytewise', 'truncated', 'trailing', 'oversized', 'malformed', 'wrong-parent-ticks', 'copied-packet']) {
  test(`finite commit grammar / exact identity: ${mode}`, async () => {
    const r = await start(); let release = r.release;
    if (mode === 'wrong-parent-ticks') release = { ...release, worker: { ...release.worker, startTicks: (BigInt(release.worker.startTicks) + 1n).toString() } };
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
  const copied = join(root, 'setid-true'); copyFileSync('/usr/bin/true', copied); chmodSync(copied, 0o4755);
  const r = await start(); r.child.stdin.write(encodeLinuxServerCommit(r.release, encodeLinuxExecBlock(copied, [], {}))); await r.child.stdin.end();
  expect(await r.child.exited).toBe(83); expect(await r.done).toBe('');
});
test('real b11811 CPU-only executable runs through the stacked shim (no CUDA backend supplied)', async () => {
  const bundle = process.env.SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE;
  expect(bundle).toBeDefined();
  const r = await start(); r.child.stdin.write(encodeLinuxServerCommit(r.release,
    encodeLinuxExecBlock(join(bundle!, 'llama-server'), ['--list-devices'], { HOME: root, XDG_CONFIG_HOME: root, LLAMA_API_KEY: 'fixture' })));
  await r.child.stdin.end(); expect(await r.child.exited, await new Response(r.child.stderr).text()).toBe(0);
  expect(await r.done).not.toContain('CUDA0');
}, 10000);
