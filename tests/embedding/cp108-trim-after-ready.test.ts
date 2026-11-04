/** CP-stm-108 follow-up: Windows trims the llama-server's working set once, after READY. Fake Windows custody handles for
 * the host path (after cp122-ready.test.ts); the real kernel32 binding for the trim itself. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { BrokerWorkerHost, type SpawnedChild } from '../../src/embedding/broker/worker-host.js';
import { qualifyBrokerInterpreter } from '../../src/embedding/broker/launch.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { incumbentLlamaSelection } from '../../src/embedding/broker/llama-selection.js';
import { canonicalComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const stream = (text = '') => new ReadableStream<Uint8Array>({ start(c) { if (text) c.enqueue(Buffer.from(text)); c.close(); } });
class FakeChild implements SpawnedChild {
  readonly pid = 424243;
  readonly written: Uint8Array[] = [];
  private output!: ReadableStreamDefaultController<Uint8Array>;
  private finish!: (code: number) => void;
  readonly stdout = new ReadableStream<Uint8Array>({ start: c => { this.output = c; } });
  readonly stderr = stream();
  readonly exited = new Promise<number>(resolve => { this.finish = resolve; });
  exitCode: number | null = null;
  readonly stdin = { write: (bytes: Uint8Array) => { this.written.push(bytes); return bytes.length; }, flush: () => 0, end: () => this.kill() };
  emit(bytes: Uint8Array) { this.output.enqueue(bytes); }
  kill() { if (this.exitCode !== null) return; this.exitCode = 0; this.output.close(); this.finish(0); }
}
const identity = (processId: number) => ({ processId, createdAtMs: 1 });

async function readyWith(trim: () => Promise<{ trimmed: number; failed: number }>,
  options: { duplicateReady?: boolean; delayMs?: number; stopAfterReady?: boolean } = {}) {
  const root = createIsolatedTestDir('cp108-trim-'), entry = join(root, 'never-executed.ts'), run = join(root, 'run');
  mkdirSync(run); writeFileSync(entry, '// fake spawn handle only\n');
  const proof = await qualifyBrokerInterpreter({ buildIdentity: 'cp108-fake-trim', spawn: request => ({
    stdout: stream(JSON.stringify({ schema: 'sams.broker.interpreter/1', challenge: request.commandLine.at(-1),
      bun: Bun.version, platform: process.platform, arch: process.arch, mode: 'bun-script', conditions: ['browser'] })),
    stderr: stream(), exited: Promise.resolve(0), kill() { throw new Error('no real interpreter process exists'); },
  }) });
  if (!proof.ok) throw new Error(`fake interpreter proof: ${proof.detail.cause}`);
  const child = new FakeChild(), events: string[] = [], order: string[] = [];
  let calls = 0;
  const custody: any = {
    platform: 'win32',
    readProcessIdentity: async (pid: number) => ({ ok: true, value: identity(pid) }),
    adoptWorkerGeneration: async ({ processId }: { processId: number }) => ({ ok: true, value: {
      worker: identity(processId), ownership: { killOnOwnerRelease: 'verified' },
      terminate: async () => { child.kill(); return { ok: true, value: { death: 'verified', elapsedMs: 0 } }; }, dispose: async () => {},
      trimServerWorkingSets: () => { calls++; order.push('trim'); return trim(); },
    } }),
    containsProcess: async (_tree: unknown, proc: { processId: number }) => ({ ok: true, value: proc.processId !== 424242 }),
  };
  const selection = incumbentLlamaSelection();
  const host = new BrokerWorkerHost({ workerEntry: entry, workingDirectory: run, cacheRoot: root,
    interpreterProof: proof.proof, executionProvider: 'llamacpp-cuda', llamaSelection: selection,
    readyDeadlineMs: 1000, nestingFailureKillGraceMs: 10, serverTrimDelayMs: options.delayMs ?? 0 }, {
    custody, outerTree: null, supervisorIdentity: identity(424242) as any, nowMs: Date.now,
    diagnostic: event => { events.push(event); order.push(event); }, spawn: () => child,
  });
  try {
    const started = host.ensureStarted(); started.catch(() => {});
    for (let i = 0; !child.written.length && i < 100; i++) await Bun.sleep(2);
    expect(calls).toBe(0); // nothing before READY
    const profile = buildLlamaComparedCore(1, process.platform, selection);
    const ready = () => child.emit(encodeResponseFrame(JSON.stringify({ status: 'ready', executionProfile: profile,
      canonicalProfile: canonicalComparedCore(profile as any),
      runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: 8 } })));
    ready(); await started;
    if (options.duplicateReady) ready();
    if (options.stopAfterReady) await host.stop();
    for (let i = 0; i < 50; i++) await Bun.sleep(2);
    return { calls, events, order, ready: host.executionProfile() !== null };
  } finally { child.kill(); await host.stop(); }
}

test.skipIf(process.platform !== 'win32')('Windows: the server working set is trimmed exactly once, after READY', async () => {
  const r = await readyWith(async () => ({ trimmed: 1, failed: 0 }));
  expect(r.calls).toBe(1); expect(r.ready).toBe(true);
  expect(r.order.indexOf('trim')).toBeGreaterThan(r.order.indexOf('worker_ready'));
  expect(r.events).not.toContain('worker_trim_failed');
});

test.skipIf(process.platform !== 'win32')('Windows: a failed or rejected trim is logged and harmless; the worker keeps serving', async () => {
  for (const trim of [async () => ({ trimmed: 0, failed: 1 }), async (): Promise<never> => { throw new Error('ffi'); }]) {
    const r = await readyWith(trim);
    expect(r.calls).toBe(1); expect(r.ready).toBe(true); expect(r.events).toContain('worker_trim_failed');
  }
});

test.skipIf(process.platform !== 'win32')('Windows: one trim per generation, even if READY repeats; none if the worker stops before the delay ends', async () => {
  expect((await readyWith(async () => ({ trimmed: 1, failed: 0 }), { duplicateReady: true })).calls).toBe(1);
  const stopped = await readyWith(async () => ({ trimmed: 1, failed: 0 }), { delayMs: 50, stopAfterReady: true });
  expect(stopped.calls).toBe(0);
  // Control: the same delay without a stop trims once.
  expect((await readyWith(async () => ({ trimmed: 1, failed: 0 }), { delayMs: 50 })).calls).toBe(1);
});

test('Linux never trims: the call is gated by platform, and the Linux custody has no trim', () => {
  const host = readFileSync(join(import.meta.dir, '../../src/embedding/broker/worker-host.ts'), 'utf8');
  const gate = host.slice(host.indexOf('private scheduleServerTrim('), host.indexOf('this.trimScheduled.add(generation)'));
  expect(gate).toContain("if (this.deps.custody.platform === 'linux' || !('trimServerWorkingSets' in custody)");
  expect(host.match(/scheduleServerTrim\(/g)?.length).toBe(2); // the definition and the one READY call
  const linux = readFileSync(join(import.meta.dir, '../../src/embedding/broker/adapter-linux.ts'), 'utf8');
  expect(linux).not.toContain('trimServerWorkingSets');
});

test.skipIf(process.platform !== 'win32')('the kernel32 trim binding: an owned live process trims; a gone pid refuses', async () => {
  const { emptyProcessWorkingSet } = await import('../../src/embedding/broker/ffi-win32.js');
  const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], { stdout: 'ignore', stderr: 'ignore' });
  try {
    await Bun.sleep(200);
    expect(emptyProcessWorkingSet(child.pid)).toEqual({ ok: true, error: 0 });
  } finally { child.kill(); await child.exited; }
  const gone = emptyProcessWorkingSet(child.pid);
  expect(gone.ok).toBe(false); expect(gone.error).not.toBe(0);
});

test.skipIf(process.platform !== 'win32')('the kernel32 trim binding with a job: a process outside the job is not trimmed; inside it is', async () => {
  const w32 = await import('../../src/embedding/broker/ffi-win32.js');
  const job = w32.createUnnamedJob(); expect(job.handle).not.toBe(w32.NULL_HANDLE);
  const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], { stdout: 'ignore', stderr: 'ignore' });
  try {
    await Bun.sleep(200);
    expect(w32.emptyProcessWorkingSet(child.pid, job.handle).ok).toBe(false); // the reused-pid case: not this job's process
    const h = w32.openProcessForJobAssignment(child.pid); expect(h.handle).not.toBe(w32.NULL_HANDLE);
    expect(w32.assignProcessToJob(job.handle, h.handle).ok).toBe(true); w32.closeHandle(h.handle);
    expect(w32.emptyProcessWorkingSet(child.pid, job.handle)).toEqual({ ok: true, error: 0 });
  } finally { child.kill(); await child.exited; w32.closeHandle(job.handle); }
});
