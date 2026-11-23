/** CP-stm-097 B T-PLAN-1..5: setup options, outcomes and the recommendation. T-PLAN-2 checks parity with the real
 * configuration resolution (resolveConfig over sams.json files and detection records on disk). */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPlan, optionForSelection, simulateSelection, type EmbeddingConfigLayers, type PlanMachine } from '../../../src/embedding/setup/plan.js';
import { setupOptions, type SetupOptionId } from '../../../src/embedding/setup/catalog.js';
import type { NvidiaCard } from '../../../src/embedding/setup/probe.js';
import { parseNvidiaSmi } from '../../../src/embedding/setup/probe.js';
import { GPU_DETECTION_SCHEMA, readDefaultSelectionFacts, type DefaultSelectionFacts, type DetectedGpuDevice } from '../../../src/embedding/default-selection.js';
import { windowsBootId, windowsMachineId } from '../../../src/embedding/gpu-identity.js';
import { gpuTimingBuild, gpuTimingFile, makeGpuTimingRecord } from '../../../src/embedding/gpu-timing.js';
import { LLAMA_CPP_BUILD, QWEN3_8B_GGUF } from '../../../src/core/model-artifact-data.js';
import { resolveConfig } from '../../../src/plugin/config.js';
import { BINDING_ADMISSIONS } from '../../../src/embedding/broker/binding-admissions.js';

const MACHINE = 'a'.repeat(32), BOOT = '11111111-2222-4333-8444-555555555555';
const card = (totalMiB: number, computeCapability = 12.0, driver = '610.88'): NvidiaCard[] =>
  [{ index: 0, name: 'NVIDIA GeForce RTX 5060 Ti', totalMiB, driver, driverMajor: Number(driver.split('.')[0]), computeCapability }];
function facts(platform: 'win32' | 'linux', cuda?: DetectedGpuDevice[], vulkan?: DetectedGpuDevice[], bootId = BOOT): DefaultSelectionFacts {
  const record = (devices: DetectedGpuDevice[]) => ({ state: 'ok' as const, value: { schema: GPU_DETECTION_SCHEMA as typeof GPU_DETECTION_SCHEMA, machineId: MACHINE,
    devices, measuredAtMs: 1, measuredBootId: bootId, measuredBuild: `${LLAMA_CPP_BUILD.tag}-${LLAMA_CPP_BUILD.commit}` } });
  return { platform, recordPath: 'R/gpu-detection.json', machineId: MACHINE, bootId: BOOT,
    record: cuda ? record(cuda) : { state: 'no_measurement' }, lastCheck: null,
    ...(platform === 'win32' ? { vulkanRecordPath: 'R/gpu-detection-vulkan.json', vulkanRecord: vulkan ? record(vulkan) : { state: 'no_measurement' as const }, vulkanLastCheck: null } : {}),
    timings: [] };
}
const cudaDevice = (totalMiB: number): DetectedGpuDevice => ({ backend: 'CUDA', index: 0, name: 'NVIDIA GeForce RTX 5060 Ti', vendor: 'NVIDIA', deviceType: 'discrete', totalMiB });
const vulkanDevice = (totalMiB: number, deviceType: 'discrete' | 'integrated' = 'discrete', name = 'AMD Radeon RX 7800 XT'): DetectedGpuDevice =>
  ({ backend: 'Vulkan', index: 0, name, vendor: 'AMD', deviceType, totalMiB });
function machine(over: Partial<PlanMachine> = {}): PlanMachine {
  const platform = over.platform ?? 'win32';
  return { platform, arch: 'x64', modelsRoot: 'M', runtimeRoot: 'R', nvidia: null, facts: facts(platform as 'win32'), installed: new Map(),
    staged: new Map(), freeBytes: 1e12, nowMs: 1, ...(platform === 'linux' ? { linux: { glibc: 2.39, systemConfig: 'absent', wsl: false } } : {}), ...over };
}
const layers = (over: Partial<EmbeddingConfigLayers> = {}): EmbeddingConfigLayers =>
  ({ global: {}, custom: null, project: null, brokerEnabled: true, platform: over.platform ?? 'win32', globalPath: 'G/sams.json', customPath: null, ...over });
