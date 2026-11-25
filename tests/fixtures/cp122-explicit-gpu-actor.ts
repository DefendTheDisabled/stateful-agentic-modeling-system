/** R2-S3: real configuration/status, pure facts; optional old-code mutant only in this test interpreter. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const mutation = process.argv[2]; assert(['control', 'old-cpu-space'].includes(mutation!));
if (mutation === 'old-cpu-space') plugin({ name: 'cp122-old-cpu-space', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]default-selection\.ts$/ }, async args => {
    const source = await Bun.file(args.path).text(), needle = "platform === 'win32' ? DEFAULT_NOMIC_GPU_SPACE : DEFAULT_ENGINE_GPU_SPACE";
    assert.equal(source.split(needle).length, 2, 'unique processor-space mutation');
    return { contents: source.replace(needle, 'DEFAULT_ENGINE_GPU_SPACE'), loader: 'ts' };
  });
} });
for (const name of ['spawn', 'spawnSync']) Object.defineProperty(Bun, name, { value: () => { throw new Error('PURE_CONFIG_FORBIDS_PROCESS'); } });
const { resolveConfig } = await import('../../src/plugin/config.js');
const { GPU_DETECTION_SCHEMA, DEFAULT_NOMIC_GPU_SPACE } = await import('../../src/embedding/default-selection.js');
const { windowsMachineId } = await import('../../src/embedding/gpu-identity.js');
const { defaultSelectionStatusText } = await import('../../src/embedding/visibility.js');
const root = process.cwd(), project = join(root, 'project'), config = join(root, 'config', 'opencode', 'sams.json'), runtime = join(root, 'state', 'ACF', 'sams', 'broker');
for (const path of [project, dirname(config), runtime]) mkdirSync(path, { recursive: true });
writeFileSync(config, JSON.stringify({ embedding_broker_execution_provider: 'webgpu' }));
const record = (devices: any[]) => ({ schema: GPU_DETECTION_SCHEMA, machineId: windowsMachineId(), measuredAtMs: 1000,
  measuredBootId: '11111111-1111-1111-1111-111111111111', measuredBuild: 'b11811', devices });
const wrongSpaces: string[] = [];
for (const kind of ['integrated_only', 'gpu_below_need']) {
  if (kind === 'integrated_only') writeFileSync(join(runtime, 'gpu-detection-vulkan.json'), JSON.stringify(record([
    { backend: 'Vulkan', index: 0, name: 'Public iGPU', vendor: 'AMD', deviceType: 'integrated', totalMiB: 32768 }])));
  else {
    unlinkSync(join(runtime, 'gpu-detection-vulkan.json'));
    writeFileSync(join(runtime, 'gpu-detection.json'), JSON.stringify(record([
      { backend: 'CUDA', index: 0, name: 'Public 4GB NVIDIA', vendor: 'NVIDIA', deviceType: null, totalMiB: 4096 }])));
  }
  const c = resolveConfig(project, { XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') }, 'win32');
  assert.equal(c.embedding_default_selection!.selection.mode, 'cpu_only'); assert.equal(c.embedding_default_selection!.selection.basis.kind, kind);
  assert.equal(c.embedding_mode, 'gpu');
  if (c.embedding_gpu_space !== DEFAULT_NOMIC_GPU_SPACE) { wrongSpaces.push(kind); continue; }
  const text = defaultSelectionStatusText(c.embedding_default_selection!, undefined, { mode: c.embedding_mode, modeSource: c.embedding_mode_source,
    modeKey: c.embedding_mode_key ?? undefined, gpuSpace: c.embedding_gpu_space });
  assert(text.includes('overridden by the explicit embedding_broker_execution_provider'));
  assert(text.includes(`effective space: ${DEFAULT_NOMIC_GPU_SPACE}`)); assert(!text.includes('Qwen3-8B'));
}
assert.deepEqual(wrongSpaces, [], `explicit GPU retains nomic when detection has no eligible GPU tier: ${wrongSpaces.join(', ')}`);
console.log(JSON.stringify({ explicitGpu: 'PASS', worlds: 2 }));
