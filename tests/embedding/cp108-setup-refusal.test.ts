/** CP-stm-108 2.2.5 / C19: setup and capacity refusals are not GPU incidents; engine incidents are.
 * Model-free. Each arm carries its confusable control through the same path with the opposite result.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GpuStderrClassifier, appendGpuIncident, makeGpuIncident, parseGpuIncident, parseLlamaFailureLine, readGpuIncidents, summarizeGpuIncidents }
  from '../../src/embedding/broker/gpu-incidents.js';
import { LlamaFailure } from '../../src/embedding/broker/llama-native.js';
import { Supervisor, type WorkerHost, type SupervisorDiagnostic } from '../../src/embedding/broker/supervisor.js';
import { SPACE_REFUSAL_FILE, readSpaceRefusal, refusalBinds, watchedFilesFingerprint, writeSpaceRefusal, type SpaceRefusal }
  from '../../src/embedding/broker/space-refusal.js';
import { bindingSpaceRefusal, spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { BrokerWorkerHost } from '../../src/embedding/broker/worker-host.js';
import { QWEN3_8B_ARTIFACTS, modelArtifactReceiptPath } from '../../src/core/model-artifacts.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceAvailabilityHooks, spaceHealth } from '../../src/embedding/space-health.js';
import { providerForSpace, registerSpaceContext, spaceServableHere } from '../../src/embedding/space-query.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const root = createIsolatedTestDir('cp108-setup-refusal');
let ordinal = 0;
const directory = (name: string) => { const d = join(root, `${++ordinal}-${name}`); mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };
const sleep = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));
afterEach(() => { resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

describe('CP108 C19: the engine worker\'s closed failure line', () => {
  test('each kind classifies, split across feeds; the server cause reaches the incident cause', () => {
    for (const failure of [new LlamaFailure('model_setup_refused', 'sentinel'), new LlamaFailure('insufficient_gpu_memory', 'none', { totalMiB: 11264, needMiB: 11676 }),
      new LlamaFailure('gpu_incident', 'gpu_out_of_memory'), new LlamaFailure('port_unavailable')]) {
      const line = failure.stderrLine(), c = new GpuStderrClassifier(), split = Math.floor(line.length / 2);
      c.feed(Buffer.from('llama worker noise\n' + line.slice(0, split))); c.feed(Buffer.from(line.slice(split)));
      expect(c.llamaFailure()?.kind).toBe(failure.kind); expect(c.llamaFailure()?.cause).toBe(failure.cause);
      // S1-02: a port exhaustion keeps CP-106's counted path but names itself in the incident cause.
      expect(c.snapshot().cause).toBe(failure.kind === 'gpu_incident' ? 'gpu_out_of_memory' : failure.kind === 'port_unavailable' ? 'port_unavailable' : 'none');
      expect(c.retainedBytes).toBeLessThanOrEqual(256);
    }
    expect(parseLlamaFailureLine(new LlamaFailure('insufficient_gpu_memory', 'none', { totalMiB: 11264, needMiB: 11676 }).stderrLine()))
      .toEqual({ kind: 'insufficient_gpu_memory', cause: 'none', totalMiB: 11264, needMiB: 11676 });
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

const REFUSAL: SpaceRefusal = { kind: 'insufficient_gpu_memory', cause: 'none', totalMiB: 11264, needMiB: 11676 };
const SETUP: SpaceRefusal = { kind: 'model_setup_refused', cause: 'sentinel', totalMiB: null, needMiB: null };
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
    writeSpaceRefusal(dir, REFUSAL, at, []);
    expect(readSpaceRefusal(dir)).toEqual({ schema: 'sams.broker.space-refusal/2', ...REFUSAL, atMs: at, filesFingerprint: null });
    writeFileSync(join(dir, SPACE_REFUSAL_FILE), JSON.stringify({ schema: 'sams.broker.space-refusal/2', ...REFUSAL, cause: 'C:\\path', atMs: at, filesFingerprint: null }));
    expect(readSpaceRefusal(dir)).toBeNull();
    writeSpaceRefusal(dir, SETUP, at, []);
    const setup = readSpaceRefusal(dir)!;
    expect(setup.filesFingerprint).toMatch(/^[0-9a-f]{64}$/);
    for (const filesFingerprint of [null, '', 'a'.repeat(63)]) {
      writeFileSync(join(dir, SPACE_REFUSAL_FILE), JSON.stringify({ ...setup, filesFingerprint }));
      expect(readSpaceRefusal(dir)).toBeNull();
    }
    // An old record has no captured observation; it cannot supply the new retry predicate.
    writeFileSync(join(dir, SPACE_REFUSAL_FILE), JSON.stringify({ schema: 'sams.broker.space-refusal/1', ...SETUP, atMs: at }));
    expect(readSpaceRefusal(dir)).toBeNull();
    expect(readSpaceRefusal(directory('absent'))).toBeNull();
  });
  test('a setup refusal binds while its captured metadata matches; a capacity refusal ignores file changes', async () => {
    const dir = directory('binds'), model = join(dir, 'model.gguf'), dll = join(dir, 'ggml-cuda.dll');
    const old = new Date(Date.now() - 60_000);
    for (const f of [model, dll]) { writeFileSync(f, 'x'); utimesSync(f, old, old); }
    await sleep();
    const at = Date.now();
    writeSpaceRefusal(dir, SETUP, at, [model, dll]); const setup = readSpaceRefusal(dir);
    expect(refusalBinds(setup, [model, dll], at - 1)?.kind).toBe('model_setup_refused');
    // A plugin restart after the refusal retries once.
    expect(refusalBinds(setup, [model, dll], at + 1)).toBeNull();
    // A replaced model file with a later modified time retries.
    utimesSync(model, new Date(at + 5_000), new Date(at + 5_000));
    expect(refusalBinds(setup, [model, dll], at - 1)).toBeNull();
    utimesSync(model, old, old);
    // A bundle file re-copied keeping its old modified time (Explorer, robocopy /COPY:DAT) retries by its change time.
    expect(refusalBinds(setup, [model, dll], at - 1)).toBeNull(); // mtime restored, but the captured change time differs
    const dir2 = directory('binds2'), kept = join(dir2, 'llama.dll'); writeFileSync(kept, 'x'); utimesSync(kept, old, old);
    await sleep(); const at2 = Date.now(); writeSpaceRefusal(dir2, SETUP, at2, [kept]); const setup2 = readSpaceRefusal(dir2);
    expect(refusalBinds(setup2, [kept], at2 - 1)?.kind).toBe('model_setup_refused');   // ... control: untouched since
    rmSync(kept); writeFileSync(kept, 'x'); utimesSync(kept, old, old);
    expect(statSync(kept).mtimeMs).toBeLessThan(at2);
    expect(refusalBinds(setup2, [kept], at2 - 1)).toBeNull();
    // Capacity: the card's total cannot change within a process; a replaced file does not retry it, a restart does.
    writeSpaceRefusal(dir2, REFUSAL, at2 + 10, []); const capacity = readSpaceRefusal(dir2);
    expect(refusalBinds(capacity, [kept, model], at2 - 1)?.kind).toBe('insufficient_gpu_memory');
    expect(refusalBinds(capacity, [kept, model], at2 + 11)).toBeNull();
  });
  test.skipIf(process.platform !== 'win32')('a declared 8B outage that was a refusal reports the refusal and stops attempts; control without a record admits the due attempt', () => {
    const tool = () => ({ embeddingMode: 'gpu', modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);
    const r = join(directory('realm'), 'R'), t = tool();
    registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: true });
    const dir = spaceRuntimeDirectory(r, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true, mode: 0o700 });
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
    // Control first: no record, no CP-106 schedule -> due -> the call is admitted as the attempt.
    const due = providerForSpace(t, QWEN3_8B_SPACE.spaceId);
    expect(due.provider).not.toBeNull(); expect('attempt' in due && due.attempt).toBe('recovery');
    writeSpaceRefusal(dir, REFUSAL, Date.now(), []);
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
    expect(spaceHealth(QWEN3_8B_SPACE.spaceId)).toEqual({ state: 'unservable', reason: 'insufficient_gpu_memory',
      refusal: { cause: 'none', totalMiB: 11264, needMiB: 11676 } });
  });
});

const tool = () => ({ embeddingMode: 'gpu', modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);
/** A synthetic models root with every watched file (the 57 pinned artifacts and the receipt), times an hour old. */
async function watchedRoot(name: string) {
  const base = directory(name), modelsRoot = join(base, 'models'), runtimeRoot = join(base, 'R');
  const files = [...QWEN3_8B_ARTIFACTS.map(a => join(modelsRoot, a.path)), modelArtifactReceiptPath(modelsRoot)];
  const old = new Date(Date.now() - 3_600_000);
  for (const f of files) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, 'synthetic'); utimesSync(f, old, old); }
  await sleep();
  const t = tool(), options = { embeddingMode: 'gpu' as const, runtimeRoot, modelsRoot, realmShared: true };
  registerSpaceContext([t], options);
  const dir = spaceRuntimeDirectory(runtimeRoot, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true, mode: 0o700 });
  /** Re-copy a file keeping its old modified time, as Explorer or robocopy /COPY:DAT does. */
  const recopy = (file: string) => { rmSync(file); writeFileSync(file, 'synthetic'); utimesSync(file, old, old); };
  return { t, options, dir, files, recopy };
}
const ID = QWEN3_8B_SPACE.spaceId;

