import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readDefaultSelectionFacts, defaultEmbeddingSelection } from '../../src/embedding/default-selection.js';
import { windowsMachineId, windowsBootId } from '../../src/embedding/gpu-identity.js';
import { defaultSelectionStatusText } from '../../src/embedding/visibility.js';
import { DEFAULT_EMBEDDING_GPU_SPACE, resolveEmbeddingSpaceSelectionDetail } from '../../src/embedding/space-selection.js';
import { facts as linuxFacts, record as linuxRecord, device as legacyDevice } from '../fixtures/cp121-selection.js';
import { gpuTimingBuild, makeGpuTimingRecord } from '../../src/embedding/gpu-timing.js';
import { QWEN3_8B_GGUF, QWEN3_4B_GGUF, QWEN3_06B_GGUF } from '../../src/core/model-artifacts.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
for (const world of ['qualified', 'disabled', 'unadmitted', 'only-small']) test(`T1/T12 pure policy: ${world} synthetic world`, async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp122-policy-actor.ts', import.meta.url)), world], {
    cwd: createIsolatedTestDir('cp122-policy-'), env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ err, code }).toEqual({ err: '', code: 0 }); expect(JSON.parse(out)).toMatchObject({ policy: 'PASS', world, syntheticQualification: true });
}, 10_000);
test('T3 Windows identity and snapshot: host digest, rounded boot, no Linux reads and foreign-root isolation', () => {
  expect(windowsMachineId('host-A')).toBe(createHash('sha256').update('win32-host:host-A').digest('hex').slice(0, 32));
  expect(windowsMachineId('host-A')).not.toBe(windowsMachineId('host-B'));
  expect(windowsBootId(1_000_000, 10)).toBe(windowsBootId(1_000_001, 10.001));
  expect(windowsBootId(1_000_000, 10)).not.toBe(windowsBootId(1_020_000, 10));
  const paths: string[] = [];
  const snapshot = readDefaultSelectionFacts('win32', { runtimeRoot: createIsolatedTestDir('cp122-facts-'), hostname: 'host-A',
    nowMs: 1_000_000, uptimeSeconds: 10, read: path => { paths.push(path); throw Object.assign(new Error(), { code: 'ENOENT' }); } })!;
  expect(paths).toHaveLength(10); expect(paths.every(path => !path.startsWith('/etc/') && !path.startsWith('/proc/'))).toBe(true);
  expect(Object.isFrozen(snapshot)).toBe(true); expect(Object.isFrozen(snapshot.timings)).toBe(true);
  expect(defaultEmbeddingSelection('win32', snapshot)).toMatchObject({ mode: 'gpu', basis: { kind: 'no_measurement' } });
  expect(readDefaultSelectionFacts('darwin', { read: () => { throw new Error('must not read'); } })).toBeUndefined();
});
test('T12 every basis is described without turning an unresolved capability into no GPU; reset and CPU transition routes are explicit', () => {
  const base = { ...linuxFacts(), platform: 'win32' as const }, gpu = { ...legacyDevice(16311), name: 'Public GPU', vendor: 'NVIDIA' };
  const ok = (devices: any[]) => ({ state: 'ok' as const, value: { ...linuxRecord(), devices } });
  for (const [input, kind, phrase] of [
    [base, 'no_measurement', 'GPU capability is not yet resolved'],
    [{ ...base, record: { state: 'record_unreadable' as const } }, 'record_unreadable', 'GPU mode with nomic'],
    [{ ...base, record: ok([{ ...gpu, totalMiB: 1 }]) }, 'gpu_below_need', 'smallest enabled tier'],
    // Release item B (CP-122 D4): the Linux 0.6B pair is admitted, so 6,000 MiB gives it (the 4B needs 6,274 on Linux).
    // gpu_unadmitted's description stays covered by CP-121 F6's source-only unadmitted table (cp121-selection-admission-actor).
    [{ ...base, platform: 'linux' as const, record: ok([{ ...gpu, totalMiB: 6000 }]) }, 'detected_gpu', 'GPU mode with Qwen3-0.6B'],
    [{ ...base, vulkanRecord: ok([{ ...gpu, backend: 'Vulkan', vendor: 'AMD', deviceType: 'integrated' }]) }, 'integrated_only', 'only integrated graphics were detected (not a Qwen candidate: shared memory, slower than the processor)'],
    [{ ...base, record: ok([gpu]) }, 'detected_gpu', 'GPU mode with Qwen3-8B'],
  ] as const) {
    const selection = defaultEmbeddingSelection(input.platform, input); expect(selection.basis.kind).toBe(kind);
    const text = defaultSelectionStatusText({ facts: input, selection }); expect(text).toContain(phrase);
    if (selection.mode === 'cpu_only') expect(text).toContain('not re-spaced automatically');
    if (kind === 'record_unreadable') expect(text).toContain('Deleting this record resets detection');
  }
  expect(defaultSelectionStatusText({ facts: base, selection: defaultEmbeddingSelection('darwin') })).toBe('Default selection follows the platform.');
  const slow = makeGpuTimingRecord({ backend: 'CUDA', binding: 'llamacpp-cuda/q8_0', modelManifest: QWEN3_8B_GGUF.sha256,
    machineId: base.machineId!, deviceName: gpu.name, totalMiB: gpu.totalMiB, build: gpuTimingBuild('win32')! }, { queryMs: 263, documentMs: 325 }, 1100);
  const lowered = { ...base, record: ok([gpu]), timings: [slow] };
  expect(defaultEmbeddingSelection('win32', lowered)).toMatchObject({ mode: 'gpu', gpuSpace: 'Qwen3-Embedding-4B/q8_0/tq1' });
  const fourSlow = makeGpuTimingRecord({ ...slow, modelManifest: QWEN3_4B_GGUF.sha256 }, { queryMs: 287, documentMs: 372 }, 1100);
  expect(defaultEmbeddingSelection('win32', { ...lowered, timings: [slow, fourSlow] })).toMatchObject({ mode: 'gpu', gpuSpace: 'Qwen3-Embedding-0.6B/q8_0/tq1' });
  const smallSlow = makeGpuTimingRecord({ ...slow, modelManifest: QWEN3_06B_GGUF.sha256 }, { queryMs: 287, documentMs: 372 }, 1100);
  const timed = { ...lowered, timings: [slow, fourSlow, smallSlow] }, selection = defaultEmbeddingSelection('win32', timed);
  expect(selection).toMatchObject({ mode: 'gpu', gpuSpace: 'Qwen3-Embedding-0.6B/q8_0/tq1', basis: { lowered: ['8B', '4B'], slow: true } });
  const text = defaultSelectionStatusText({ facts: timed, selection });
  expect(text).toContain('smallest eligible GPU tier was too slow'); expect(text).toContain('gpu-timing-CUDA-Qwen3-Embedding-0.6B.json');
  expect(text).toContain('embedding_broker_execution_provider'); expect(text).toContain('query 287 / 286 ms, document 372 / 372 ms');
  const unnamed = { ...base, record: ok([{ ...gpu, name: null }]) };
  expect(defaultSelectionStatusText({ facts: unnamed, selection: defaultEmbeddingSelection('win32', unnamed) })).toContain('no device name');
});
test('an explicit computer embedding_gpu_space holds the space: a newer detection is not described as a move', () => {
  const base = { ...linuxFacts(), platform: 'win32' as const }, gpu = { ...legacyDevice(16311), name: 'Public GPU', vendor: 'NVIDIA' };
  const current = { ...base, record: { state: 'ok' as const, value: { ...linuxRecord(), devices: [gpu] } } };
  // The window's start snapshot predates the first detection; the current records now select the 8B.
  const snapshot = { facts: base, selection: defaultEmbeddingSelection('win32', base) };
  expect(snapshot.selection.basis.kind).toBe('no_measurement');
  const nomic = DEFAULT_EMBEDDING_GPU_SPACE, held = 'so no detection-driven move happens', moves = 'A tier change re-embeds unpinned projects';
  const explicit = defaultSelectionStatusText(snapshot, current, { mode: 'gpu', modeSource: 'default', gpuSpace: nomic, gpuSpaceExplicit: true });
  expect(explicit).toContain(`the explicit embedding_gpu_space setting keeps the effective space, ${nomic}, ${held}.`);
  expect(explicit).not.toContain(moves);
  // Control: the same records without an explicit setting still describe the pending default change.
  const unset = defaultSelectionStatusText(snapshot, current, { mode: 'gpu', modeSource: 'default', gpuSpace: nomic, gpuSpaceExplicit: false });
  expect(unset).toContain(moves); expect(unset).not.toContain(held);
  // An explicit processor mode holds the mode, not a GPU space: no move, and no next-start claim.
  const cpuHeld = defaultSelectionStatusText(snapshot, current, { mode: 'cpu_only', modeSource: 'global', modeKey: 'embedding_broker_execution_provider',
    gpuSpace: nomic, gpuSpaceExplicit: true });
  expect(cpuHeld).toContain(`the explicit embedding_broker_execution_provider setting keeps processor mode, ${held}.`);
  expect(cpuHeld).not.toContain('keeps the effective space'); expect(cpuHeld).not.toContain('takes effect at the next start');
  // The space key holds the space, not the mode. Processor -> GPU by detection: the next start still moves projects.
  const integrated = { ...base, vulkanRecord: { state: 'ok' as const, value: { ...linuxRecord(), devices: [{ ...gpu, backend: 'Vulkan', vendor: 'AMD', deviceType: 'integrated' as const }] } } };
  const cpuStart = { facts: integrated, selection: defaultEmbeddingSelection('win32', integrated) };
  expect(cpuStart.selection.mode).toBe('cpu_only');
  const eight = 'Qwen3-Embedding-8B/q8_0/tq1';
  const cpuToGpu = defaultSelectionStatusText(cpuStart, current, { mode: 'cpu_only', modeSource: 'default', gpuSpace: eight, gpuSpaceExplicit: true });
  expect(cpuToGpu).toContain('takes effect at the next start'); expect(cpuToGpu).toContain(moves); expect(cpuToGpu).not.toContain(held);
  // GPU -> processor by detection: likewise not a hold.
  const gpuToCpu = defaultSelectionStatusText({ facts: current, selection: defaultEmbeddingSelection('win32', current) }, integrated,
    { mode: 'gpu', modeSource: 'default', gpuSpace: eight, gpuSpaceExplicit: true });
  expect(gpuToCpu).toContain('processor/nomic default'); expect(gpuToCpu).not.toContain(held);
  // The flag comes from the computer layers: valid and present only.
  const detail = (global: Record<string, unknown> | null) => resolveEmbeddingSpaceSelectionDetail({ global }, 'win32', snapshot.selection).gpuSpaceExplicit;
  expect([detail({ embedding_gpu_space: nomic }), detail({ embedding_gpu_space: 'not-a-space' }), detail({}), detail(null)]).toEqual([true, false, false, false]);
});