const option = (plan: ReturnType<typeof buildPlan>, id: SetupOptionId) => plan.options.find(o => o.id === id)!;

describe('T-PLAN-1 floors and capacities', () => {
  test('nvidia-smi parsing: the documented query line, and anything else is not read', () => {
    expect(parseNvidiaSmi('0, NVIDIA GeForce RTX 5060 Ti, 16311, 610.88, 12.0\n')).toEqual([{ index: 0, name: 'NVIDIA GeForce RTX 5060 Ti',
      totalMiB: 16311, driver: '610.88', driverMajor: 610, computeCapability: 12 }]);
    expect(parseNvidiaSmi('')).toBeNull();
    expect(parseNvidiaSmi('No devices were found')).toBeNull();
    expect(parseNvidiaSmi('0, X, [N/A], 610.88, 12.0')).toBeNull();
  });
  for (const [mib, tier] of [[16311, '8b'], [12288, '8b'], [8188, '4b'], [6144, '0.6b']] as const) {
    test(`Windows ${mib} MiB recommends qwen3-${tier}-cuda`, () => {
      const plan = buildPlan(machine({ nvidia: card(mib) }), layers());
      expect(plan.recommendation).toBe(`qwen3-${tier}-cuda`);
      expect(option(plan, `qwen3-${tier}-cuda`).outcome).toBe('runs_by_default');
    });
  }
  test('Windows 4,096 MiB: no Qwen tier fits; SAMS keeps nomic on the GPU, as the code selects', () => {
    const plan = buildPlan(machine({ nvidia: card(4096) }), layers());
    for (const tier of ['8b', '4b', '0.6b']) expect(option(plan, `qwen3-${tier}-cuda` as SetupOptionId).unavailable).toMatch(/needs/);
    expect(plan.recommendation).toBe('nomic-gpu');
  });
  test('with a CUDA0 record the floors apply only to the uniquely matching nvidia-smi card (R2-03)', () => {
    const rtx4070 = (name: string): DetectedGpuDevice => ({ backend: 'CUDA', index: 0, name, vendor: 'NVIDIA', deviceType: 'discrete', totalMiB: 12282 });
    const two = (name4070: string): NvidiaCard[] => [
      { index: 0, name: 'NVIDIA GeForce GTX 1080', totalMiB: 8192, driver: '610.88', driverMajor: 610, computeCapability: 6.1 },
      { index: 1, name: name4070, totalMiB: 12282, driver: '610.88', driverMajor: 610, computeCapability: 8.9 }];
    const outcome = (cuda0Name: string, smiName: string) =>
      option(buildPlan(machine({ nvidia: two(smiName), facts: facts('win32', [rtx4070(cuda0Name)]) }), layers()), 'qwen3-8b-cuda');
    expect(outcome('NVIDIA GeForce RTX 4070', 'NVIDIA GeForce RTX 4070').outcome).toBe('runs_by_default'); // exact match
    expect(outcome('NVIDIA GeForce RTX 4070', 'GeForce RTX 4070').outcome).toBe('runs_by_default');        // normalized match
    expect(outcome('NVIDIA GeForce RTX 4070 Laptop GPU', 'NVIDIA GeForce RTX 4070').unavailable).toBeUndefined(); // unmatched: detection decides
    // A genuinely matched card below the floor stays unavailable.
    expect(option(buildPlan(machine({ nvidia: two('NVIDIA GeForce RTX 4070'), facts: facts('win32', [{ ...rtx4070('NVIDIA GeForce GTX 1080'), totalMiB: 8192 }]) }), layers()),
      'qwen3-0.6b-cuda').unavailable).toMatch(/^cuda_architecture/);
  });
  test('a partial engine is priced as the job reassembles it: all archives plus every regular member once (R2-02)', async () => {
    const { setupOption, engineRegularBytes, sumBytes } = await import('../../../src/embedding/setup/catalog.js');
    const linux = setupOption('qwen3-8b-cuda', 'linux', 'x64')!;
    const files = [...linux.engine!.files, ...linux.models.map(s => s.artifact)].map(f => ({ path: f.path, state: f.path.endsWith('/libcudart.so.13.4.2') || f.path.endsWith('/libcudart.so.13') ? 'missing' as const : 'present' as const }));
    const missing = linux.engine!.files.find(f => f.path.endsWith('/libcudart.so.13.4.2')) ?? linux.engine!.files.find(f => f.path.includes('libcudart'))!;
    const planned = option(buildPlan(machine({ platform: 'linux', nvidia: card(16311), facts: facts('linux', [cudaDevice(16311)]),
      installed: new Map([['qwen3-8b-cuda', { state: 'incomplete', files, missingBytes: missing.bytes }]]) as PlanMachine['installed'] }), layers({ platform: 'linux' })), 'qwen3-8b-cuda');
    expect(planned.requiredFreeBytes).toBe(sumBytes(linux.engine!.archives.map(s => s.artifact)) + engineRegularBytes(linux.engine!) + 1024 ** 3);
    expect(planned.diskBytes).toBeLessThan(engineRegularBytes(linux.engine!)); // final growth is only the missing member
  });
  test('a missing Linux alias adds no bytes but its rebuild still needs the engine phase; reclaimable staging counts as free (delta audit, R2-02)', async () => {
    const { setupOption, engineRegularBytes, sumBytes, LINUX_LINK_TARGETS } = await import('../../../src/embedding/setup/catalog.js');
    const linux = setupOption('qwen3-8b-cuda', 'linux', 'x64')!;
    const alias = linux.engine!.files.find(f => LINUX_LINK_TARGETS.has(f.path.split('/').at(-1)!))!;
    const files = [...linux.engine!.files, ...linux.models.map(s => s.artifact)].map(f => ({ path: f.path, state: f === alias ? 'missing' as const : 'present' as const }));
    const installed = new Map([['qwen3-8b-cuda', { state: 'incomplete', files, missingBytes: 0 }]]) as PlanMachine['installed'];
    const base = { platform: 'linux', nvidia: card(16311), facts: facts('linux', [cudaDevice(16311)]), installed } as const;
    const full = sumBytes(linux.engine!.archives.map(s => s.artifact)) + engineRegularBytes(linux.engine!);
    const planned = option(buildPlan(machine(base), layers({ platform: 'linux' })), 'qwen3-8b-cuda');
    expect(planned.diskBytes).toBe(0);
    expect(planned.requiredFreeBytes).toBe(full + 1024 ** 3);
    const reclaimed = option(buildPlan(machine({ ...base, staged: new Map([['qwen3-8b-cuda:reclaim', 300_000_000]]) }), layers({ platform: 'linux' })), 'qwen3-8b-cuda');
    expect(reclaimed.requiredFreeBytes).toBe(full - 300_000_000 + 1024 ** 3);
    // When the model phase is the peak, the cleared staging is free there too (final delta audit, R2-02).
    const gguf = linux.models[0]!.artifact;
    const withModel = files.map(f => f.path === gguf.path ? { ...f, state: 'missing' as const } : f);
    const both = new Map([['qwen3-8b-cuda', { state: 'incomplete', files: withModel, missingBytes: gguf.bytes }]]) as PlanMachine['installed'];
    const peak = option(buildPlan(machine({ ...base, installed: both, staged: new Map([['qwen3-8b-cuda:reclaim', 300_000_000]]) }), layers({ platform: 'linux' })), 'qwen3-8b-cuda');
    expect(gguf.bytes).toBeGreaterThan(full);
    expect(peak.requiredFreeBytes).toBe(gguf.bytes - 300_000_000 + 1024 ** 3);
  });
  test('only kept bytes earn credit: a completed file at exactly its pin, a partial no larger than it (delta audit, R2-02)', async () => {
    const { stagedCredit } = await import('../../../src/embedding/setup/catalog.js');
    expect(stagedCredit(100, 100, null, false)).toBe(100);
    expect(stagedCredit(100, 99, null, true)).toBe(0);   // an undersized completed copy is copied again
    expect(stagedCredit(100, 101, null, false)).toBe(0);
    expect(stagedCredit(100, null, 40, false)).toBe(40);
    expect(stagedCredit(100, null, 140, false)).toBe(0); // fetch restarts an oversized partial
    expect(stagedCredit(100, null, 40, true)).toBe(0);
  });
  test('compute capability 6.1 and driver 575 make CUDA unavailable', () => {
    expect(option(buildPlan(machine({ nvidia: card(16311, 6.1) }), layers()), 'qwen3-8b-cuda').unavailable).toMatch(/^cuda_architecture/);
    expect(option(buildPlan(machine({ nvidia: card(16311, 12.0, '575.10') }), layers()), 'qwen3-8b-cuda').unavailable).toMatch(/^driver_too_old/);
    expect(buildPlan(machine({ nvidia: card(16311, 6.1) }), layers()).recommendation).toBe('nomic-gpu');
  });
  test('capability 7.5 with driver 590 is offered with the R615 recommendation; 12.0 with 590 is not told to update', () => {
    const ptx = option(buildPlan(machine({ nvidia: card(16311, 7.5, '590.10') }), layers()), 'qwen3-8b-cuda');
    expect(ptx.unavailable).toBeUndefined();
    expect(ptx.notes.join(' ')).toMatch(/R615/);
    expect(option(buildPlan(machine({ nvidia: card(16311, 12.0, '590.10') }), layers()), 'qwen3-8b-cuda').notes.join(' ')).not.toMatch(/R615/);
  });
  test('Linux 10,240 MiB → 8B; 8,192 → what the code admits (a smaller CUDA tier, else processor); glibc 2.35 → unavailable', () => {
    const l = layers({ platform: 'linux' });
    const big = buildPlan(machine({ platform: 'linux', nvidia: card(10240) }), l);
    expect(big.recommendation).toBe('qwen3-8b-cuda');
    const small = buildPlan(machine({ platform: 'linux', nvidia: card(8192) }), l);
    expect(option(small, 'qwen3-8b-cuda').unavailable).toMatch(/needs/);
    // Holds whether or not the Linux binding admits the smaller tiers (CP-stm-097 v0.4.1; item B of the release plan).
    const smaller = small.options.filter(o => o.option.kind === 'qwen' && o.id !== 'qwen3-8b-cuda');
    if (!smaller.length) expect(small.recommendation).toBe('nomic-cpu');
    else expect(small.recommendation === 'nomic-cpu' || smaller.some(o => o.id === small.recommendation && o.outcome === 'runs_by_default')).toBe(true);
    const old = buildPlan(machine({ platform: 'linux', nvidia: card(16311), linux: { glibc: 2.35, systemConfig: 'absent', wsl: false } }), l);
    expect(option(old, 'qwen3-8b-cuda').unavailable).toMatch(/^system_libraries/);
    const config = buildPlan(machine({ platform: 'linux', nvidia: card(16311), linux: { glibc: 2.39, systemConfig: 'present', wsl: false } }), l);
    expect(option(config, 'qwen3-8b-cuda').unavailable).toMatch(/^system_config/);
    // Linux x64 offers exactly the CUDA tiers the Linux binding admits, plus processor mode; no Vulkan or nomic GPU.
    const admitted = (['8b', '4b', '0.6b'] as const).filter(tier => BINDING_ADMISSIONS.some(row => row.binding === 'llamacpp-cuda-linux/q8_0'
      && row.label === `Qwen3-Embedding-${tier === '0.6b' ? '0.6B' : tier.toUpperCase()}/q8_0/tq1`)).map(tier => `qwen3-${tier}-cuda` as SetupOptionId);
    expect(admitted).toContain('qwen3-8b-cuda');
    expect(setupOptions('linux', 'x64').map(o => o.id)).toEqual([...admitted, 'nomic-cpu']);
  });
  test('Windows arm64 → nomic only; Linux arm64 and macOS → no options', () => {
    expect(setupOptions('win32', 'arm64').map(o => o.id)).toEqual(['nomic-gpu', 'nomic-cpu']);
    expect(setupOptions('linux', 'arm64')).toEqual([]);
    expect(setupOptions('darwin', 'arm64')).toEqual([]);
    const mac = buildPlan(machine({ platform: 'darwin', facts: undefined }), layers({ platform: 'darwin' }));
    expect(mac.options).toEqual([]);
    expect(mac.why).toMatch(/unavailable on this platform/);
  });
});

