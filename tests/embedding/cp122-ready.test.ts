/** T6 Windows route: actual worker-host launch and READY, fake Windows custody handles only.
 * Linux guarded/shim launch is exercised by the CP121 composed tests, not this Windows custody fixture. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { BrokerWorkerHost, type SpawnedChild } from '../../src/embedding/broker/worker-host.js';
import { qualifyBrokerInterpreter } from '../../src/embedding/broker/launch.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { incumbentLlamaSelection } from '../../src/embedding/broker/llama-selection.js';
import { canonicalComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { parseLlamaWorkerArguments } from '../../src/embedding/broker/worker-llama.js';
import { QWEN3_4B_GGUF } from '../../src/core/model-artifacts.js';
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
async function readyCase(which: 'same' | 'manifest' | 'backend' | 'provider', provider: 'llamacpp-cuda' | 'llamacpp-vulkan') {
  const root = createIsolatedTestDir('cp122-ready-'), entry = join(root, 'never-executed.ts'), run = join(root, 'run');
  mkdirSync(run); writeFileSync(entry, '// fake spawn handle only\n');
  // Qualifier exercises its real parser against an in-memory identity response, not a Bun child.
  const proof = await qualifyBrokerInterpreter({ buildIdentity: 'cp122-fake-ready', spawn: request => ({
    stdout: stream(JSON.stringify({ schema: 'sams.broker.interpreter/1', challenge: request.commandLine.at(-1),
      bun: Bun.version, platform: process.platform, arch: process.arch, mode: 'bun-script', conditions: ['browser'] })),
    stderr: stream(), exited: Promise.resolve(0), kill() { throw new Error('no real interpreter process exists'); },
  }) });
  if (!proof.ok) throw new Error(`fake interpreter proof: ${proof.detail.cause}`);
  const child = new FakeChild(), commandLines: string[][] = [], events: string[] = [];
  const selection = { ...incumbentLlamaSelection(QWEN3_4B_GGUF.sha256), provider, deviceIndex: provider === 'llamacpp-vulkan' ? 3 : 0, deviceName: 'Public fixture GPU' };
  const custody: any = {
    platform: 'win32',
    readProcessIdentity: async (pid: number) => ({ ok: true, value: identity(pid) }),
    adoptWorkerGeneration: async ({ processId }: { processId: number }) => ({ ok: true, value: {
      worker: identity(processId), ownership: { killOnOwnerRelease: 'verified' },
      terminate: async () => { child.kill(); return { ok: true, value: { death: 'verified', elapsedMs: 0 } }; }, dispose: async () => {},
    } }),
    containsProcess: async (_tree: unknown, proc: { processId: number }) => ({ ok: true, value: proc.processId !== 424242 }),
  };
  const host = new BrokerWorkerHost({ workerEntry: entry, workingDirectory: run, cacheRoot: root,
    interpreterProof: proof.proof, executionProvider: provider, llamaSelection: selection, gpuTimingRoot: root,
    readyDeadlineMs: 1000, nestingFailureKillGraceMs: 10 }, {
    custody, outerTree: null, supervisorIdentity: identity(424242) as any, nowMs: Date.now,
    diagnostic: event => events.push(event), spawn: params => { commandLines.push([...params.commandLine]); return child; },
  });
  try {
    const started = host.ensureStarted(); started.catch(() => {});
    for (let i = 0; !child.written.length && i < 100; i++) await Bun.sleep(2);
    expect(child.written.length).toBeGreaterThan(0); expect(commandLines.length).toBe(1);
    const flags = commandLines[0]!.slice(commandLines[0]!.indexOf('--profile'));
    expect(parseLlamaWorkerArguments(flags)?.llamaSelection).toEqual(selection);
    expect(parseLlamaWorkerArguments(flags)?.gpuTimingRoot).toBe(root);
    const correct = buildLlamaComparedCore(1, process.platform, selection);
    const reported = which === 'manifest' ? buildLlamaComparedCore(1, process.platform, { ...selection, modelManifest: incumbentLlamaSelection().modelManifest })
      : which === 'provider' ? buildLlamaComparedCore(1, process.platform, { ...selection, provider: provider === 'llamacpp-cuda' ? 'llamacpp-vulkan' : 'llamacpp-cuda' })
        : which === 'backend' ? { ...correct, backend: correct.backend === 'cuda' ? 'vulkan' : 'cuda' } : correct;
    child.emit(encodeResponseFrame(JSON.stringify({ status: 'ready', executionProfile: reported,
      canonicalProfile: canonicalComparedCore(reported as any),
      runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' }, hostLogicalProcessors: 8 } })));
    if (which === 'same') { await started; expect(host.executionProfile()).toEqual(correct); expect(events).toContain('worker_ready'); }
    else { await expect(started).rejects.toThrow(); expect(host.executionProfile()).toBeNull(); expect(events).not.toContain('worker_ready'); }
    if (which === 'manifest') expect(events).toContain('worker_binding_mismatch');
  } finally { child.kill(); await host.stop(); }
}
for (const provider of ['llamacpp-cuda', 'llamacpp-vulkan'] as const) for (const which of ['same', 'manifest', 'backend', 'provider'] as const)
  test.skipIf(process.platform !== 'win32')(`T6 actual Windows fake-host READY: ${provider} ${which}`, () => readyCase(which, provider));