describe('CP108 S1-01: a latched setup refusal is retried after a watched file changes, without a restart', () => {
  test.skipIf(process.platform !== 'win32')('latched cell -> a bundle file re-copied -> the next call is admitted; unchanged files keep refusing; a fresh refusal latches again', async () => {
    const w = await watchedRoot('lift');
    expect(providerForSpace(w.t, ID).provider).not.toBeNull();            // cold control: lazy composition is admitted
    const at = Date.now(); writeSpaceRefusal(w.dir, SETUP, at, w.files);
    spaceAvailabilityHooks(ID).enterUnavailable('broker_unavailable', 1, 1);
    expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'model_setup_refused' });
    expect(spaceHealth(ID)).toMatchObject({ state: 'unservable', reason: 'model_setup_refused', refusedAtMs: at });
    // Unchanged files: every call refuses; nothing composes anew or starts.
    for (let i = 0; i < 3; i++) expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'model_setup_refused' });
    expect(spaceServableHere(w.t, ID)).toEqual({ servable: false, reason: 'model_setup_refused' });
    // The user re-copies the bundle: one DLL, its modified time still an hour old.
    await sleep();
    const dll = w.files.find(f => f.toLowerCase().endsWith('.dll'))!; w.recopy(dll);
    expect(statSync(dll).mtimeMs).toBeLessThan(at);
    const admitted = providerForSpace(w.t, ID);
    expect(admitted.provider).not.toBeNull(); expect(spaceHealth(ID).state).toBe('starting');
    expect(spaceServableHere(w.t, ID)).toEqual({ servable: true });
    expect(bindingSpaceRefusal(QWEN3_8B_SPACE, w.options)).toBeNull();   // establishment's own record check agrees
    // The retry fails the same way: its new record latches again, and unchanged files keep it.
    await sleep(); const at2 = Date.now(); writeSpaceRefusal(w.dir, SETUP, at2, w.files);
    spaceAvailabilityHooks(ID).enterUnavailable('broker_unavailable', 2, 2);
    for (let i = 0; i < 3; i++) expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'model_setup_refused' });
    expect(spaceHealth(ID)).toMatchObject({ state: 'unservable', refusedAtMs: at2 });
  });
  test.skipIf(process.platform !== 'win32')('the GGUF and the receipt are watched too; the host artifact refusal (no record) lifts the same way', async () => {
    const w = await watchedRoot('lift-artifact');
    for (const pick of [(f: string) => f.toLowerCase().endsWith('.gguf'), (f: string) => f === w.files.at(-1)]) {
      const at = Date.now(); setSpaceUnservable(ID, 'model_setup_refused', { cause: 'artifact', totalMiB: null, needMiB: null },
        { atMs: at, filesFingerprint: watchedFilesFingerprint(w.files) });
      expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'model_setup_refused' });
      await sleep(); w.recopy(w.files.find(pick)!);
      expect(providerForSpace(w.t, ID).provider).not.toBeNull();
    }
  });
  test.skipIf(process.platform !== 'win32')('control: capacity stays sticky after file changes; setup without a captured observation is not lifted', async () => {
    const w = await watchedRoot('capacity');
    const at = Date.now(); writeSpaceRefusal(w.dir, REFUSAL, at, []);
    spaceAvailabilityHooks(ID).enterUnavailable('broker_unavailable', 1, 1);
    expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
    await sleep(); for (const f of w.files) w.recopy(f);
    expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
    expect(spaceServableHere(w.t, ID)).toEqual({ servable: false, reason: 'insufficient_gpu_memory' });
    expect(bindingSpaceRefusal(QWEN3_8B_SPACE, w.options)?.kind).toBe('insufficient_gpu_memory');
    setSpaceUnservable(ID, 'model_setup_refused', { cause: 'sentinel', totalMiB: null, needMiB: null });
    await sleep(); w.recopy(w.files[0]!);
    expect(providerForSpace(w.t, ID)).toEqual({ provider: null, reason: 'model_setup_refused' });
  });
});