describe('T-PLAN-3 keys, overrides and blocked options', () => {
  test('an explicit computer space holds; another tier names the exact key, value and file', () => {
    const l = layers({ global: { embedding_gpu_space: 'Qwen3-Embedding-8B/q8_0/tq1' } });
    const plan = buildPlan(machine({ nvidia: card(16311), facts: facts('win32', [cudaDevice(16310)]) }), l);
    expect(option(plan, 'qwen3-8b-cuda').outcome).toBe('runs_by_default');
    const small = option(plan, 'qwen3-0.6b-cuda');
    expect(small.outcome).toBe('runs_after_edits');
    expect(small.edits).toEqual([{ file: 'G/sams.json', key: 'embedding_gpu_space', value: 'Qwen3-Embedding-0.6B/q8_0/tq1' }]);
    expect(plan.notes.join(' ')).toMatch(/embedding_gpu_space is set .* G\/sams\.json/);
  });
  test('a Qwen choice under an explicit processor mode names the override to remove', () => {
    const plan = buildPlan(machine({ nvidia: card(16311) }), layers({ global: { embedding_broker_execution_provider: 'cpu' } }));
    expect(option(plan, 'nomic-cpu').outcome).toBe('runs_by_default');
    const qwen = option(plan, 'qwen3-8b-cuda');
    expect(qwen.outcome).toBe('runs_after_edits');
    expect(qwen.edits).toEqual([{ file: 'G/sams.json', key: 'embedding_broker_execution_provider' }]);
  });
  test('explicit nomic-gpu on a Qwen-default Windows computer runs after its key change', () => {
    const plan = buildPlan(machine({ nvidia: card(16311), facts: facts('win32', [cudaDevice(16310)]) }), layers());
    const nomic = option(plan, 'nomic-gpu');
    expect(nomic.outcome).toBe('runs_after_edits');
    expect(nomic.edits).toEqual([{ file: 'G/sams.json', key: 'embedding_gpu_space', value: 'nomic-embed-text-v1.5/fp16/tp1' }]);
  });
  test('a current-boot CUDA0 record shows vulkan-measure blocked; an older one makes it unavailable', () => {
    expect(option(buildPlan(machine({ facts: facts('win32', [cudaDevice(16310)]) }), layers()), 'vulkan-measure').blocked).toMatch(/current-boot CUDA0/);
    expect(option(buildPlan(machine({ facts: facts('win32', [cudaDevice(16310)], undefined, '99999999-2222-4333-8444-555555555555') }), layers()),
      'vulkan-measure').unavailable).toMatch(/makes the backend CUDA/);
  });
  test('a broker-disabled home blocks every option', () => {
    const plan = buildPlan(machine({ nvidia: card(16311) }), layers({ brokerEnabled: false }));
    for (const o of plan.options.filter(o => !o.unavailable)) expect(o.outcome).toBe('blocked');
    expect(plan.recommendation).toBeNull();
  });
  test('the CLI (no layers) reports provision-only outcomes', () => {
    const plan = buildPlan(machine({ nvidia: card(16311) }), null);
    for (const o of plan.options.filter(o => !o.unavailable)) expect(o.outcome).toBe('provision_only');
    expect(plan.current).toBeNull();
  });
});

