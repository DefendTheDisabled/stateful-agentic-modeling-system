import { expect, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QWEN3_8B_GGUF, QWEN3_06B_GGUF } from '../../src/core/model-artifacts.js';
import { QWEN3_8B_CALIBRATION, LLAMA_MODELS } from '../../src/embedding/llama-models.js';
import { BINDING_COSTS } from '../../src/embedding/binding-cost.js';
import { gpuTimingBars, gpuTimingBuild, gpuTimingFile, makeGpuTimingRecord, parseGpuTimingRecord, readGpuTimingRecord,
  runTimedSentinels, timingMatches, writeGpuTimingRecord, type GpuTimingKey } from '../../src/embedding/gpu-timing.js';
import { BrokerQueue } from '../../src/embedding/broker/queue.js';
import { admissionDeadlineMs, backgroundBudgetMs, foregroundBudgetMs, chunkItemsFor, chunkWorstMs } from '../../src/embedding/broker/constants.js';
import { EMBEDDING_QUERY_TIMEOUT_MS } from '../../src/constants.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
const key: GpuTimingKey = { backend: 'CUDA', binding: 'llamacpp-cuda/q8_0', modelManifest: QWEN3_8B_GGUF.sha256,
  deviceName: 'Public fixture GPU', totalMiB: 16311, machineId: '1'.repeat(32), build: gpuTimingBuild('win32')! };