describe('CP108 S1-02: a port exhaustion stays on CP-106\'s counted path and names itself in the incident', () => {
  test('host facts carry port_unavailable into the incident log; setup refusal is not taken; OOM control keeps its cause', () => {
    const dir = directory('port-incident'), at = Date.now();
    const facts = (failure: LlamaFailure, platform: 'win32' | 'linux' = 'win32') => {
      const classifier = new GpuStderrClassifier(); classifier.feed(Buffer.from(failure.stderrLine()));
      const receiver = { effectiveProvider: 'llamacpp-cuda', deps: { custody: { platform } }, lastIncident: { workerGeneration: 'c'.repeat(32), retiring: false,
        readyAtMs: null, requestsServed: 0, inFlight: null, exitCode: 73, stderr: { classifier } } };
      return { facts: BrokerWorkerHost.prototype.gpuFailureFacts.call(receiver as never)!,
        refusal: BrokerWorkerHost.prototype.setupRefusal.call(receiver as never) };
    };
    const port = facts(new LlamaFailure('port_unavailable')), oom = facts(new LlamaFailure('gpu_incident', 'gpu_out_of_memory'));
    expect(port.facts.binding).toBe('llamacpp-cuda/q8_0'); // Windows label preserved
    const linux = facts(new LlamaFailure('port_unavailable'), 'linux');
    expect(linux.facts.binding).toBe('llamacpp-cuda-linux/q8_0'); expect(linux.facts.cause).toBe('port_unavailable'); expect(linux.refusal).toBeNull();
    expect(port.refusal).toBeNull(); expect(port.facts.cause).toBe('port_unavailable');
    expect(oom.refusal).toBeNull(); expect(oom.facts.cause).toBe('gpu_out_of_memory');
    for (const f of [port.facts, oom.facts]) {
      expect(appendGpuIncident(dir, makeGpuIncident(f, { at, bootEpochMs: at - 1_000, generationsOpened: 1, exitClass: 'start_failed', step: 'service_failed' }))).toBe(true);
    }
    expect(readGpuIncidents(dir).incidents.map(i => i.cause)).toEqual(['port_unavailable', 'gpu_out_of_memory']);
    expect(summarizeGpuIncidents(dir).lastFailure?.cause).toBe('gpu_out_of_memory');
  });
  test('the supervisor counts it as CP-106 does (owner decision: no separate path)', async () => {
    const r = rig(null);
    await expect(r.supervisor.startInitialWorker()).rejects.toThrow();
    expect(r.incidents).toEqual(['start_failed/service_failed']); expect(r.supervisor.durableExitClass()).toBe('gpu_context_lost');
  });
});
