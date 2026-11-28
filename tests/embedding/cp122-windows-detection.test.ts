/** T3/T8: real record/receipt/filesystem code, fake small runtime files and injected listing results only. */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { measureCudaGpu, publishGpuDetection } from '../../src/embedding/gpu-detection.js';
import { cudaListedDevices } from '../../src/embedding/gpu-device-list.js';
import { windowsMachineId } from '../../src/embedding/gpu-identity.js';
import { GPU_DETECTION_SCHEMA, GPU_DETECTION_RECORD_FILE, GPU_DETECTION_VULKAN_RECORD_FILE, readDefaultSelectionFacts,
  readGpuDetectionRecord, type DefaultSelectionFacts, type GpuDetectionRecord } from '../../src/embedding/default-selection.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';
const MACHINE = windowsMachineId('public-fixture-host')!, BOOT = '11111111-1111-1111-1111-111111111111';
const output = (text = 'CUDA0: Public fixture GPU (16311 MiB, 14000 MiB free)\n', more = {}) =>
  ({ exitCode: 0, text, overflow: false, timedOut: false, aborted: false, ...more });
const record = (backend: 'CUDA' | 'Vulkan'): GpuDetectionRecord => ({ schema: GPU_DETECTION_SCHEMA, machineId: MACHINE,
  measuredAtMs: 1000, measuredBootId: BOOT, measuredBuild: 'b11811-dfeea520', devices: [{ backend, index: 0,
    name: 'Public fixture GPU', vendor: backend === 'CUDA' ? 'NVIDIA' : 'AMD', deviceType: null, totalMiB: 16311 }] });
