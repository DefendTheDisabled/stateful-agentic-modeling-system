/** Unit 5: model-free audit controls. Fake tiny files/probes, never a model/native process. */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { prepareModelArtifacts, verifyModelArtifactSubset, modelArtifactReceiptPath, QWEN3_06B_GGUF, QWEN3_8B_GGUF } from '../../src/core/model-artifacts.js';
import { measureCudaGpu, measureVulkanGpu, verifyGpuDetectionArtifacts } from '../../src/embedding/gpu-detection.js';
import { claimGpuProbe, GPU_PROBE_CLAIM_STALE_MS } from '../../src/embedding/gpu-detection-claim.js';
import { BINDING_ADMISSIONS } from '../../src/embedding/broker/binding-admissions.js';
import { GPU_DETECTION_SCHEMA, GPU_DETECTION_RECORD_FILE, GPU_DETECTION_VULKAN_RECORD_FILE, defaultEmbeddingSelection,
  readGpuDetectionRecord } from '../../src/embedding/default-selection.js';
import { GpuStderrClassifier } from '../../src/embedding/broker/gpu-incidents.js';
import { ServerOutput } from '../../src/embedding/broker/llama-native.js';
import { defaultSelectionStatusText } from '../../src/embedding/visibility.js';
import { NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE, labelFor } from '../../src/embedding/vector-space.js';
import { getStatus } from '../../src/read/status.js';
import { migratedDb } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';
const MACHINE = '1'.repeat(32), BOOT = '11111111-1111-1111-1111-111111111111', NEXT = '22222222-2222-2222-2222-222222222222';
const listed = (text = 'CUDA0: NVIDIA fixture (16311 MiB, 14000 MiB free)\n', extra = {}) => ({ exitCode: 0, text, overflow: false, timedOut: false, aborted: false, ...extra });
const vulkan = 'ggml_vulkan: 0 = AMD fixture (AMD driver) | uma: 0 | fp16: 1\nAvailable devices:\nVulkan0: AMD fixture (16311 MiB, 14000 MiB free)\n';
function rig() {
  const root = createIsolatedTestDir('cp122-audit-'), modelsRoot = join(root, 'M'), runtimeRoot = join(root, 'R'); mkdirSync(modelsRoot); makeRuntimeFolder(runtimeRoot); // SAMS-01: R as SAMS makes it
  const artifacts = ['server', 'backend'].map(path => { writeFileSync(join(modelsRoot, path), path); return { path, bytes: path.length, sha256: createHash('sha256').update(path).digest('hex') }; });
  const facts: any = { platform: 'win32', machineId: MACHINE, bootId: BOOT, recordPath: join(runtimeRoot, GPU_DETECTION_RECORD_FILE),
    record: { state: 'no_measurement' }, vulkanRecord: { state: 'no_measurement' }, lastCheck: null };
  return { root, modelsRoot, runtimeRoot, artifacts, facts, options: { platform: 'win32' as const, modelsRoot, runtimeRoot, artifacts, facts,
    executable: join(modelsRoot, 'server'), probe: async () => listed() } };
}
test('S1 only a 0.6B whole receipt: zero runtime rehash, tampering still caught; subset check writes nothing', async () => {
  const r = rig(), path = modelArtifactReceiptPath(r.modelsRoot, QWEN3_06B_GGUF.sha256); mkdirSync(dirname(path), { recursive: true });
  const model = { path: 'fake-gguf', bytes: 1, sha256: createHash('sha256').update('x').digest('hex') }; writeFileSync(join(r.modelsRoot, model.path), 'x');
  expect((await prepareModelArtifacts(r.modelsRoot, { artifacts: [...r.artifacts, model], receiptPath: path })).ok).toBe(true);
  const bytes = readFileSync(path, 'utf8');
  const verified = await verifyGpuDetectionArtifacts(r.modelsRoot, r.artifacts, 'llamacpp-cuda');
  expect(verified).toMatchObject({ ok: true, rehashed: 0 }); expect(readFileSync(path, 'utf8')).toBe(bytes);
  expect(await verifyGpuDetectionArtifacts(r.modelsRoot, r.artifacts, 'llamacpp-vulkan')).toMatchObject({ ok: true, rehashed: 2 }); // never borrow another provider's cache
  writeFileSync(join(r.modelsRoot, 'server'), 'WRONG!');
  expect(await verifyGpuDetectionArtifacts(r.modelsRoot, r.artifacts, 'llamacpp-cuda')).toMatchObject({ ok: false, reason: 'artifact_hash' });
  expect(readFileSync(path, 'utf8')).toBe(bytes);
  // Preserve the old nullish (not truthy) explicit-path semantics, even when the default cache would match.
  const c = rig(), defaultReceipt = modelArtifactReceiptPath(c.modelsRoot); mkdirSync(dirname(defaultReceipt), { recursive: true });
  expect((await prepareModelArtifacts(c.modelsRoot, { artifacts: c.artifacts, receiptPath: defaultReceipt })).ok).toBe(true);
  expect(await verifyModelArtifactSubset(c.modelsRoot, c.artifacts)).toMatchObject({ ok: true, rehashed: 0 });
  expect(await verifyModelArtifactSubset(c.modelsRoot, c.artifacts, { receiptPath: '' })).toMatchObject({ ok: true, rehashed: 2 });
});
test('C9 nomic samples are byte-identical to the 9ca4e24a classifier snapshots; Vulkan-only extensions stay scoped', () => {
  // Frozen outcomes from 9ca4e24a PATTERNS (before CP122's Vulkan alternatives).
  for (const [text, old] of [['Vulkan adapter enumeration note', 'none'], ['VK_ERROR_UNKNOWN', 'none'],
    ['VK_ERROR_OUT_OF_DEVICE_MEMORY', 'none'], ['ErrorDeviceLost', 'none'], ['WebGPU validation failed', 'other_gpu_runtime'],
    ['DXGI_ERROR_DEVICE_REMOVED', 'device_removed'], ['out of video memory', 'gpu_out_of_memory']] as const) {
    const nomic = new GpuStderrClassifier(), raw = Buffer.from(text);
    for (let i = 0; i < raw.length; i += 3) nomic.feed(raw.subarray(i, i + 3));
    expect(JSON.stringify(nomic.snapshot())).toBe(JSON.stringify({ cause: old, fatalClass: 'unknown' }));
  }
  const specific = new GpuStderrClassifier('llamacpp-vulkan'); specific.feed(Buffer.from('VK_ERROR_OUT_OF_DEVICE_MEMORY'));
  expect(specific.snapshot().cause).toBe('gpu_out_of_memory');
  const selection = { provider: 'llamacpp-vulkan' as const, modelManifest: QWEN3_8B_GGUF.sha256, deviceIndex: 0, deviceName: 'AMD fixture' };
  const native = new ServerOutput(1, 'win32', QWEN3_8B_GGUF.sha256, selection); native.feed(Buffer.from('VK_ERROR_DEVICE_LOST'));
  expect(native.classifier.snapshot().cause).toBe('device_removed');
  const cuda = new ServerOutput(1, 'win32'); cuda.feed(Buffer.from('VK_ERROR_DEVICE_LOST')); expect(cuda.classifier.snapshot().cause).toBe('none');
});
test('S2 real captured CUDA lines, PCI suffix and prefix-name control traverse ServerOutput', () => {
  const selection = { provider: 'llamacpp-cuda' as const, modelManifest: QWEN3_8B_GGUF.sha256, deviceIndex: 0, deviceName: 'NVIDIA GeForce RTX 5060 Ti' };
  const raw = Buffer.from('common_param:   - CUDA0   : NVIDIA GeForce RTX 5060 Ti (16310 MiB, 15172 MiB free)\n'
    + 'llama_prepare_model_devices: using device CUDA0 (NVIDIA GeForce RTX 5060 Ti) (0000:01:00.0) - 15172 MiB free\noffloaded 33/33 layers to GPU\n');
  for (const size of [1, 7, raw.length]) {
    const out = new ServerOutput(1, 'win32', selection.modelManifest, selection);
    for (let i = 0; i < raw.length; i += size) out.feed(raw.subarray(i, i + size));
    expect(out.selectedDevice).toBe(true); expect(out.totalMiB).toBe(16310); expect(out.freeMiB).toBe(15172); expect(out.freeMemoryCheck).toBe('passed'); expect(out.fullOffload).toBe(true);
  }
  const prefix = new ServerOutput(1, 'win32', selection.modelManifest, { ...selection, deviceName: 'NVIDIA GeForce RTX 5060' }); prefix.feed(raw);
  expect(prefix.selectedDevice).toBe(false); expect(prefix.totalMiB).toBeNull();
});
test('C1 Windows simultaneous starters share one live probe claim', async () => {
  for (const platform of ['win32'] as const) {
    const r = rig(); let probes = 0, release!: () => void;
    const options = { ...r.options, platform, systemConfigPath: join(r.root, 'absent-config'), probe: async () => { probes++; await new Promise<void>(r => { release = r; }); return listed(); } };
    const a = measureCudaGpu(options), b = measureCudaGpu(options);
    for (let i = 0; !release && i < 1000; i++) await Bun.sleep(1);
    expect(probes).toBe(1); await Bun.sleep(20); expect(probes).toBe(1); release();
    const outcomes = await Promise.all([a, b]); expect(outcomes.filter(r => r?.outcome === 'measured')).toHaveLength(1); expect(outcomes.filter(r => r === null)).toHaveLength(1);
    expect(await measureCudaGpu({ ...options, probe: async () => { throw new Error('completed boot must skip'); } })).toBeNull();
  }
});
test('R2-S1 a slightly future live claim is not stolen; beyond 5000 ms forward skew allows one successor', async () => {
  for (const ahead of [5, 4999, 5000, 5001]) {
    const r = rig(), winnerAt = 10_000;
    expect(await claimGpuProbe(r.runtimeRoot, 'CUDA', BOOT, MACHINE, () => false, false, winnerAt)).not.toBeNull();
    const contenders = await Promise.all([0, 1].map(() => claimGpuProbe(r.runtimeRoot, 'CUDA', BOOT, MACHINE,
      () => false, false, winnerAt - ahead)));
    expect(contenders.filter(Boolean)).toHaveLength(ahead <= 5000 ? 0 : 1);
  }
});
// Release item B (CP-122 D4) admits the Linux 4B and 0.6B, so the smallest enabled-and-admitted need is now 2,330 MiB.
test('R2-C3 Linux remembered capability uses enabled AND admitted tiers: below 2330 with absent files is ineligible', async () => {
  for (const totalMiB of [1024, 2329, 2330, 6274, 9836]) {
    const r = rig(); unlinkSync(join(r.modelsRoot, 'backend'));
    const facts = { ...r.facts, platform: 'linux', record: { state: 'ok', value: {
      schema: GPU_DETECTION_SCHEMA, machineId: MACHINE, measuredAtMs: 1, measuredBootId: NEXT, measuredBuild: 'b11811',
      devices: [{ backend: 'CUDA', index: 0, name: 'NVIDIA fixture', vendor: 'NVIDIA', deviceType: null, totalMiB }],
    } } };
    expect(await measureCudaGpu({ ...r.options, platform: 'linux', facts,
      probe: async () => { throw new Error('absent artifacts must never reach a probe'); } }))
      .toMatchObject({ outcome: totalMiB < 2330 ? 'ineligible' : 'failed', cause: 'artifact' });
  }
});
test('R2-C4 CUDA 4B qualification distinguishes Vulkan delivery from Gate 1 CUDA fidelity and per-card sentinels', () => {
  const row = BINDING_ADMISSIONS.find(row => row.binding === 'llamacpp-cuda/q8_0' && row.label === 'Qwen3-Embedding-4B/q8_0/tq1')!;
  expect(row.qualification).toContain('D1/D2 on Vulkan only; no CUDA delivery check');
  expect(row.qualification).toContain('Gate 1 CUDA Q8_0 vectors'); expect(row.qualification).toContain('per-start sentinels');
});
test('C1 Windows terminal failures and no-device results retry this boot without force', async () => {
  for (const backend of ['CUDA', 'Vulkan'] as const) for (const failure of ['exit', 'no-device', 'timeout', 'abort', 'killed', 'signal'] as const) {
    const r = rig(), measure = backend === 'CUDA' ? measureCudaGpu : measureVulkanGpu, abort = new AbortController();
    const result = await measure({ ...r.options, signal: abort.signal, probe: async () => {
      if (failure === 'killed') throw new Error('owned probe exited before a result');
      if (failure === 'signal') abort.abort();
      return failure === 'no-device' ? listed(backend === 'CUDA' ? 'Available devices:\n' : 'ggml_vulkan: No devices found.\nAvailable devices:\n')
        : listed(failure === 'signal' ? backend === 'CUDA' ? undefined : vulkan : '',
          { exitCode: failure === 'exit' ? 1 : 0, timedOut: failure === 'timeout', aborted: failure === 'abort' });
    } });
    expect(result?.outcome).toBe(failure === 'no-device' ? backend === 'CUDA' ? 'no_cuda0' : 'measured'
      : failure === 'timeout' ? 'timeout' : failure === 'abort' || failure === 'signal' ? 'aborted' : 'failed');
    const key = backend === 'CUDA' ? 'record' : 'vulkanRecord', file = backend === 'CUDA' ? GPU_DETECTION_RECORD_FILE : GPU_DETECTION_VULKAN_RECORD_FILE;
    const facts = { ...r.facts, [key]: readGpuDetectionRecord(join(r.runtimeRoot, file), MACHINE) };
    let probes = 0;
    expect(await measure({ ...r.options, facts, probe: async () => { probes++; return listed(backend === 'CUDA' ? undefined : vulkan); } }))
      .toMatchObject({ outcome: 'measured' });
    expect(probes).toBe(1);
  }
});
test('Linux measurements have no claim: concurrent success and failure retry preserve the CP121 contract', async () => {
  const r = rig(); let probes = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const options = { ...r.options, platform: 'linux' as const, systemConfigPath: join(r.root, 'absent-config'),
    probe: async () => { probes++; await gate; return listed(); } };
  const pending = [measureCudaGpu(options), measureCudaGpu(options)];
  try { for (let i = 0; probes < 2 && i < 1000; i++) await Bun.sleep(1); expect(probes).toBe(2); }
  finally { release(); await Promise.all(pending); }
  expect(readdirSync(r.runtimeRoot).some(name => name.includes('.claim.'))).toBe(false);
  expect(await measureCudaGpu({ ...options, probe: async () => listed('', { exitCode: 1 }) })).toMatchObject({ outcome: 'failed' });
  expect(await measureCudaGpu({ ...options, probe: async () => listed() })).toMatchObject({ outcome: 'measured' });
});
test('C1 crashed claimant: two-minute grace, one exclusive retry, and a new boot is never blocked', async () => {
  const r = rig(), claim = (boot: string, now: number) => claimGpuProbe(r.runtimeRoot, 'CUDA', boot, MACHINE, () => false, false, now);
  expect(await claim(BOOT, 1000)).not.toBeNull(); expect(await claim(BOOT, 1000 + GPU_PROBE_CLAIM_STALE_MS - 1)).toBeNull();
  expect((await Promise.all([claim(BOOT, 121000), claim(BOOT, 121000)])).filter(Boolean)).toHaveLength(1);
  expect(await claim(NEXT, 121001)).not.toBeNull();
  const retry = await claim(NEXT, 121001 + GPU_PROBE_CLAIM_STALE_MS); expect(retry).not.toBeNull();
  await retry!.failed();
  // A terminal failure belongs to its generation, not a millisecond shared with an already-running successor.
  const sameTick = 121001 + GPU_PROBE_CLAIM_STALE_MS;
  expect((await Promise.all([claim(NEXT, sameTick), claim(NEXT, sameTick)])).filter(Boolean)).toHaveLength(1);
  expect(await claim(NEXT, sameTick)).toBeNull();
});
test('C2 Vulkan skips this boot CUDA0 from either the captured or fresh record; a failed new-boot CUDA check still allows it', async () => {
  for (const freshOnly of [false, true]) {
    const r = rig(); await measureCudaGpu(r.options);
    const record = readGpuDetectionRecord(r.facts.recordPath, MACHINE); let probes = 0;
    expect(await measureVulkanGpu({ ...r.options, facts: { ...r.facts, record: freshOnly ? { state: 'no_measurement' } : record },
      probe: async () => { probes++; return listed(vulkan); } })).toBeNull(); expect(probes).toBe(0);
    const next = { ...r.options, facts: { ...r.facts, bootId: NEXT } };
    expect(await measureCudaGpu({ ...next, probe: async () => listed('', { exitCode: 1 }) })).toMatchObject({ outcome: 'failed' });
    expect(await measureVulkanGpu({ ...next, probe: async () => { probes++; return listed(vulkan); } })).toMatchObject({ outcome: 'measured' });
    expect(probes).toBe(1); expect(JSON.parse(readFileSync(join(r.runtimeRoot, GPU_DETECTION_VULKAN_RECORD_FILE), 'utf8')).devices).toHaveLength(1);
  }
});
test('S3/C6 status discloses Vulkan budget semantics and the effective explicit setting, including the actual status call', async () => {
  const r = rig(); await measureCudaGpu(r.options);
  const facts = { ...r.facts, record: readGpuDetectionRecord(r.facts.recordPath, MACHINE) }, selection = defaultEmbeddingSelection('win32', facts);
  const snapshot = { facts, selection }, effective = { mode: 'gpu', modeSource: 'global', modeKey: 'embedding_broker_execution_provider', gpuSpace: NOMIC_GPU_SPACE_LABEL };
  const text = defaultSelectionStatusText(snapshot, facts, effective);
  expect(text).toContain('overridden by the explicit embedding_gpu_space'); expect(text).toContain(`effective space: ${NOMIC_GPU_SPACE_LABEL}`);
  expect(defaultSelectionStatusText(snapshot, facts, { ...effective, mode: 'cpu_only' })).toContain(labelFor('cpu/q8')!);
  expect(defaultSelectionStatusText(snapshot, facts, { ...effective, gpuSpace: selection.gpuSpace })).not.toContain('overridden');
  expect(defaultSelectionStatusText(snapshot, facts, { ...effective, gpuSpace: QWEN3_8B_SPACE.spaceId })).not.toContain('overridden');
  expect(defaultSelectionStatusText(snapshot, facts, { ...effective, gpuSpace: QWEN3_8B_SPACE.label + '@0000000000000000' })).toContain('overridden');
  const noGpu = { ...facts, record: { state: 'no_measurement' as const }, vulkanRecord: { state: 'ok' as const,
    value: { schema: GPU_DETECTION_SCHEMA, machineId: MACHINE, measuredAtMs: 1, measuredBootId: BOOT, measuredBuild: 'b11811', devices: [] } } };
  const cpuDefault = defaultEmbeddingSelection('win32', noGpu), modeText = defaultSelectionStatusText({ facts: noGpu, selection: cpuDefault }, noGpu,
    { ...effective, gpuSpace: cpuDefault.gpuSpace });
  expect(cpuDefault.mode).toBe('cpu_only'); expect(modeText).toContain('explicit embedding_broker_execution_provider');
  expect(modeText).toContain(`effective space: ${cpuDefault.gpuSpace}`);
  const vk: any = { facts, selection: { ...selection, basis: { ...selection.basis, kind: 'detected_gpu', backend: 'Vulkan' } } };
  const description = defaultSelectionStatusText(vk);
  expect(description).toContain("Vulkan is supported, not optimized; correctness and timing are checked on this card, not established for every device or driver. Its free-memory figure is a per-process OS budget that can omit other programs' GPU use. A load can still fail with a GPU memory incident; meaning search pauses, with no CPU fallback.");
  const db = migratedDb();
  try {
    const provider: any = { modelId: 'nomic-ai/nomic-embed-text-v1.5', dimensions: 768, embeddingMode: 'gpu', embeddingModeSource: 'global', embeddingDefaultSelection: snapshot,
      embedQuery: async () => { throw new Error('status must not embed'); }, embedDocument: async () => { throw new Error('status must not embed'); } };
    const report: any = await getStatus({ readDb: db, federationDb: null, projectPath: r.root, embeddingProvider: provider,
      resolvedConfig: { embedding_gpu_space: NOMIC_GPU_SPACE_LABEL, embedding_mode: 'gpu', embedding_broker_enabled: true } }, {});
    expect(report.projects[0].embedding_service.default_selection).toContain(`effective space: ${NOMIC_GPU_SPACE_LABEL}`);
  } finally { db.close(); }
});