describe('T-PLAN-4 nvidia-smi absent', () => {
  test('CUDA options are measurement-pending; Windows without NVIDIA recommends vulkan-measure with nomic-gpu beside it', () => {
    const plan = buildPlan(machine(), layers());
    expect(option(plan, 'qwen3-8b-cuda').outcome).toBe('measurement_pending');
    expect(option(plan, 'qwen3-8b-vulkan').outcome).toBe('measurement_pending');
    expect(plan.recommendation).toBe('vulkan-measure');
    expect(plan.alternative).toBe('nomic-gpu');
  });
  test('a measured discrete AMD card offers Vulkan tiers and makes CUDA unavailable; integrated-only resolves processor mode', () => {
    const amd = buildPlan(machine({ facts: facts('win32', undefined, [vulkanDevice(16368)]) }), layers());
    expect(amd.recommendation).toBe('qwen3-8b-vulkan');
    expect(option(amd, 'qwen3-8b-cuda').unavailable).toMatch(/no NVIDIA card/);
    const igpu = buildPlan(machine({ facts: facts('win32', undefined, [vulkanDevice(8192, 'integrated', 'AMD Radeon(TM) Graphics')]) }), layers());
    expect(option(igpu, 'qwen3-8b-vulkan').unavailable).toMatch(/integrated/);
    // The refusal names the failures it prevents, not only the rule.
    expect(option(igpu, 'qwen3-8b-vulkan').unavailable).toContain('Vulkan reports shared system memory as their memory, and the integrated GPU tested was slower than nomic on the processor');
    expect(igpu.recommendation).toBe('nomic-cpu');
  });
});

