/** Model-free host contract. Real host/framing, controlled custody/pipe outcomes. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerWorkerHost } from '../../src/embedding/broker/worker-host.js';
import { testInterpreterProof } from './broker-interpreter-fixture.js';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { LINUX_SERVER_GUARDED_SCHEMA, LINUX_SERVER_RELEASE_SCHEMA } from '../../src/embedding/broker/protocol.js';

export async function hostCheck(which: string): Promise<void> {
  const id = 'a'.repeat(32), scope = { bootId: '12345678-1234-1234-1234-123456789abc', uid: 1000,
    pidNamespace: { device: '4', inode: '42' } };
  const worker = { pid: 100, startTicks: '1000' }, server = { pid: 200, startTicks: '1001' };
  let admit = 0, writes: any[] = [], sendAttempts = 0, kills = 0, disposed = 0, published = false;
  let endDeath!: (v: any) => void, exited!: (v: number) => void;
  const death = new Promise<any>(resolve => { endDeath = resolve; });
  const exit = new Promise<number>(resolve => { exited = resolve; });
  const guarded = { ...scope, schema: LINUX_SERVER_GUARDED_SCHEMA, type: 'server_guarded', workerGeneration: id,
    worker, server, guardPolicy: 'linux-x64-llama-server/1',
    guards: { parentDeathSignal: 9, noNewPrivileges: true, coreLimit: 1, seccompFilters: 2 } };
  const go = { ...scope, schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go', workerGeneration: id, worker, server };
  let host: any;
  const custody: any = { platform: 'linux', kind: 'llama',
    readProcessIdentity: async () => ({ ok: true, value: { processId: worker.pid, startToken: 'fixture' } }),
    isProcessAlive: async () => ({ ok: true, value: 'dead' }), beginWorkerAttempt() {}, recordWorkerRefusal() {},
    markWorkerServing: () => true,
    admitServer(_pid: number, generation: string, ack: any, current: () => boolean) {
      admit++; assert.equal(generation, id); assert.equal(current(), true);
      assert.deepEqual(ack.parent, worker); assert.equal(ack.schema, 'sams.broker.linux-guard/1');
      assert.equal(ack.pid, server.pid); assert.equal(ack.guards.seccompFilters, 2);
      if (which === 'null') return null;
      published = true;
      if (which === 'publication-race') host.generationState.reaped = true;
      if (which === 'stop-race') host.stopped = true;
      return which === 'wrong-go' ? { ...go, server: { ...server, startTicks: '9999' } } : go;
    },
  };
  const generationCustody: any = { platform: 'linux', worker: { processId: worker.pid },
    release: { ...scope, schema: 'sams.broker.linux-worker-release/1', type: 'go', workerGeneration: id, worker,
      supervisor: { pid: 99, startTicks: '900' } },
    terminate: async () => { kills++; exited(0); return death; }, dispose: async () => { disposed++; } };
  custody.admitWorkerGeneration = (_pid: number, generation: string) => {
    generationCustody.release.workerGeneration = generation; return generationCustody;
  };
  host = new BrokerWorkerHost({ workerEntry: fileURLToPath(new URL('../../src/embedding/broker/worker-llama.ts', import.meta.url)),
    workingDirectory: mkdtempSync(join(tmpdir(), 'cp121-host-run-')), cacheRoot: process.cwd(),
    executionProvider: 'llamacpp-cuda', interpreterProof: await testInterpreterProof('cp121-host'),
    readyDeadlineMs: which.endsWith('-start') ? 10000 : 30, nestingFailureKillGraceMs: 1, livenessVerificationMs: 1 },
    { custody, outerTree: null, supervisorIdentity: {} as never, nowMs: Date.now });
  const incident = { workerGeneration: id, readyAtMs: null, requestsServed: 0, inFlight: null, exitCode: null, retiring: false, stderr: null };
  const child: any = { pid: worker.pid, stdin: { end: () => { exited(0); } }, exited: exit, kill: () => { exited(0); } };
  const g: any = { id, incident, child, custody: generationCustody, requestedBinding: { executionProvider: 'llamacpp-cuda', dtype: 'q8_0' },
    channel: { send: async (bytes: Uint8Array) => { sendAttempts++; assert.equal(published, true, 'record_before_go');
      const r = new FrameReader('request'); r.push(bytes); writes.push(JSON.parse(r.drain()[0]!.json)); } },
    profile: null, canonicalProfile: null, state: 'starting', dead: false, reaped: false,
    stderr: { settled: async () => ({ bytes: 0, overflow: false }) } };
  host.generationState = g; host.lastIncident = incident;
  const r = new FrameReader('response'); r.push(encodeResponseFrame(JSON.stringify(guarded))); let frame = r.drain()[0]!;
  if (which === 'unwind' || which.endsWith('-start')) {
    host.generationState = null;
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { output = c; } });
    const stdinReader = new FrameReader('request');
    const fake: any = { pid: worker.pid, stdout, stderr: new ReadableStream({ start(c) { c.close(); } }), exited: exit,
      kill: () => { exited(0); }, stdin: { write(bytes: Uint8Array) {
        stdinReader.push(bytes);
        for (const f of stdinReader.drain()) {
          const v = JSON.parse(f.json);
          if (v.type === 'go') {
            guarded.workerGeneration = v.workerGeneration; go.workerGeneration = v.workerGeneration;
            output.enqueue(encodeResponseFrame(JSON.stringify(guarded)));
          }
        }
        return bytes.length;
      }, flush: () => 0, end: () => { exited(0); } } };
    host.deps.spawn = () => { queueMicrotask(() => output.enqueue(encodeResponseFrame(JSON.stringify({ type: 'guarded' })))); return fake; };
    // The source-generated generation is authoritative; the stub checks the
    // projected ACK, while the real adapter/kernel coverage is in custody.linux.
    custody.admitServer = (_pid: number, generation: string) => { admit++; published = true;
      if (which === 'refused-start') return null;
      if (which === 'wrong-go-start') return { ...go, workerGeneration: generation, server: { ...server, startTicks: '9999' } };
      return { ...go, workerGeneration: generation }; };
    endDeath({ ok: true, value: { death: 'verified', elapsedMs: 0 } });
    const failed = await Promise.race([host.ensureStarted().then(() => null, (error: Error) => error),
      Bun.sleep(which.endsWith('-start') ? 500 : 1000).then(() => assert.fail('refused_admission_prompt'))]);
    assert(failed, 'fixture start must fail before READY');
    assert.equal(admit, 1, `unwind reached server admission: ${failed.message}`);
    assert.equal(kills, 1, 'unwind_server_custody'); assert.equal(disposed, 1);
    assert.equal(host.setupRefusal(), null, 'admission_failure_not_sticky');
    return;
  }
  if (['dead', 'reaped', 'ready', 'stopped', 'superseded', 'late'].includes(which)) {
    if (which === 'stopped') host.stopped = true;
    else if (which === 'ready') { g.state = 'ready'; g.incident.readyAtMs = Date.now(); }
    else if (which === 'superseded') host.generationState = { ...g, id: 'b'.repeat(32) };
    else if (which === 'late') {
      r.push(encodeResponseFrame(JSON.stringify({ ...guarded, workerGeneration: 'b'.repeat(32) }))); frame = r.drain()[0]!;
    }
    else g[which] = true;
  }
  if (which === 'terminate' || which === 'unknown' || which === 'clean-stop') {
    let settled = false;
    const pending = which === 'clean-stop' ? host.stop() : host.terminate();
    pending.then(() => { settled = true; });
    await Bun.sleep(2);
    assert.equal(kills, 1, 'server_covering_terminate'); assert.equal(g.reaped, true, 'fence_before_wait');
    host.onWorkerFrame(frame, g); assert.equal(admit, 0, 'ack_during_termination');
    assert.equal(settled, false, 'wait_for_server'); assert.equal(disposed, 0);
    endDeath(which === 'unknown' ? { ok: false, failure: { reason: 'termination_unverified' } }
      : { ok: true, value: { death: 'verified', elapsedMs: 2 } });
    const result = await pending;
    if (which === 'unknown') {
      assert.equal(result.deathVerified, false); await assert.rejects(host.ensureStarted(), /server death unverified/, 'unknown_blocks_replacement');
    } else if (which !== 'clean-stop') assert.equal(result.deathVerified, true);
    assert.equal(disposed, 1); return;
  }
  host.onWorkerFrame(frame, g); await Bun.sleep(1);
  const shouldAdmit = ['control', 'null', 'wrong-go', 'publication-race', 'stop-race'].includes(which);
  assert.equal(admit, shouldAdmit ? 1 : 0, `current_generation_${which}`);
  assert.equal(sendAttempts, which === 'control' ? 1 : 0, `verified_go_attempt_${which}`);
  assert.equal(writes.length, which === 'control' ? 1 : 0, `verified_go_${which}`);
  if (which === 'control') assert.deepEqual(writes[0], go);
}
