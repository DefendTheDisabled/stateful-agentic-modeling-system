/** CP-stm-122 Unit 1: no native execution; only compiled data and fake vectors. */
import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { QWEN3_8B_GGUF, QWEN3_4B_GGUF, QWEN3_06B_GGUF, llamaModelArtifacts, modelArtifactReceiptPath } from '../../src/core/model-artifacts.js';
import { LLAMA_MODELS, llamaModelEnabled } from '../../src/embedding/llama-models.js';
import { admittedBindings, bindingDescription, bindingMatchesSpace, llamaSpace, QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { spaceFromAttribution as oldResolve } from '../fixtures/cp122-old-resolver.js';
import { requiredLlamaTotalMiB } from '../../src/embedding/broker/llama-capacity.js';
import { bindingCostFor, bindingCostKey, BINDING_COSTS } from '../../src/embedding/binding-cost.js';
import { batchTimeoutMs, chunkWorstMs, foregroundBudgetMs, backgroundBudgetMs, PROFILE_BATCH_COST, LARGEST_CLIENT_WIRE_BUDGET_MS,
  CONSERVATIVE_CLASSIFICATION_BOUND_MS, SUPERVISOR_CUSTODY_DEADLINE_MS, BACKGROUND_CLIENT_WAIT_MS } from '../../src/embedding/broker/constants.js';
import { buildLlamaComparedCore, isLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { incumbentLlamaSelection, llamaSelectionArguments } from '../../src/embedding/broker/llama-selection.js';
import { buildSupervisorArgv, parseSupervisorArguments } from '../../src/embedding/broker/supervisor.js';
import { parseLlamaWorkerArguments } from '../../src/embedding/broker/worker-llama.js';
import { llamaServerArguments, requireLlamaBinding, requireLlamaDevice, storedLlamaVectors, ServerOutput } from '../../src/embedding/broker/llama-native.js';
import { calibrationForSpace } from '../../src/embedding/space-calibration.js';
import { owlParamsForSpace } from '../../src/read/search-owl-production.js';

const four = LLAMA_MODELS[QWEN3_4B_GGUF.sha256]!, small = LLAMA_MODELS[QWEN3_06B_GGUF.sha256]!;
test('T4 frozen older table/resolver rejects 4B; new pair resolver identifies it (8B positive control)', () => {
  const attribution = { ...QWEN3_8B_ATTRIBUTION, modelArtifactManifest: four.artifact.sha256, tokenizerArtifactManifest: four.artifact.sha256 };
  expect(oldResolve(QWEN3_8B_ATTRIBUTION)).toEqual(QWEN3_8B_SPACE);
  expect(oldResolve(attribution)).toBeNull();
  expect(spaceFromAttribution(attribution)).toEqual(llamaSpace(four));
  expect(spaceFromAttribution({ ...attribution, tokenizerArtifactManifest: QWEN3_8B_GGUF.sha256 })).toBeNull();
  expect(spaceFromAttribution({ ...attribution, modelArtifactManifest: 'f'.repeat(64) })).toBeNull();
  expect(bindingMatchesSpace('llamacpp-cuda/q8_0', llamaSpace(four))).toBe(true);
  expect(bindingDescription('llamacpp-cuda/q8_0', four.artifact.sha256)?.modelId).toBe(four.modelId);
  expect(bindingDescription('llamacpp-cuda/q8_0', 'f'.repeat(64))).toBeNull();
  expect(bindingDescription('llamacpp-cuda/q8_0', 'constructor')).toBeNull();
  expect(spaceFromAttribution({ ...attribution, modelArtifactManifest: 'constructor' })).toBeNull();
});
test('setup state: all three real tiers are enabled; independent incomplete models still fail readiness, admission and native binding', async () => {
  for (const model of Object.values(LLAMA_MODELS)) {
    expect(model.enabled).toBe(true); expect(model.memoryQualified).toBe(true); expect(llamaModelEnabled(model)).toBe(true);
    expect(admittedBindings('gpu', model.artifact.sha256)).toContain('llamacpp-cuda/q8_0');
    expect(() => requireLlamaBinding(buildLlamaComparedCore(1, 'win32', incumbentLlamaSelection(model.artifact.sha256)))).not.toThrow();
    expect(model.calibration!.sentinels).toHaveLength(8); expect(model.owl).not.toBeNull();
  }
  for (const model of [four, small]) expect(model.calibration!.sentinelProvenance).toMatch(/^[0-9a-f]{64}$/);
  // Each disposable interpreter changes exactly one setup fact, leaving the real enabled flag and all other facts intact.
  for (const mode of ['complete', 'calibration', 'owl', 'memory', 'sentinels']) {
    const child = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp122-incomplete-model-actor.ts', import.meta.url)), mode], {
      cwd: createIsolatedTestDir('cp122-incomplete-'), env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ err, code }).toEqual({ err: '', code: 0 }); expect(JSON.parse(out)).toMatchObject({ incompleteModel: mode, enabled: true, ready: mode === 'complete', nativeProcesses: 0 });
  }
}, 10_000);
test('P1/P4/P5 pins, calibration, OWL, native widths and U=1-only capacities have explicit sources', () => {
  expect(llamaModelArtifacts(four.artifact.sha256)).toEqual([QWEN3_4B_GGUF]);
  expect(llamaModelArtifacts(small.artifact.sha256)).toEqual([QWEN3_06B_GGUF]);
  expect(modelArtifactReceiptPath('M', four.artifact.sha256)).not.toBe(modelArtifactReceiptPath('M'));
  expect(() => llamaModelArtifacts('unknown')).toThrow();
  expect([four.nativeDims, small.nativeDims]).toEqual([2560, 1024]);
  expect([requiredLlamaTotalMiB(1, 'win32', four.artifact.sha256), requiredLlamaTotalMiB(1, 'linux', four.artifact.sha256)]).toEqual([8114, 6274]);
  expect([requiredLlamaTotalMiB(1, 'win32', small.artifact.sha256), requiredLlamaTotalMiB(1, 'linux', small.artifact.sha256)]).toEqual([4170, 2330]);
  expect(() => requiredLlamaTotalMiB(2, 'win32', four.artifact.sha256)).toThrow();
  const c = calibrationForSpace(small.spaceId, 'qi1')!;
  expect([c.searchAdmissionLowerBound.value, c.startMatch.value, c.duplicate.value, c.mergeCoherence.value]).toEqual([0.28, 0.491, 0.5, 0.444]);
  expect([c.b2cAdmission.value, c.b2cMeaningLow.value, c.b2cMeaningHigh.value, c.b2cAlpha.value]).toEqual([0.3596878429120827, 0.167, 0.738, 0.5]);
  expect([c.mode2.novelty.value, c.mode2.semantic.value, c.mode2.activation.value]).toEqual([0.775, 0.167, 0.212]);
  expect(c.mode2.defaultEnabled).toBe(false); expect(c.searchAdmissionLowerBound.provenance).toContain('gcal06-result.json');
  expect(owlParamsForSpace(small.spaceId)).toMatchObject({ t: 0.3596878429120827, reference: { mu: 0.33385717823287914, sigma: 0.057985677163439615 } });
  const c4 = calibrationForSpace(four.spaceId, 'qi1')!;
  expect(c4).toBe(four.calibration!);
  expect([c4.searchAdmissionLowerBound.value, c4.startMatch.value, c4.duplicate.value, c4.mergeCoherence.value]).toEqual([0.29, 0.509, 0.542, 0.502]);
  expect([c4.b2cAdmission.value, c4.b2cMeaningLow.value, c4.b2cMeaningHigh.value, c4.b2cAlpha.value]).toEqual([0.37733885920950705, 0.149, 0.746, 0.5]);
  expect([c4.mode2.novelty.value, c4.mode2.semantic.value, c4.mode2.activation.value]).toEqual([0.801, 0.15, 0.208]);
  expect(c4.mode2.calibrated).toBe(false); expect(c4.mode2.defaultEnabled).toBe(false); expect(c4.b2cAlpha.method).toContain('transferred, not calibrated');
  expect(c4.searchAdmissionLowerBound.provenance).toContain('gcal-decisions-4B.json');
  expect(c4.b2cMeaningLow.provenance).toContain('gcal-jc1-4B.json'); expect(c4.b2cAdmission.provenance).toContain('p4-result.json owl_4B');
  expect(owlParamsForSpace(four.spaceId)).toMatchObject({ t: 0.37733885920950705, reference: { mu: 0.3619745646298653, sigma: 0.06411941183760127 } });
  for (const model of [four, small]) {
    const v = Array(model.nativeDims).fill(1 / Math.sqrt(model.nativeDims));
    expect(storedLlamaVectors({ data: [{ index: 0, embedding: v }] }, 1, model.nativeDims)?.[0]?.length).toBe(1024);
    expect(storedLlamaVectors({ data: [{ index: 0, embedding: v.slice(1) }] }, 1, model.nativeDims)).toBeNull();
  }
});
test('pair cost keys prevent first/last row aliasing; incumbent budget stays exact', () => {
  expect(new Set(BINDING_COSTS.map(row => row.binding)).size).toBe(BINDING_COSTS.length);
  for (const model of Object.values(LLAMA_MODELS)) for (const binding of ['llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0']) {
    const key = bindingCostKey(binding, model.artifact.sha256), expected = model === four || model === small ? 372 : 325;
    expect(bindingCostFor(binding, model.artifact.sha256)?.perItemMs).toBe(expected);
    expect(PROFILE_BATCH_COST.get(key)?.perItemMs).toBe(expected);
    expect(batchTimeoutMs(128, key)).toBe(expected === 325 ? 64400 : 73424);
  }
  // The incumbent formula term is unchanged (200 + 488 = 688); CP-stm-108's query-wait floor (ISC 16072) raises the
  // 8B's effective query wait to nomic's 2,024 ms. Every other kind and row keeps the formula.
  expect(200 + chunkWorstMs('llamacpp-cuda/q8_0')).toBe(688);
  expect(foregroundBudgetMs('query', 1, 'llamacpp-cuda/q8_0')).toBe(2_024);
  expect(() => bindingCostKey('llamacpp-cuda/q8_0', 'unknown')).toThrow();
});
test('all installed rows preserve the incumbent shared bounds; 375 vs 372 discriminates head-of-line cost', () => {
  expect(LARGEST_CLIENT_WIRE_BUDGET_MS).toBe(74_000);
  expect(CONSERVATIVE_CLASSIFICATION_BOUND_MS).toBe(194_000);
  expect(SUPERVISOR_CUSTODY_DEADLINE_MS).toBe(194_000);
  expect(BACKGROUND_CLIENT_WAIT_MS).toBe(194_000);
  const table = PROFILE_BATCH_COST as Map<string, { perItemMs: number; provenance: string }>;
  const added = BINDING_COSTS.filter(row => row.binding.includes('#') || row.binding.startsWith('llamacpp-vulkan/'));
  const original = new Map(added.map(row => [row.binding, table.get(row.binding)!]));
  const maximum = () => Math.max(...[...table.keys()].flatMap(binding => [
    foregroundBudgetMs('query', 1, binding), foregroundBudgetMs('document', 1, binding),
    foregroundBudgetMs('document_batch', 128, binding), backgroundBudgetMs('document_batch', 128, binding)]));
  try {
    expect(added.length).toBeGreaterThan(0);
    expect(added.every(row => row.perItemMs === 372)).toBe(true);
    expect(maximum()).toBe(74_000);
    for (const row of added) table.set(row.binding, { perItemMs: 375, provenance: 'confusable test control' });
    expect(maximum()).toBe(74_563);
    for (const row of added) table.set(row.binding, { perItemMs: 372, provenance: 'restoring test control' });
    expect(maximum()).toBe(74_000);
  } finally { for (const [binding, cost] of original) table.set(binding, cost); }
});
test('T6 CUDA selection survives supervisor and worker CLI; wrong manifest/backend/name refuses', () => {
  const selection = Object.freeze({ ...incumbentLlamaSelection(four.artifact.sha256), deviceName: 'Public fixture GPU' });
  const profile = buildLlamaComparedCore(1, 'win32', selection);
  expect(profile.model).toBe(four.modelId); expect(profile.nativeDimensions).toBe(2560); expect(isLlamaComparedCore(profile, 'win32')).toBe(true);
  expect(isLlamaComparedCore({ ...profile, modelArtifactManifest: QWEN3_8B_GGUF.sha256 }, 'win32')).toBe(false);
  expect(isLlamaComparedCore({ ...profile, backend: 'vulkan' }, 'win32')).toBe(false);
  const path = process.platform === 'win32' ? 'C:/fixture' : '/fixture';
  const args = { runtimeDirectory: path, endpoint: 'public', workerEntry: path, cacheRoot: path,
    buildIdentity: 'cp122-fixture', executionProvider: 'llamacpp-cuda' as const, idleShutdownMs: 1_800_000, llamaSelection: selection, gpuTimingRoot: path };
  const parsed = parseSupervisorArguments(buildSupervisorArgv(args));
  expect(parsed.ok).toBe(true); if (parsed.ok) { expect(parsed.value.llamaSelection).toEqual(selection); expect(parsed.value.gpuTimingRoot).toBe(path); }
  const worker = parseLlamaWorkerArguments(['--profile', 'llamacpp-cuda/q8_0', '--models-root', path, ...llamaSelectionArguments(selection), '--gpu-timing-root', path])!;
  expect(worker.llamaSelection).toEqual(selection);
  expect(worker.gpuTimingRoot).toBe(path);
  expect(parseSupervisorArguments(buildSupervisorArgv({ ...args, gpuTimingRoot: 'relative' })).ok).toBe(false);
  expect(parseLlamaWorkerArguments(['--profile', 'llamacpp-cuda/q8_0', '--models-root', path, '--gpu-timing-root', 'relative'])).toBeNull();
  expect(parseSupervisorArguments([...buildSupervisorArgv(args), '--device-index', '2']).ok).toBe(false);
  expect(parseLlamaWorkerArguments(['--profile', 'llamacpp-cuda/q8_0', '--models-root', path,
    ...llamaSelectionArguments(selection).map(x => x === four.artifact.sha256 ? 'f'.repeat(64) : x)])).toBeNull();
  expect(() => llamaSelectionArguments({ ...selection, deviceName: 'x\nsecret' })).toThrow();
  expect(() => llamaSelectionArguments({ ...selection, deviceName: 'x'.repeat(257) })).toThrow();
  expect(llamaServerArguments('model.gguf', 'alias', 123, profile, selection)).toContain('CUDA0');
  expect(() => llamaServerArguments('model.gguf', 'alias', 123, profile, incumbentLlamaSelection())).toThrow();
  expect(requireLlamaDevice('CUDA0: Public fixture GPU (16311 MiB, 12000 MiB free)', selection)).toBe(16311);
  expect(() => requireLlamaDevice('CUDA0: Other fixture GPU (16311 MiB, 12000 MiB free)', selection)).toThrow();
  // A name may itself contain parentheses and multibyte characters. Both stream chunkings must preserve it.
  const named = { ...selection, deviceName: '測'.repeat(240) + 'GPU (TM)' };
  const startup = Buffer.from(`CUDA0: ${named.deviceName} (16311 MiB, 12000 MiB free)\nusing device CUDA0 (${named.deviceName})\n`);
  for (const chunk of [7, startup.length]) {
    const output = new ServerOutput(1, 'win32', four.artifact.sha256, named);
    for (let i = 0; i < startup.length; i += chunk) output.feed(startup.subarray(i, i + chunk));
    expect(output.totalMiB).toBe(16311); expect(output.freeMemoryCheck).toBe('passed'); expect(output.selectedCuda0).toBe(true);
    const mismatch = new ServerOutput(1, 'win32', four.artifact.sha256, { ...named, deviceName: 'Other GPU' });
    mismatch.feed(startup); expect(mismatch.totalMiB).toBeNull(); expect(mismatch.selectedCuda0).toBe(false);
  }
});
