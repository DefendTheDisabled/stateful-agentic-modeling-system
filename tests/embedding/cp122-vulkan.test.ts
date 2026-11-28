/** T3/T5/T8: pinned data, parsers and the actual two writers with injected model-free probes. */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { LLAMA_CPP_ARCHIVE_VULKAN, LLAMA_CPP_FILES_VULKAN, llamaRuntimeArtifacts, llamaModelBundleArtifacts,
  llamaServerExecutable, modelArtifactReceiptPath, QWEN3_8B_GGUF, QWEN3_4B_GGUF } from '../../src/core/model-artifacts.js';
import { vulkanListedDevices } from '../../src/embedding/gpu-device-list.js';
import { measureCudaGpu, measureVulkanGpu } from '../../src/embedding/gpu-detection.js';
import { GPU_DETECTION_RECORD_FILE, GPU_DETECTION_VULKAN_RECORD_FILE, readDefaultSelectionFacts } from '../../src/embedding/default-selection.js';
import { windowsMachineId } from '../../src/embedding/gpu-identity.js';
import { buildLlamaComparedCore, isLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { llamaServerArguments, requireLlamaDevice, ServerOutput } from '../../src/embedding/broker/llama-native.js';
import { QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE, spaceFromAttribution, llamaSpace, storeVector, getEligibleVector } from '../../src/embedding/vector-space.js';
import { vectorFamily } from '../../src/embedding/vector-family.js';
import { spaceFromAttribution as oldResolve } from '../fixtures/cp122-old-resolver.js';
import { LLAMA_MODELS, llamaModelEnabled } from '../../src/embedding/llama-models.js';
import { spaceBrokerPrecondition } from '../../src/embedding/broker/space-broker.js';
import { GpuStderrClassifier } from '../../src/embedding/broker/gpu-incidents.js';
import { defaultSelectionStatusText, insufficientGpuMemoryText } from '../../src/embedding/visibility.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';
import { migratedDb, arrange, addEntry } from '../fixtures/cp108-families.js';

const capture = readFileSync(new URL('../fixtures/cp122-vulkan-devices.txt', import.meta.url), 'utf8');
const row = (index: number, name: string, vendor: string, uma: 0 | 1, total = 16311) =>
  `ggml_vulkan: ${index} = ${name} (${vendor}) | uma: ${uma} | fp16: 1\nVulkan${index}: ${name} (${total} MiB, 12000 MiB free)\n`;
test('P1 Vulkan ZIP-derived closure is distinct and complete, common bytes reused without touching CUDA pins', () => {
  expect(LLAMA_CPP_ARCHIVE_VULKAN).toMatchObject({ bytes: 36868130, sha256: '92fd55324c0e9f3660a5b0a7e9a98941e749b7172d50520b9b190c8e297c5c3a' });
  expect(LLAMA_CPP_FILES_VULKAN).toHaveLength(53);
  expect(LLAMA_CPP_FILES_VULKAN.reduce((sum, file) => sum + file.bytes, 0)).toBe(103660317);
  // Independently derived by cp122-pin-vulkan.py from the immutable ZIP, not from this TS table.
  const manifest = LLAMA_CPP_FILES_VULKAN.map(file => [file.path.split('/').at(-1)!, file.bytes, file.sha256] as const)
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const digest = (rows: unknown) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const expected = '7e3caf03a1d8bbf53baeb587a8857bba4ff065be276089280cc12135063bbcfe';
  expect(digest(manifest)).toBe(expected);
  expect(digest(manifest.map((file, i) => i === 0 ? [file[0], file[1], '0'.repeat(64)] : file))).not.toBe(expected);
  expect(LLAMA_CPP_FILES_VULKAN.some(file => /cublas|cudart|ggml-cuda/.test(file.path))).toBe(false);
  expect(llamaRuntimeArtifacts('win32', 'llamacpp-vulkan').some(file => file.path.endsWith('/llama-bench.exe'))).toBe(true);
  expect(llamaServerExecutable('M', 'win32', 'llamacpp-vulkan')).toBe(join('M', 'llama.cpp/b11811-win-vulkan-x64/llama-server.exe'));
  expect(() => llamaRuntimeArtifacts('linux', 'llamacpp-vulkan')).toThrow();
  for (const model of Object.values(LLAMA_MODELS)) {
    expect(llamaModelBundleArtifacts(model.artifact.sha256, 'win32', 'llamacpp-vulkan')[0]).toEqual(model.artifact);
    expect(modelArtifactReceiptPath('M', model.artifact.sha256, 'llamacpp-vulkan')).not.toBe(modelArtifactReceiptPath('M', model.artifact.sha256));
    const attribution = { ...QWEN3_8B_ATTRIBUTION, binding: 'llamacpp-vulkan/q8_0', modelArtifactManifest: model.artifact.sha256,
      tokenizerArtifactManifest: model.artifact.sha256 };
    expect(oldResolve(attribution)).toBeNull(); expect(spaceFromAttribution(attribution)).toEqual(llamaSpace(model));
  }
});
test('T3 actual AMD capture, AMD/Intel/NVIDIA metadata and uma:0 means unknown; malformed listings fail closed', () => {
  expect(vulkanListedDevices(capture)).toEqual([{ backend: 'Vulkan', index: 0, name: 'AMD Radeon(TM) Graphics',
    vendor: 'AMD proprietary driver', deviceType: 'integrated', totalMiB: 33474 }]);
  const cards = row(0, 'AMD RX', 'AMD proprietary driver', 0) + row(2, 'Intel Arc (TM)', 'Intel driver', 0) + row(3, 'NVIDIA RTX', 'NVIDIA driver', 0);
  expect(vulkanListedDevices(cards)?.map(device => device.deviceType)).toEqual([null, null, null]);
  expect(vulkanListedDevices('ggml_vulkan: No devices found.\nAvailable devices:\n')).toEqual([]);
  for (const text of ['', 'Available devices:\n', 'load_backend: failed to load ggml-vulkan.dll\nAvailable devices:\n',
    'ggml_vulkan: Error: Vulkan 1.2 required.\nAvailable devices:\n',
    'Vulkan0: GPU (16311 MiB, 12000 MiB free)', cards + row(0, 'AMD RX', 'AMD driver', 0),
    cards.replace('uma: 0', 'uma: 2'), cards.replace('16311 MiB', '99999999999999999999 MiB'),
    cards.replace('AMD RX (AMD proprietary', 'Other GPU (AMD proprietary'), row(1, 'x'.repeat(257), 'AMD', 0)]) expect(vulkanListedDevices(text)).toBeNull();
});
test('T5 actual state-family Vulkan store is CUDA-space readable; all three consumer families admit the producer, wrong model refuses', () => {
  const db = migratedDb(), text = 'Public cross-backend vector fixture.', vector = new Float32Array(1024); vector[0] = 1;
  try {
    const state = arrange(db, 'state', 'active');
    for (const set of [state, arrange(db, 'files', 'active'), arrange(db, 'sessions', 'active')])
      expect(vectorFamily(set.lead)!.allowedBindings).toContain('llamacpp-vulkan/q8_0');
    const id = addEntry(db, text), attribution = { ...QWEN3_8B_ATTRIBUTION, binding: 'llamacpp-vulkan/q8_0' };
    expect(storeVector(db, { table: state.lead, rowid: id, sourceText: text, vector, attribution, path: 'batch', mode: 'gpu' })).toEqual({ stored: true });
    expect(getEligibleVector(db, state.lead, id, QWEN3_8B_SPACE, 'gpu')).toEqual(vector);
    expect(storeVector(db, { table: state.lead, rowid: id, sourceText: text, vector,
      attribution: { ...attribution, modelArtifactManifest: QWEN3_4B_GGUF.sha256, tokenizerArtifactManifest: QWEN3_4B_GGUF.sha256 },
      path: 'batch', mode: 'gpu' }).stored).toBe(false);
  } finally { db.close(); }
});
test('Vulkan runtime faults use the closed GPU causes, across byte boundaries; ordinary memory text is not OOM', () => {
  for (const [text, cause] of [['VK_ERROR_OUT_OF_DEVICE_MEMORY', 'gpu_out_of_memory'], ['VK_ERROR_OUT_OF_HOST_MEMORY', 'gpu_out_of_memory'],
    ['ErrorOutOfDeviceMemory', 'gpu_out_of_memory'], ['VK_ERROR_DEVICE_LOST', 'device_removed'], ['ErrorDeviceLost', 'device_removed'],
    ['Vulkan initialization failed', 'other_gpu_runtime'], ['public memory accounting note', 'none']] as const) {
    const classifier = new GpuStderrClassifier('llamacpp-vulkan'), raw = Buffer.from(text!);
    for (let i = 0; i < raw.length; i += 3) classifier.feed(raw.subarray(i, i + 3));
    expect(classifier.snapshot().cause).toBe(cause!); expect(classifier.retainedBytes).toBeLessThanOrEqual(256);
  }
});
test('T6 Vulkan profile/device/name/free/offload guards, nonzero index and real startup id suffix; Linux remains refused', () => {
  const selection = { provider: 'llamacpp-vulkan' as const, modelManifest: QWEN3_8B_GGUF.sha256, deviceIndex: 3, deviceName: 'AMD Radeon(TM) Graphics' };
  const profile = buildLlamaComparedCore(1, 'win32', selection);
  expect(isLlamaComparedCore(profile, 'win32')).toBe(true); expect(isLlamaComparedCore({ ...profile, backend: 'cuda' }, 'win32')).toBe(false);
  expect(llamaServerArguments('model', 'alias', 42, profile, selection)).toContain('Vulkan3');
  expect(requireLlamaDevice(row(3, selection.deviceName, 'AMD', 0, 33474), selection)).toBe(33474);
  expect(() => requireLlamaDevice(row(0, selection.deviceName, 'AMD', 0, 33474), selection)).toThrow();
  expect(() => requireLlamaDevice(row(3, 'Other GPU', 'AMD', 0, 33474), selection)).toThrow();
  for (const provider of ['llamacpp-cuda', 'llamacpp-vulkan'] as const) {
    const selected = { ...selection, provider }, name = provider === 'llamacpp-vulkan' ? 'Vulkan' : 'CUDA';
    const raw = Buffer.from(`cmn common_param: - ${name}3 : ${selected.deviceName} (33474 MiB, 31800 MiB free)\n`
      + `using device ${name}3 (${selected.deviceName}) (unknown id) - 31800 MiB free\noffloaded 33/33 layers to GPU\n`);
    for (const n of [7, raw.length]) {
      const output = new ServerOutput(1, 'win32', selection.modelManifest, selected);
      for (let i = 0; i < raw.length; i += n) output.feed(raw.subarray(i, i + n));
      expect(output.selectedDevice).toBe(true); expect(output.totalMiB).toBe(33474); expect(output.freeMemoryCheck).toBe('passed'); expect(output.fullOffload).toBe(true);
    }
    const wrong = new ServerOutput(1, 'win32', selection.modelManifest, { ...selected, deviceName: 'Other GPU' }); wrong.feed(raw);
    expect(wrong.selectedDevice).toBe(false); expect(wrong.totalMiB).toBeNull();
    const low = new ServerOutput(1, 'win32', selection.modelManifest, selected);
    expect(() => low.feed(Buffer.from(raw.toString().replace('31800 MiB free', '1 MiB free')))).toThrow();
  }
  expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, { llamaSelection: selection }, { os: 'linux', arch: 'x64' })).toBe('space_unavailable_here');
});
test('enabled 4B calibration and OWL do not upgrade its provisional derived memory claim; status discloses it', () => {
  const model = LLAMA_MODELS[QWEN3_4B_GGUF.sha256]!;
  expect(model.memoryQualified).toBe(true); expect(model.memoryProvenance).toMatchObject({ kind: 'derived-provisional' });
  expect(model.memoryProvenance.source).toContain('4976'); expect(model.enabled).toBe(true);
  expect(model.memoryProvenance.source).toContain('p2-4B-memory-derivation.json');
  expect(model.memoryProvenance.source).toContain('not measured on CUDA');
  expect(model.calibration).not.toBeNull(); expect(model.owl).not.toBeNull(); expect(llamaModelEnabled(model)).toBe(true);
  const facts: any = { platform: 'win32', recordPath: 'public', machineId: '1'.repeat(32), bootId: null,
    record: { state: 'no_measurement' }, lastCheck: null };
  const snapshot: any = { facts, selection: { mode: 'gpu', gpuSpace: model.label, basis: { kind: 'detected_gpu', backend: 'Vulkan',
    totalMiB: 16311, needMiB: 8114, measuredAtMs: 1, tier: '4B', deviceIndex: 0, deviceName: 'public AMD' } } };
  expect(defaultSelectionStatusText(snapshot)).toContain('provisional derivation');
  if (process.platform === 'win32') expect(insufficientGpuMemoryText(model.friendlyName, 8000, 8114)).toContain('provisional derivation');
});
test('T8 actual CUDA and Vulkan writers interleave in either order; either failure preserves both prior successes', async () => {
  for (const order of [['CUDA', 'Vulkan'], ['Vulkan', 'CUDA']] as const) {
    const root = createIsolatedTestDir('cp122-two-writers-'), models = join(root, 'M'), runtime = join(root, 'R'); mkdirSync(models); makeRuntimeFolder(runtime); // SAMS-01: R as SAMS makes it
    const artifacts = ['llama-bench.exe', 'ggml-vulkan.dll'].map(path => {
      writeFileSync(join(models, path), path); return { path, bytes: Buffer.byteLength(path), sha256: createHash('sha256').update(path).digest('hex') };
    });
    const facts: any = { platform: 'win32', machineId: windowsMachineId('two-writers'), bootId: '11111111-1111-1111-1111-111111111111',
      recordPath: join(runtime, GPU_DETECTION_RECORD_FILE), vulkanRecordPath: join(runtime, GPU_DETECTION_VULKAN_RECORD_FILE),
      record: { state: 'no_measurement' }, vulkanRecord: { state: 'no_measurement' }, lastCheck: null };
    const base = { platform: 'win32' as const, modelsRoot: models, runtimeRoot: runtime, facts, artifacts, executable: join(models, 'llama-bench.exe') };
    const release: Record<string, () => void> = {}, entered: Record<string, boolean> = {}, calls: Record<string, Promise<unknown>> = {};
    for (const backend of order) calls[backend] = (backend === 'CUDA' ? measureCudaGpu : measureVulkanGpu)({ ...base, probe: async () => {
      entered[backend] = true; await new Promise<void>(done => { release[backend] = done; });
      return { exitCode: 0, overflow: false, timedOut: false, aborted: false,
        text: backend === 'CUDA' ? 'CUDA0: NVIDIA fixture (16311 MiB, 12000 MiB free)\n' : capture };
    } });
    for (let i = 0; !order.every(backend => entered[backend]) && i < 1000; i++) await Bun.sleep(1);
    expect(order.every(backend => entered[backend])).toBe(true);
    for (const backend of order) { release[backend]!(); expect(await calls[backend]).toMatchObject({ outcome: 'measured' }); }
    const before = [GPU_DETECTION_RECORD_FILE, GPU_DETECTION_VULKAN_RECORD_FILE].map(file => readFileSync(join(runtime, file), 'utf8'));
    // A later boot without a new CUDA success must still exercise Vulkan's failure/sticky paths (C2 skips it in this boot).
    const later = { ...base, facts: { ...facts, bootId: '22222222-2222-2222-2222-222222222222' } };
    for (const writer of [measureCudaGpu, measureVulkanGpu]) await writer({ ...later, force: true,
      probe: async () => ({ exitCode: 0, overflow: false, timedOut: false, aborted: false, text: 'Vulkan0: malformed' }) });
    // The actual loader can skip Vulkan silently yet let the CLI exit 0. That is not successful no-GPU evidence.
    for (const text of ['Available devices:\n', 'ggml_vulkan: Error: Vulkan 1.2 required.\nAvailable devices:\n'])
      expect(await measureVulkanGpu({ ...later, force: true, probe: async () => ({ exitCode: 0, overflow: false, timedOut: false, aborted: false, text }) }))
        .toMatchObject({ outcome: 'failed' });
    expect([GPU_DETECTION_RECORD_FILE, GPU_DETECTION_VULKAN_RECORD_FILE].map(file => readFileSync(join(runtime, file), 'utf8'))).toEqual(before);
    const current = readDefaultSelectionFacts('win32', { runtimeRoot: runtime, hostname: 'two-writers' })!;
    expect(current.record.state).toBe('ok'); expect(current.vulkanRecord?.state).toBe('ok');
    expect(await measureVulkanGpu({ ...later, force: true, probe: async () => ({ exitCode: 0, overflow: false, timedOut: false, aborted: false,
      text: 'ggml_vulkan: No devices found.\nAvailable devices:\n' }) })).toMatchObject({ outcome: 'measured' });
    expect(JSON.parse(readFileSync(join(runtime, GPU_DETECTION_VULKAN_RECORD_FILE), 'utf8')).devices).toEqual([]);
  }
});