function rig() {
  const root = createIsolatedTestDir('cp122-detection-'), models = join(root, 'models'), runtime = join(root, 'R');
  mkdirSync(models); makeRuntimeFolder(runtime); // SAMS-01: R as SAMS makes it
  const artifacts = ['llama-server.exe', 'ggml-cuda.dll'].map(path => {
    writeFileSync(join(models, path), path); return { path, bytes: Buffer.byteLength(path), sha256: createHash('sha256').update(path).digest('hex') };
  });
  const snapshot: DefaultSelectionFacts = { platform: 'win32', recordPath: join(runtime, GPU_DETECTION_RECORD_FILE), machineId: MACHINE,
    bootId: BOOT, record: { state: 'no_measurement' }, lastCheck: null };
  const options = { platform: 'win32' as const, runtimeRoot: runtime, modelsRoot: models, artifacts, facts: snapshot,
    executable: join(models, 'llama-server.exe'), probe: async () => output() };
  return { root, models, runtime, options, snapshot, read: () => readGpuDetectionRecord(snapshot.recordPath, MACHINE) };
}
test('T3 CUDA parser: actual grammar, metadata, nonzero index and malformed/overflowing/duplicate controls', () => {
  expect(cudaListedDevices('CUDA1: GPU (TM) (65536 MiB, 12000 MiB free)\nCUDA0: 測試 GPU (16311 MiB, 14000 MiB free)\n'))
    .toMatchObject([{ backend: 'CUDA', index: 1, name: 'GPU (TM)', totalMiB: 65536 }, { index: 0, name: '測試 GPU', totalMiB: 16311 }]);
  for (const text of ['CUDA0: GPU (99999999999999999999 MiB, 0 MiB free)', 'CUDA0: GPU (10 MiB, 11 MiB free)',
    'CUDA0: GPU (zero MiB, 0 MiB free)', 'CUDA0: GPU (10 MiB, 0 MiB free)\nCUDA0: GPU (10 MiB, 0 MiB free)',
    `CUDA0: ${'x'.repeat(257)} (10 MiB, 0 MiB free)`]) expect(cudaListedDevices(text)).toBeNull();
});
test('T3 Windows CUDA writer verifies fake runtime only, shields config roots, records name/total and deduplicates the boot', async () => {
  const r = rig(); let probes = 0;
  const measured = await measureCudaGpu({ ...r.options, environment: { SystemRoot: 'public-system', PATH: 'must-not-cross', APPDATA: 'must-not-cross' },
    probe: async (exe, args, options) => {
      probes++; expect(exe).toBe(r.options.executable); expect(args).toEqual(['--list-devices']);
      expect(Object.keys(options.env).sort()).toEqual(['APPDATA', 'LLAMA_API_KEY', 'PROGRAMDATA', 'SystemRoot'].sort());
      expect(options.env.APPDATA).toBe(options.env.PROGRAMDATA); expect(readdirSync(options.env.APPDATA!)).toEqual(['llama.cpp']);
      expect(options.env.APPDATA).not.toBe('must-not-cross'); expect(options.timeoutMs).toBe(10_000); return output();
    } });
  expect(measured?.outcome).toBe('measured'); const read = r.read(); expect(read.state).toBe('ok');
  if (read.state !== 'ok') throw new Error('no record');
  expect(read.value.devices).toEqual([{ backend: 'CUDA', index: 0, name: 'Public fixture GPU', vendor: 'NVIDIA', deviceType: null, totalMiB: 16311 }]);
  expect(await measureCudaGpu({ ...r.options, facts: { ...r.snapshot, record: read }, probe: async () => { probes++; throw new Error('same boot must not probe'); } })).toBeNull();
  expect(probes).toBe(1); expect(readdirSync(r.runtime).some(name => name.startsWith('llama-config-detect-'))).toBe(false);
  const foreign = readDefaultSelectionFacts('win32', { runtimeRoot: r.runtime, hostname: 'another-host' })!;
  expect(foreign.record.state).toBe('no_measurement');
});
test('T3 failed CUDA checks never publish or erase a successful CUDA record, and aborted work touches no roots', async () => {
  const r = rig(); await measureCudaGpu(r.options); const before = readFileSync(r.snapshot.recordPath, 'utf8');
  for (const result of [output(undefined, { exitCode: 1 }), output(undefined, { timedOut: true }), output(undefined, { overflow: true }),
    output(undefined, { aborted: true }), output('Available devices:\n'), output('CUDA0: malformed\n')]) {
    expect((await measureCudaGpu({ ...r.options, force: true, probe: async () => result }))?.outcome).not.toBe('measured');
    expect(readFileSync(r.snapshot.recordPath, 'utf8')).toBe(before);
  }
  const abort = new AbortController(); abort.abort();
  expect(await measureCudaGpu({ signal: abort.signal, get runtimeRoot(): string { throw new Error('must not resolve'); } })).toBeNull();
});
test('T8 two backend publishers see old snapshots, then publish in either order without losing either record', async () => {
  for (const order of [['CUDA', 'Vulkan'], ['Vulkan', 'CUDA']] as const) {
    const r = rig(), releases: Record<string, () => void> = {}, writers: Record<string, Promise<void>> = {};
    for (const backend of ['CUDA', 'Vulkan'] as const) {
      // Both read before either can publish: this is the lost-update interleaving for a merged document.
      readDefaultSelectionFacts('win32', { runtimeRoot: r.runtime, hostname: 'public-fixture-host' });
      const gate = new Promise<void>(resolve => { releases[backend] = resolve; });
      writers[backend] = gate.then(() => publishGpuDetection(r.runtime, backend, record(backend)));
    }
    for (const backend of order) { releases[backend]!(); await writers[backend]; }
    const combined = readDefaultSelectionFacts('win32', { runtimeRoot: r.runtime, hostname: 'public-fixture-host' })!;
    expect(combined.record.state).toBe('ok'); expect(combined.vulkanRecord?.state).toBe('ok');
    const vulkan = readFileSync(join(r.runtime, GPU_DETECTION_VULKAN_RECORD_FILE), 'utf8');
    await measureCudaGpu({ ...r.options, force: true, probe: async () => output('', { exitCode: 1 }) });
    expect(readFileSync(join(r.runtime, GPU_DETECTION_VULKAN_RECORD_FILE), 'utf8')).toBe(vulkan);
    expect(readFileSync(join(r.runtime, GPU_DETECTION_RECORD_FILE), 'utf8')).toBe(JSON.stringify(record('CUDA')) + '\n');
  }
});
