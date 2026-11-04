/** Pure-policy worlds with SYNTHETIC readiness/admission, not model calibration or delivery evidence. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { join } from 'node:path';
const world = process.argv[2]!;
assert(['qualified', 'disabled', 'unadmitted', 'only-small'].includes(world));
plugin({ name: 'cp122-policy-test-readiness-only', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]llama-models\.ts$/ }, async args => {
    let code = await Bun.file(args.path).text();
    const needle = 'enabled, addedMiB: Object.freeze(addedMiB), calibration,';
    assert.equal(code.split(needle).length, 2);
    code = code.replace(needle, `enabled: size === '8B' ? enabled : ${world !== 'disabled'}, addedMiB: Object.freeze(addedMiB),
      calibration: size === '8B' ? calibration : Object.freeze({ ...QWEN3_8B_CALIBRATION,
        spaceId: llamaSpaceIdentity(modelName, artifact.sha256).spaceId, sentinelProvenance: 'SYNTHETIC policy test only' }),`);
    assert.equal(code.split('memoryQualified, memoryProvenance:').length, 2);
    code = code.replace('memoryQualified, memoryProvenance:', "memoryQualified: size === '8B' ? memoryQualified : true, memoryProvenance:");
    const owl = 'owl: owl && Object.freeze(owl)'; assert.equal(code.split(owl).length, 2);
    code = code.replace(owl, 'owl: Object.freeze(owl ?? { t: 0.4, mu: 0.3, sigma: 0.06 })');
    return { contents: code, loader: 'ts' };
  });
} });
for (const name of ['spawn', 'spawnSync']) Object.defineProperty(Bun, name, { value: () => { throw new Error('POLICY_FORBIDS_PROCESS_EXECUTION'); } });
const { LLAMA_MODELS, llamaModelEnabled } = await import('../../src/embedding/llama-models.js');
const models = Object.values(LLAMA_MODELS), [large, medium, small] = models;
const { BINDING_ADMISSIONS } = await import('../../src/embedding/broker/binding-admissions.js');
const rows = BINDING_ADMISSIONS as unknown as any[];
rows.splice(0, rows.length, ...rows.filter(row => !row.binding.startsWith('llamacpp-')));
for (const binding of ['llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-vulkan/q8_0']) for (const model of models) {
  if (world === 'unadmitted' && model !== large || world === 'only-small' && model !== small) continue;
  rows.push({ binding, mode: 'gpu', label: model.label, basis: 'SYNTHETIC policy world', qualification: 'not delivery evidence' });
}
const d = await import('../../src/embedding/default-selection.js');
const { requiredLlamaTotalMiB } = await import('../../src/embedding/broker/llama-capacity.js');
const { gpuTimingBuild, makeGpuTimingRecord, gpuTimingBars } = await import('../../src/embedding/gpu-timing.js');
const { defaultSelectionStatusText } = await import('../../src/embedding/visibility.js');
const machineId = '1'.repeat(32), boot = '11111111-1111-1111-1111-111111111111';
const device = (totalMiB: number, backend = 'CUDA', index = 0, name = 'Public GPU', deviceType: null | 'integrated' = null) =>
  ({ totalMiB, backend, index, name, vendor: backend === 'CUDA' ? 'NVIDIA' : 'AMD', deviceType });
const record = (devices: ReturnType<typeof device>[]) => ({ schema: d.GPU_DETECTION_SCHEMA, machineId, measuredAtMs: 1000,
  measuredBootId: boot, measuredBuild: 'b11811-dfeea520', devices });
const facts = (platform: 'win32' | 'linux', cuda?: ReturnType<typeof device>[], vulkan?: ReturnType<typeof device>[], extra: any = {}): any => ({
  platform, machineId, bootId: boot, recordPath: join(process.cwd(), 'gpu-detection.json'),
  vulkanRecordPath: join(process.cwd(), 'gpu-detection-vulkan.json'), lastCheck: null, vulkanLastCheck: null,
  record: cuda === undefined ? { state: 'no_measurement' } : { state: 'ok', value: record(cuda) },
  vulkanRecord: vulkan === undefined ? { state: 'no_measurement' } : { state: 'ok', value: record(vulkan) }, timings: [], ...extra,
});
const need = (model: typeof large, platform = 'win32') => requiredLlamaTotalMiB(1, platform, model!.artifact.sha256);
let cases = 0;
function check(platform: 'win32' | 'linux', f: any, mode: string, space: string, kind: string) {
  const before = JSON.stringify(f), result = d.defaultEmbeddingSelection(platform, f);
  assert.deepEqual([result.mode, result.gpuSpace, result.basis.kind], [mode, space, kind]);
  assert.equal(JSON.stringify(f), before); assert(Object.isFrozen(result)); assert(Object.isFrozen(result.basis)); cases++; return result;
}
function slow(platform: 'win32' | 'linux', model: typeof large, card = device(65536), extra: any = {}) {
  const binding = platform === 'linux' ? 'llamacpp-cuda-linux/q8_0' : 'llamacpp-cuda/q8_0';
  return makeGpuTimingRecord({ backend: 'CUDA', binding, modelManifest: model!.artifact.sha256, machineId,
    deviceName: card.name, totalMiB: card.totalMiB, build: gpuTimingBuild(platform)!, ...extra },
    { queryMs: 0, documentMs: gpuTimingBars(binding, model!.artifact.sha256)!.documentBarMs + 1 }, 1100);
}
const big = device(65536), igpu = device(65536, 'Vulkan', 0, 'Public integrated AMD', 'integrated');
if (world === 'qualified') {
  assert(models.every(llamaModelEnabled));
  for (const platform of ['win32', 'linux'] as const) {
    for (let i = 0; i < models.length; i++) {
      const model = models[i]!, next = models[i + 1];
      const at = check(platform, facts(platform, [device(need(model, platform))]), 'gpu', model.label, 'detected_gpu');
      assert.equal(at.basis.kind === 'detected_gpu' && at.basis.needMiB, need(model, platform));
      check(platform, facts(platform, [device(need(model, platform) - 1)]), next ? 'gpu' : 'cpu_only', next?.label ?? (platform === 'win32' ? d.DEFAULT_NOMIC_GPU_SPACE : large!.label),
        next ? 'detected_gpu' : 'gpu_below_need');
    }
    check(platform, facts(platform), platform === 'win32' ? 'gpu' : 'cpu_only', platform === 'win32' ? d.DEFAULT_NOMIC_GPU_SPACE : large!.label, 'no_measurement');
    check(platform, facts(platform, undefined, undefined, { record: { state: 'record_unreadable' } }), 'gpu',
      platform === 'win32' ? d.DEFAULT_NOMIC_GPU_SPACE : large!.label, 'record_unreadable');
    for (const devices of [[device(65536, 'CUDA', 1)], [device(65536, 'Vulkan')]])
      check(platform, facts(platform, devices), platform === 'win32' ? 'gpu' : 'cpu_only', platform === 'win32' ? d.DEFAULT_NOMIC_GPU_SPACE : large!.label, 'no_measurement');
    check(platform, facts(platform, [device(65536, 'CUDA', 1), device(need(medium, platform))]), 'gpu', medium!.label, 'detected_gpu');
    const timings = [slow(platform, large), slow(platform, medium), slow(platform, small)];
    check(platform, facts(platform, [big], undefined, { timings: timings.slice(0, 1) }), 'gpu', medium!.label, 'detected_gpu');
    check(platform, facts(platform, [big], undefined, { timings: timings.slice(0, 2) }), 'gpu', small!.label, 'detected_gpu');
    const lowest = check(platform, facts(platform, [big], undefined, { timings }), 'gpu', small!.label, 'detected_gpu');
    assert.deepEqual(lowest.basis.kind === 'detected_gpu' && [lowest.basis.slow, lowest.basis.lowered], [true, ['8B', '4B']]);
    for (const extra of [{ deviceName: 'Other GPU' }, { totalMiB: 65535 }, { build: gpuTimingBuild(platform)! + '.new' }, { machineId: '2'.repeat(32) }])
      check(platform, facts(platform, [big], undefined, { timings: [slow(platform, large, big, extra)] }), 'gpu', large!.label, 'detected_gpu');
    for (const outcome of ['failed', 'timeout', 'no_cuda0', 'aborted'] as const)
      check(platform, facts(platform, [big], undefined, { lastCheck: { bootId: boot, atMs: 1200, outcome } }), 'gpu', large!.label, 'detected_gpu');
  }
  for (const cuda of [undefined, []]) check('win32', facts('win32', cuda, [igpu]), 'cpu_only', d.DEFAULT_NOMIC_GPU_SPACE, 'integrated_only');
  check('win32', facts('win32', undefined, []), 'cpu_only', d.DEFAULT_NOMIC_GPU_SPACE, 'gpu_below_need');
  check('win32', facts('win32', [], [igpu], { record: { state: 'record_unreadable' } }), 'gpu', d.DEFAULT_NOMIC_GPU_SPACE, 'record_unreadable');
  const tinyAmd = device(need(small) - 1, 'Vulkan', 2, 'AMD small');
  check('win32', facts('win32', undefined, [tinyAmd], { record: { state: 'record_unreadable' } }), 'gpu', d.DEFAULT_NOMIC_GPU_SPACE, 'record_unreadable');
  const nv = { ...device(131072, 'Vulkan', 0, 'NVIDIA RTX'), vendor: 'NVIDIA' };
  check('win32', facts('win32', undefined, [nv, tinyAmd]), 'gpu', d.DEFAULT_NOMIC_GPU_SPACE, 'no_measurement');
  check('win32', facts('win32', undefined, [nv]), 'gpu', d.DEFAULT_NOMIC_GPU_SPACE, 'no_measurement');
  check('win32', facts('win32', [big], undefined, { vulkanRecord: { state: 'record_unreadable' } }), 'gpu', large!.label, 'detected_gpu');
  check('win32', facts('win32', undefined, undefined, { vulkanRecord: { state: 'record_unreadable' } }), 'gpu', d.DEFAULT_NOMIC_GPU_SPACE, 'record_unreadable');
  check('win32', facts('win32', undefined, [big]), 'gpu', d.DEFAULT_NOMIC_GPU_SPACE, 'record_unreadable'); // wrong-backend file
  const amd = device(need(medium), 'Vulkan', 3, 'AMD RX'), tie = { ...amd, index: 2, name: 'AMD tie' };
  const chosen = check('win32', facts('win32', undefined, [nv, igpu, amd, tie]), 'gpu', medium!.label, 'detected_gpu');
  assert.equal(chosen.basis.kind === 'detected_gpu' && chosen.basis.deviceIndex, 2);
  check('win32', facts('win32', [big], [amd]), 'gpu', large!.label, 'detected_gpu'); // CUDA0 wins, not largest Vulkan
  const snapshotFacts = facts('win32', [big]), selected = d.defaultEmbeddingSelection('win32', snapshotFacts);
  const status = defaultSelectionStatusText({ facts: snapshotFacts, selection: selected }, { ...snapshotFacts, timings: [slow('win32', large)] });
  assert.match(status, /takes effect at the next start/); assert.match(status, /Deleting|deleting/); assert.match(status, /gpu-timing-CUDA/);
  const slowestFacts = facts('win32', [big], undefined, { timings: models.map(model => slow('win32', model)) });
  assert.match(defaultSelectionStatusText({ facts: slowestFacts, selection: d.defaultEmbeddingSelection('win32', slowestFacts) }), /smallest eligible GPU tier was too slow/);
  assert.match(defaultSelectionStatusText({ facts: facts('win32', undefined, [amd]), selection: d.defaultEmbeddingSelection('win32', facts('win32', undefined, [amd])) }), /supported, not optimized/);
} else if (world === 'disabled' || world === 'unadmitted') {
  for (const platform of ['win32', 'linux'] as const) {
    const f = facts(platform, [device(need(medium, platform))]);
    const omitted = check(platform, f, 'cpu_only', platform === 'win32' ? d.DEFAULT_NOMIC_GPU_SPACE : large!.label, 'gpu_unadmitted');
    assert.deepEqual(omitted.basis.kind === 'gpu_unadmitted' && omitted.basis.models?.map(row => row.reason),
      [world === 'disabled' ? 'disabled' : 'unadmitted', world === 'disabled' ? 'disabled' : 'unadmitted']);
    assert.equal(omitted.basis.kind === 'gpu_unadmitted' && omitted.basis.needMiB, need(medium, platform));
    check(platform, facts(platform, [device(need(small, platform) - 1)]), 'cpu_only', platform === 'win32' ? d.DEFAULT_NOMIC_GPU_SPACE : large!.label, 'gpu_below_need');
    const only = check(platform, facts(platform, [big], undefined, { timings: [slow(platform, large)] }), 'gpu', large!.label, 'detected_gpu');
    assert.equal(only.basis.kind === 'detected_gpu' && only.basis.slow, true); // no disabled/unadmitted 0.6B escape
  }
} else {
  for (const platform of ['win32', 'linux'] as const) {
    check(platform, facts(platform, [big]), 'gpu', small!.label, 'detected_gpu');
    const lowest = check(platform, facts(platform, [big], undefined, { timings: [slow(platform, small)] }), 'gpu', small!.label, 'detected_gpu');
    assert.equal(lowest.basis.kind === 'detected_gpu' && lowest.basis.slow, true);
  }
}
assert(cases > 0);
console.log(JSON.stringify({ policy: 'PASS', world, cases, syntheticQualification: true }));