test('T7 warms q256 after all eight checks; d2048 remains eighth; no extra inference without a verdict', async () => {
  let clock = 0, clocks = 0; const calls: string[] = [];
  const result = await runTimedSentinels(QWEN3_8B_CALIBRATION.sentinels, async s => {
    calls.push(`${s.kind}:${s.text.length}`); clock += s.kind === 'query' && s.text.length === 256 ? 262 : s.kind === 'document' && s.text.length === 2048 ? 325 : 2000; return true;
  }, ok => ok, true, () => { clocks++; return clock; });
  expect(result).toEqual({ passed: true, timing: { queryMs: 262, documentMs: 325 } }); expect(calls).toHaveLength(9); expect(clocks).toBe(4);
  expect(calls.at(-2)).toBe('document:2048'); expect(calls.at(-1)).toBe('query:256');
  let ordinary = 0;
  expect(await runTimedSentinels(QWEN3_8B_CALIBRATION.sentinels, async () => { ordinary++; return true; }, ok => ok, false,
    () => { throw new Error('existing verdict must not time again'); })).toEqual({ passed: true, timing: null });
  expect(ordinary).toBe(8);
  let rerun = 0;
  expect(await runTimedSentinels(QWEN3_8B_CALIBRATION.sentinels, async () => ++rerun !== 9, ok => ok, true)).toEqual({ passed: false });
  expect(rerun).toBe(9); // a wrong warmed vector refuses, not a successful timing record
  expect(await runTimedSentinels(QWEN3_8B_CALIBRATION.sentinels, async s => !(s.kind === 'document' && s.text.length === 2048), ok => ok, true)).toEqual({ passed: false });
  for (const clock of [() => Number.NaN, () => { throw new Error('synthetic clock fault'); }])
    expect(await runTimedSentinels(QWEN3_8B_CALIBRATION.sentinels, async () => true, ok => ok, true, clock)).toEqual({ passed: true, timing: null });
});
test('T7 immutable once-per-key verdict: build/device/total identity, current bars, deletion reset and strict codec', async () => {
  const root = createIsolatedTestDir('cp122-timing-'), path = join(root, gpuTimingFile(key.backend, key.modelManifest));
  const good = makeGpuTimingRecord(key, { queryMs: 262, documentMs: 325 }, 1000);
  expect(good.verdict).toBe('fast_enough'); expect(Object.isFrozen(good)).toBe(true);
  expect(await writeGpuTimingRecord(root, good)).toBe(true); const bytes = readFileSync(path, 'utf8');
  expect(await writeGpuTimingRecord(root, makeGpuTimingRecord(key, { queryMs: 999, documentMs: 999 }, 2000))).toBe(false);
  expect(readFileSync(path, 'utf8')).toBe(bytes);
  for (const changed of [{ build: key.build + '.new' }, { deviceName: 'Another card' }, { totalMiB: 16312 }, { machineId: '2'.repeat(32) }])
    expect(timingMatches(good, { ...key, ...changed })).toBe(false);
  expect(timingMatches({ ...good, queryBarMs: 263 }, key)).toBe(false);
  expect(parseGpuTimingRecord({ ...good, verdict: 'too_slow' })).toBeNull();
  expect(parseGpuTimingRecord({ ...good, queryMs: NaN })).toBeNull();
  expect(parseGpuTimingRecord({ ...good, extra: true })).toBeNull();
  expect(parseGpuTimingRecord({ ...good, modelManifest: '0'.repeat(64) })).toBeNull();
  expect(parseGpuTimingRecord({ ...good, binding: 'cpu/q8' })).toBeNull();
  expect(await writeGpuTimingRecord(root, makeGpuTimingRecord({ ...key, build: key.build + '.new' }, { queryMs: 1, documentMs: 1 }, 2000))).toBe(true);
  unlinkSync(path); expect(await writeGpuTimingRecord(root, good)).toBe(true); expect(readGpuTimingRecord(path)).toEqual(good);
});
test('T7 every llama row: per-item delay at its own bar completes 64/128 parents in both queue classes; query headroom has a failing control', () => {
  for (const row of BINDING_COSTS.filter(row => row.binding.startsWith('llamacpp-'))) {
    const manifest = row.binding.includes('#') ? Object.values(LLAMA_MODELS).find(m => row.binding.endsWith('#' + m.modelName))!.artifact.sha256 : QWEN3_8B_GGUF.sha256;
    const bars = gpuTimingBars(row.binding.split('#')[0]!, manifest)!;
    expect(bars).toEqual({ documentBarMs: row.perItemMs, queryBarMs: Math.floor(100 + 0.5 * row.perItemMs) });
    if (row.binding.includes('#')) expect(bars).toEqual({ documentBarMs: 372, queryBarMs: 286 });
    for (const count of [64, 128]) for (const serviceClass of ['foreground', 'background'] as const) {
      const queue = new BrokerQueue({ globalCap: 4, perConnectionCap: 3, foregroundReservation: 1,
        foregroundRunBeforeBackground: 2, chunkItemsFor: cls => chunkItemsFor(row.binding, cls) });
      const budget = (serviceClass === 'foreground' ? foregroundBudgetMs : backgroundBudgetMs)('document_batch', count, row.binding);
      expect(queue.admit({ parentId: 'parent', connectionId: 'fake', serviceClass, itemCount: count,
        expiresAt: admissionDeadlineMs(serviceClass, 0, budget), computeBudgetMs: budget }).admitted).toBe(true);
      let now = 0, complete = false, served = 0;
      while (!complete) {
        const selected = queue.selectNext(now); expect(selected.expired).toHaveLength(0); expect(selected.dispatch).not.toBeNull();
        const n = selected.dispatch!.count; now += n * bars.documentBarMs; served += n;
        const result = queue.chunkSucceeded('parent', Array.from({ length: n }, () => new Float32Array([1])));
        expect(result.kind === 'complete' || result.kind === 'more').toBe(true); complete = result.kind === 'complete';
      }
      expect(served).toBe(count); expect(now).toBeLessThan(budget);
    }
    // T7 judges the bars against the incumbent formula (200 + one chunk). CP-stm-108's query-wait floor (ISC 16072)
    // may only raise the effective wait, so the bars stay sufficient without it and the failing control keeps its bite.
    const callerBudget = EMBEDDING_QUERY_TIMEOUT_MS + chunkWorstMs(row.binding);
    expect(foregroundBudgetMs('query', 1, row.binding)).toBeGreaterThanOrEqual(callerBudget);
    const priority = new BrokerQueue({ globalCap: 4, perConnectionCap: 3, foregroundReservation: 1,
      foregroundRunBeforeBackground: 2, chunkItemsFor: cls => chunkItemsFor(row.binding, cls) });
    const documentBudget = backgroundBudgetMs('document', 1, row.binding);
    priority.admit({ parentId: 'document', connectionId: 'fake', serviceClass: 'background', itemCount: 1,
      expiresAt: admissionDeadlineMs('background', 0, documentBudget), computeBudgetMs: documentBudget });
    expect(priority.selectNext(0).dispatch?.parentId).toBe('document');
    priority.admit({ parentId: 'query', connectionId: 'fake', serviceClass: 'foreground', itemCount: 1,
      expiresAt: callerBudget, computeBudgetMs: callerBudget });
    priority.chunkSucceeded('document', [new Float32Array([1])]);
    const query = priority.selectNext(bars.documentBarMs);
    expect(query.expired).toHaveLength(0); expect(query.dispatch?.parentId).toBe('query');
    expect(priority.chunkSucceeded('query', [new Float32Array([1])]).kind).toBe('complete');
    expect(callerBudget - (bars.documentBarMs + bars.queryBarMs)).toBeGreaterThanOrEqual(100);
    // A nonpreemptible document followed by this query completes AFTER the actual client's budget.
    expect(bars.documentBarMs + (200 + 0.5 * row.perItemMs + 1)).toBeGreaterThan(callerBudget);
  }
});
test('identical Windows server executables cannot share a CUDA/Vulkan verdict: backend, binding and file identity discriminate', async () => {
  expect(gpuTimingBuild('win32', 'CUDA')).toBe(gpuTimingBuild('win32', 'Vulkan')); // thin executable is identical
  // Equal bars too: using 8B here would let a missing backend/binding check hide behind 325-vs-372 costs.
  const cudaKey = { ...key, modelManifest: QWEN3_06B_GGUF.sha256 };
  const vulkan: GpuTimingKey = { ...cudaKey, backend: 'Vulkan', binding: 'llamacpp-vulkan/q8_0', build: gpuTimingBuild('win32', 'Vulkan')! };
  expect(gpuTimingBars(cudaKey.binding, cudaKey.modelManifest)).toEqual(gpuTimingBars(vulkan.binding, vulkan.modelManifest));
  const cudaRecord = makeGpuTimingRecord(cudaKey, { queryMs: 1, documentMs: 1 }, 1), vulkanRecord = makeGpuTimingRecord(vulkan, { queryMs: 1, documentMs: 1 }, 1);
  expect(timingMatches(cudaRecord, cudaKey)).toBe(true); expect(timingMatches(vulkanRecord, vulkan)).toBe(true);
  expect(timingMatches(cudaRecord, vulkan)).toBe(false); expect(timingMatches(vulkanRecord, cudaKey)).toBe(false);
  expect(timingMatches({ ...cudaRecord, backend: 'Vulkan' }, vulkan)).toBe(false); // binding still differs
  expect(timingMatches({ ...cudaRecord, binding: vulkan.binding }, vulkan)).toBe(false); // backend still differs
  expect(parseGpuTimingRecord({ ...cudaRecord, backend: 'Vulkan' })).toBeNull();
  expect(gpuTimingFile('CUDA', cudaKey.modelManifest)).not.toBe(gpuTimingFile('Vulkan', cudaKey.modelManifest));
  const root = createIsolatedTestDir('cp122-backend-timing-');
  await writeGpuTimingRecord(root, cudaRecord); await writeGpuTimingRecord(root, vulkanRecord);
  expect(readGpuTimingRecord(join(root, gpuTimingFile('CUDA', cudaKey.modelManifest)))).toEqual(cudaRecord);
  expect(readGpuTimingRecord(join(root, gpuTimingFile('Vulkan', cudaKey.modelManifest)))).toEqual(vulkanRecord);
});
test.skipIf(process.platform !== 'win32')('T7 actual native fake-server path writes only after all sentinels; reuse and deletion reset', async () => {
  const root = createIsolatedTestDir('cp122-native-timing-'), actor = fileURLToPath(new URL('../fixtures/cp122-d5m-actor.ts', import.meta.url));
  const run = async (mode: string, cwd = root) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', actor, mode], { cwd,
      env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ err, code }).toEqual({ err: '', code: 0 }); return JSON.parse(out);
  };
  const path = join(root, 'gpu-facts', gpuTimingFile('CUDA', key.modelManifest));
  expect((await run('timing-pass')).d5m).toBe('PASS'); expect(existsSync(path)).toBe(true);
  const bytes = readFileSync(path, 'utf8'); const record = parseGpuTimingRecord(JSON.parse(bytes))!;
  expect(record).toMatchObject({ verdict: 'fast_enough', documentBarMs: 325, queryBarMs: 262, deviceName: 'Public D5m GPU' });
  await run('timing-pass'); expect(readFileSync(path, 'utf8')).toBe(bytes);
  unlinkSync(path); await run('timing-pass'); expect(readFileSync(path, 'utf8')).not.toBe(bytes);
  const failureRoot = createIsolatedTestDir('cp122-native-bad-sentinel-');
  expect(await run('timing-fail', failureRoot)).toMatchObject({ timing: 'FAILURE_GUARDED', sentinelCalls: 8 });
  expect(existsSync(join(failureRoot, 'gpu-facts', gpuTimingFile('CUDA', key.modelManifest)))).toBe(false);
  const warmFailureRoot = createIsolatedTestDir('cp122-native-bad-warmed-sentinel-');
  expect(await run('timing-warm-fail', warmFailureRoot)).toMatchObject({ timing: 'FAILURE_GUARDED', sentinelCalls: 9 });
  expect(existsSync(join(warmFailureRoot, 'gpu-facts', gpuTimingFile('CUDA', key.modelManifest)))).toBe(false);
  const clockRoot = createIsolatedTestDir('cp122-native-clock-fault-');
  expect((await run('timing-clock-fail', clockRoot)).d5m).toBe('PASS');
  expect(existsSync(join(clockRoot, 'gpu-facts', gpuTimingFile('CUDA', key.modelManifest)))).toBe(false);
}, 20_000);