describe('T-PLAN-5 GPU-only policy', () => {
  test('no GPU option carries a processor set; nomic-cpu is recommended only where the code resolves processor mode', () => {
    for (const o of setupOptions('win32', 'x64').filter(o => o.id !== 'nomic-cpu')) {
      expect(o.models.some(s => s.artifact.path.endsWith('model_quantized.onnx'))).toBe(false);
    }
    for (const mib of [16311, 8188, 6144, 4096]) expect(buildPlan(machine({ nvidia: card(mib) }), layers()).recommendation).not.toBe('nomic-cpu');
    expect(option(buildPlan(machine({ nvidia: card(16311) }), layers()), 'nomic-cpu').notes.join(' ')).toMatch(/never a remedy/);
  });
  test('every Windows GPU option includes the nomic GPU set (D15)', () => {
    for (const o of setupOptions('win32', 'x64').filter(o => o.kind === 'qwen')) {
      expect(o.models.map(s => s.name).sort()).toEqual(expect.arrayContaining(['config.json', 'model_fp16.onnx', 'tokenizer.json', 'tokenizer_config.json']));
    }
  });
});

// T-PLAN-2: the simulation must equal what config.ts resolves from the same files, records and key changes.
const root = mkdtempSync(join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'cp097b-plan-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
describe.skipIf(process.platform !== 'win32')('T-PLAN-2 parity with config.ts (Windows)', () => {
  const machineId = windowsMachineId()!, bootId = windowsBootId()!;
  let n = 0;
  function scenario(config: Record<string, unknown> | null, records: { cuda?: DetectedGpuDevice[]; vulkan?: DetectedGpuDevice[]; boot?: string;
    unreadable?: boolean; slow8B?: boolean }) {
    const dir = join(root, String(n++)), xdg = join(dir, 'xdg'), runtime = join(dir, 'R'), project = join(dir, 'project');
    for (const d of [join(xdg, 'opencode'), runtime, project]) mkdirSync(d, { recursive: true });
    const globalPath = join(xdg, 'opencode', 'sams.json');
    if (config) writeFileSync(globalPath, JSON.stringify(config));
    const record = (devices: DetectedGpuDevice[]) => JSON.stringify({ schema: GPU_DETECTION_SCHEMA, machineId, devices, measuredAtMs: 1,
      measuredBootId: records.boot ?? bootId, measuredBuild: `${LLAMA_CPP_BUILD.tag}-${LLAMA_CPP_BUILD.commit}` });
    if (records.unreadable) writeFileSync(join(runtime, 'gpu-detection.json'), '{not json');
    else if (records.cuda) writeFileSync(join(runtime, 'gpu-detection.json'), record(records.cuda));
    if (records.vulkan) writeFileSync(join(runtime, 'gpu-detection-vulkan.json'), record(records.vulkan));
    if (records.slow8B && records.cuda) {
      writeFileSync(join(runtime, gpuTimingFile('CUDA', QWEN3_8B_GGUF.sha256)), JSON.stringify(makeGpuTimingRecord({ backend: 'CUDA',
        binding: 'llamacpp-cuda/q8_0', modelManifest: QWEN3_8B_GGUF.sha256, deviceName: records.cuda[0]!.name!, totalMiB: records.cuda[0]!.totalMiB,
        build: gpuTimingBuild('win32', 'CUDA')!, machineId }, { queryMs: 1e6, documentMs: 1e6 })));
    }
    const environment = { XDG_CONFIG_HOME: xdg, SAMS_BROKER_RUNTIME_DIR: runtime, LOCALAPPDATA: join(dir, 'local') } as NodeJS.ProcessEnv;
    const resolve = () => {
      const out: { value?: EmbeddingConfigLayers } = {};
      const config = resolveConfig(project, environment, { persist: false, sources: [], ignoredKeys: [], embeddingLayers: out });
      return { config, layers: out.value! };
    };
    return { globalPath, environment, runtime, resolve };
  }
  const resolvedOption = (config: ReturnType<typeof resolveConfig>) => optionForSelection({ mode: config.embedding_mode!,
    gpuSpace: config.embedding_gpu_space, provider: config.embedding_default_selection?.selection.launchSelection?.provider }, 'win32');
  const cases: [string, Record<string, unknown> | null, Parameters<typeof scenario>[1]][] = [
    ['no configuration, current CUDA0 16 GB', null, { cuda: [cudaDevice(16310)] }],
    ['a sticky too-slow 8B verdict', null, { cuda: [cudaDevice(16310)], slow8B: true }],
    ['CUDA and Vulkan devices', null, { cuda: [cudaDevice(16310)], vulkan: [vulkanDevice(16368)] }],
    ['explicit processor mode', { embedding_broker_execution_provider: 'cpu' }, { cuda: [cudaDevice(16310)] }],
    ['explicit 0.6B space', { embedding_gpu_space: 'Qwen3-Embedding-0.6B/q8_0/tq1' }, { cuda: [cudaDevice(16310)] }],
    ['an unreadable record', null, { unreadable: true }],
    ['a stale previous-boot record', null, { cuda: [cudaDevice(16310)], boot: '99999999-2222-4333-8444-555555555555' }],
    ['a Vulkan-only discrete card', null, { vulkan: [vulkanDevice(16368)] }],
  ];
  for (const [name, config, records] of cases) {
    test(name, () => {
      const s = scenario(config, records);
      const { config: resolved, layers: l } = s.resolve();
      const real = readDefaultSelectionFacts('win32', { environment: s.environment, runtimeRoot: s.runtime });
      expect(simulateSelection(l, real).option).toBe(resolvedOption(resolved));
      // Each runs-after-edits option, with its edits written to the file, resolves to that option.
      const plan = buildPlan(machine({ facts: real }), l);
      for (const o of plan.options.filter(o => o.outcome === 'runs_after_edits')) {
        const current = config ? { ...config } : {};
        for (const e of o.edits) { expect(e.file).toBe(s.globalPath); if (e.value === undefined) delete current[e.key]; else current[e.key] = e.value; }
        writeFileSync(s.globalPath, JSON.stringify(current));
        expect(resolvedOption(s.resolve().config)).toBe(o.id);
        if (config) writeFileSync(s.globalPath, JSON.stringify(config)); else rmSync(s.globalPath);
      }
    });
  }
});
