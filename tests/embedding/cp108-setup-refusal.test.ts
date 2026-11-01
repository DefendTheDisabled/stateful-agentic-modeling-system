/** CP-stm-108 2.2.5 / C19: setup and capacity refusals are not GPU incidents; engine incidents are.
 * Model-free. Each arm carries its confusable control through the same path with the opposite result.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GpuStderrClassifier, appendGpuIncident, makeGpuIncident, parseGpuIncident, parseLlamaFailureLine, readGpuIncidents }
  from '../../src/embedding/broker/gpu-incidents.js';
import { LlamaFailure } from '../../src/embedding/broker/llama-native.js';
import { Supervisor, type WorkerHost, type SupervisorDiagnostic } from '../../src/embedding/broker/supervisor.js';
import { SPACE_REFUSAL_FILE, readSpaceRefusal, refusalBinds, writeSpaceRefusal, type SpaceRefusal }
  from '../../src/embedding/broker/space-refusal.js';
import { spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { resetSpaceHealthForTests, spaceAvailabilityHooks, spaceHealth } from '../../src/embedding/space-health.js';
import { providerForSpace, registerSpaceContext } from '../../src/embedding/space-query.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const root = createIsolatedTestDir('cp108-setup-refusal');
let ordinal = 0;
const directory = (name: string) => { const d = join(root, `${++ordinal}-${name}`); mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));
afterEach(() => { resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

describe('CP108 C19: the engine worker\'s closed failure line', () => {
  test('each kind classifies, split across feeds; the server cause reaches the incident cause', () => {
    for (const failure of [new LlamaFailure('model_setup_refused', 'sentinel'), new LlamaFailure('insufficient_gpu_memory', 'none', { totalMiB: 12282, needMiB: 10456 }),
      new LlamaFailure('gpu_incident', 'gpu_out_of_memory'), new LlamaFailure('port_unavailable')]) {
      const line = failure.stderrLine(), c = new GpuStderrClassifier(), split = Math.floor(line.length / 2);
      c.feed(Buffer.from('llama worker noise\n' + line.slice(0, split))); c.feed(Buffer.from(line.slice(split)));
      expect(c.llamaFailure()?.kind).toBe(failure.kind); expect(c.llamaFailure()?.cause).toBe(failure.cause);
      expect(c.snapshot().cause).toBe(failure.kind === 'gpu_incident' ? 'gpu_out_of_memory' : 'none');
      expect(c.retainedBytes).toBeLessThanOrEqual(256);
    }
    expect(parseLlamaFailureLine(new LlamaFailure('insufficient_gpu_memory', 'none', { totalMiB: 12282, needMiB: 10456 }).stderrLine()))
      .toEqual({ kind: 'insufficient_gpu_memory', cause: 'none', totalMiB: 12282, needMiB: 10456 });
  });
  test('confusables do not classify: unknown kind or cause, an unterminated line, the ONNX fatal line', () => {
    for (const text of ['worker: llama_failure=model_setup_refusedx cause=sentinel\n', 'worker: llama_failure=model_setup_refused cause=secret_path\n',
      'worker: llama_failure=model_setup_refused cause=sentinel', 'worker: fatal: device_mismatch\n']) {
      const c = new GpuStderrClassifier(); c.feed(Buffer.from(text));
      expect(c.llamaFailure()).toBeNull();
    }
  });
  test('incidents are binding-typed: the engine binding is recorded; an unknown binding is still refused', () => {
    const dir = directory('incidents'), at = Date.now();
    const facts = { workerGeneration: 'b'.repeat(32), binding: 'llamacpp-cuda/q8_0' as const, phase: 'loading' as const, readyAtMs: null,
      requestsServed: 0, inFlight: null, exitCode: 73, fatalClass: 'unknown' as const, cause: 'gpu_out_of_memory' as const };
    const line = makeGpuIncident(facts, { at, bootEpochMs: at - 1_000, generationsOpened: 1, exitClass: 'start_failed', step: 'service_failed' });
    expect(appendGpuIncident(dir, line)).toBe(true);
    expect(readGpuIncidents(dir).incidents.map(i => i.binding)).toEqual(['llamacpp-cuda/q8_0']);
    expect(parseGpuIncident({ ...line, binding: 'llamacpp-cuda/q5_k_m' })).toBeNull();
  });
});

const REFUSAL: SpaceRefusal = { kind: 'insufficient_gpu_memory', cause: 'none', totalMiB: 12282, needMiB: 10456 };
function rig(refusal: SpaceRefusal | null) {
  let fire = () => {}, failNext = true;
  const order: string[] = [], starts: string[] = [], incidents: string[] = [], recorded: SpaceRefusal[] = [];
  let blocked = false;
  const host: WorkerHost = { state: () => 'ready', generation: () => 'a'.repeat(32), executionProfile: () => null, runtimeFacts: () => null,
    executionProvider: () => 'llamacpp-cuda', blockGpuProfile: () => { blocked = true; },
    ensureStarted: async () => { if (blocked) throw new Error('blocked'); starts.push('8b'); if (failNext) throw new Error('worker exited before READY'); },
    setupRefusal: () => refusal,
    onUnexpectedDeath: handler => { fire = handler; },
    dispatch: () => new Promise(() => {}), terminate: async () => ({ terminated: true, deathVerified: true }) };
  const supervisor = new Supervisor({ runtimeDirectory: root, endpoint: 'unused', buildIdentity: 'cp108', singletonScope: null, custodyDeadlineMs: 5 },
    { worker: host, nowMs: () => Date.now(), channel: {} as never,
      diagnostic: (event: SupervisorDiagnostic) => { if (event === 'worker_unavailable') order.push('unavailable'); },
      gpuIncident: (exit, step) => { incidents.push(`${exit}/${step}`); },
      setupRefused: r => { order.push('recorded'); recorded.push(r); } });
  let terminal = false; void supervisor.whenTerminal().then(() => { terminal = true; });
  return { supervisor, host, order, starts, incidents, recorded, fire: () => fire(), succeed: () => { failNext = false; }, fail: () => { failNext = true; }, terminal: () => terminal };
}

describe('CP108 2.2.5: the supervisor keeps refusals off CP-106\'s incident path', () => {
  test('initial refusal: recorded before unavailable, no incident, clean marker, terminal, no further start', async () => {
    const r = rig(REFUSAL);
    await expect(r.supervisor.startInitialWorker()).rejects.toThrow();
    await sleep();
    expect(r.recorded).toEqual([REFUSAL]); expect(r.order).toEqual(['recorded', 'unavailable']);
    expect(r.incidents).toEqual([]); expect(r.supervisor.durableExitClass()).toBeNull(); expect(r.terminal()).toBe(true);
    await expect(r.supervisor.startInitialWorker()).rejects.toThrow(); expect(r.starts).toEqual(['8b']);
  });
  test('control: the same start failure WITHOUT a refusal is CP-106\'s incident (gpu_context_lost, counted)', async () => {
    const r = rig(null);
    await expect(r.supervisor.startInitialWorker()).rejects.toThrow();
    expect(r.recorded).toEqual([]); expect(r.incidents).toEqual(['start_failed/service_failed']);
    expect(r.supervisor.durableExitClass()).toBe('gpu_context_lost');
  });
  test('replacement refusal after a served generation ends the bounded loop without an incident start line', async () => {
    const r = rig(REFUSAL); r.succeed();
    await r.supervisor.startInitialWorker(); r.fail();
    r.fire(); await sleep(20);
    expect(r.starts).toEqual(['8b', '8b']); expect(r.recorded).toEqual([REFUSAL]);
    expect(r.incidents.filter(i => i.startsWith('start_failed/'))).toEqual([]);
    expect(r.supervisor.durableExitClass()).toBeNull(); expect(r.terminal()).toBe(true);
  });
});

describe('CP108 2.2.5: the refusal record and its retry rule', () => {
  test('round trip; malformed or foreign records read as no refusal', () => {
    const dir = directory('record'), at = Date.now();
    writeSpaceRefusal(dir, REFUSAL, at);
    expect(readSpaceRefusal(dir)).toEqual({ schema: 'sams.broker.space-refusal/1', ...REFUSAL, atMs: at });
    writeFileSync(join(dir, SPACE_REFUSAL_FILE), JSON.stringify({ schema: 'sams.broker.space-refusal/1', ...REFUSAL, cause: 'C:\\path', atMs: at }));
    expect(readSpaceRefusal(dir)).toBeNull();
    expect(readSpaceRefusal(directory('absent'))).toBeNull();
  });
  test('binds only within this process\'s life and while no model file changed after it', () => {
    const dir = directory('binds'), model = join(dir, 'model.gguf'); writeFileSync(model, 'x');
    const at = Date.now(); utimesSync(model, new Date(at - 60_000), new Date(at - 60_000));
    writeSpaceRefusal(dir, REFUSAL, at);
    const record = readSpaceRefusal(dir);
    expect(refusalBinds(record, [model], at - 1)?.kind).toBe('insufficient_gpu_memory');
    // A plugin restart after the refusal retries once.
    expect(refusalBinds(record, [model], at + 1)).toBeNull();
    // A replaced model file retries.
    utimesSync(model, new Date(at + 5_000), new Date(at + 5_000));
    expect(refusalBinds(record, [model], at - 1)).toBeNull();
  });
  test.skipIf(process.platform !== 'win32')('a declared 8B outage that was a refusal reports the refusal and stops attempts; control without a record admits the due attempt', () => {
    const tool = () => ({ embeddingMode: 'gpu', modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);
    const r = join(directory('realm'), 'R'), t = tool();
    registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: true });
    const dir = spaceRuntimeDirectory(r, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true });
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
    // Control first: no record, no CP-106 schedule -> due -> the call is admitted as the attempt.
    const due = providerForSpace(t, QWEN3_8B_SPACE.spaceId);
    expect(due.provider).not.toBeNull(); expect('attempt' in due && due.attempt).toBe('recovery');
    writeSpaceRefusal(dir, REFUSAL, Date.now());
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
    expect(spaceHealth(QWEN3_8B_SPACE.spaceId)).toEqual({ state: 'unservable', reason: 'insufficient_gpu_memory',
      refusal: { cause: 'none', totalMiB: 12282, needMiB: 10456 } });
  });
});
