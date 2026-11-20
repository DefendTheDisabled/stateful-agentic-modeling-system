/** Release item B (state-model:1456 #3, #9): the exact Linux bundle set and the WSL shared-GPU free-memory reader.
 * Pure helpers run everywhere; the detection arms run on Linux only. The guarded-launch arms (nvidia-smi through the
 * shim, refusal before any model server) are the native-wsl-* modes in tests/integration/cp121-startup.test.ts. */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundleDirectoryHoldsOnlyPinned, type ModelArtifact } from '../../src/core/model-artifacts.js';
import { linuxGpuSharing, wslSharedFreeMiB, WSL_NVIDIA_SMI_ARGUMENTS } from '../../src/embedding/broker/llama-native.js';
import { measureLinuxGpu } from '../../src/embedding/gpu-detection-linux.js';
import { facts } from '../fixtures/cp121-selection.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const linux = test.skipIf(process.platform !== 'linux');
const pin = (root: string, path: string): ModelArtifact => {
  writeFileSync(join(root, path), path);
  return { path, bytes: Buffer.byteLength(path), sha256: createHash('sha256').update(path).digest('hex') };
};
function bundle() {
  const root = createIsolatedTestDir('release-b-bundle-');
  mkdirSync(join(root, 'engine')); mkdirSync(join(root, 'model'));
  const artifacts = [pin(root, 'model/weights.gguf'), pin(root, 'engine/llama-server'), pin(root, 'engine/libggml-base.so')];
  return { root, artifacts, exe: join(root, 'engine', 'llama-server') };
}

test('WSL free reader: least free among rows naming the device; foreign, [N/A] and warning lines never count', () => {
  const name = 'NVIDIA GeForce RTX 5060 Ti';
  expect(wslSharedFreeMiB(`${name}, 4376\n`, name)).toBe(4376);
  expect(wslSharedFreeMiB(`other card, 1\r\n${name}, 9000\r\n${name}, 4000\r\n`, name)).toBe(4000); // identical cards: conservative
  expect(wslSharedFreeMiB(`WARNING: something\n${name}, 4376\n`, name)).toBe(4376);
  expect(wslSharedFreeMiB(`${name}, [N/A]\n`, name)).toBeNull();
  expect(wslSharedFreeMiB('other card, 9000\n', name)).toBeNull();
  expect(wslSharedFreeMiB('', name)).toBeNull();
  expect(wslSharedFreeMiB(`${name}x, 9000\n`, name)).toBeNull(); // exact name only
  expect(WSL_NVIDIA_SMI_ARGUMENTS).toEqual(['--query-gpu=name,memory.free', '--format=csv,noheader,nounits']);
});

test('WSL sharing fact: an existing device file is shared, an absent one native', async () => {
  const root = createIsolatedTestDir('release-b-dxg-');
  writeFileSync(join(root, 'dxg'), '');
  expect(await linuxGpuSharing(join(root, 'dxg'))).toBe('shared');
  expect(await linuxGpuSharing(join(root, 'absent'))).toBe('native');
});

linux('WSL sharing fact: an undeterminable device file is neither shared nor native', async () => {
  if (process.getuid?.() === 0) return; // root bypasses directory permissions; the arm needs an ordinary user
  const root = createIsolatedTestDir('release-b-dxg-'), closed = join(root, 'closed');
  mkdirSync(closed); chmodSync(closed, 0);
  try { expect(await linuxGpuSharing(join(closed, 'dxg'))).toBeNull(); } finally { chmodSync(closed, 0o700); }
});

test('exact bundle set: only the executable folder\'s pinned names pass; any extra entry refuses', async () => {
  const b = bundle();
  expect(await bundleDirectoryHoldsOnlyPinned(b.root, b.artifacts, b.exe)).toBe(true);
  // Entries elsewhere (the GGUF folder, its receipt) are not the engine folder's business.
  writeFileSync(join(b.root, 'model', 'sams-artifact-receipt.json'), '{}');
  expect(await bundleDirectoryHoldsOnlyPinned(b.root, b.artifacts, b.exe)).toBe(true);
  for (const extra of ['libggml-vulkan.so', 'libgomp.so.1', 'LICENSE']) {
    writeFileSync(join(b.root, 'engine', extra), 'stray');
    expect(await bundleDirectoryHoldsOnlyPinned(b.root, b.artifacts, b.exe)).toBe(false);
    const again = bundle(); expect(await bundleDirectoryHoldsOnlyPinned(again.root, again.artifacts, again.exe)).toBe(true);
  }
  const d = bundle(); mkdirSync(join(d.root, 'engine', 'glibc-hwcaps'));
  expect(await bundleDirectoryHoldsOnlyPinned(d.root, d.artifacts, d.exe)).toBe(false);
  // The executable itself must be a pin of that folder, and the folder must be readable.
  const e = bundle();
  expect(await bundleDirectoryHoldsOnlyPinned(e.root, e.artifacts.filter(a => !a.path.endsWith('llama-server')), e.exe)).toBe(false);
  expect(await bundleDirectoryHoldsOnlyPinned(e.root, e.artifacts, join(e.root, 'absent', 'llama-server'))).toBe(false);
});

linux('exact bundle set: pinned SONAME links are names like any other', async () => {
  const b = bundle();
  symlinkSync('libggml-base.so', join(b.root, 'engine', 'libggml-base.so.0'));
  const linked = [...b.artifacts, { ...b.artifacts[2]!, path: 'engine/libggml-base.so.0' }];
  expect(await bundleDirectoryHoldsOnlyPinned(b.root, linked, b.exe)).toBe(true);
  expect(await bundleDirectoryHoldsOnlyPinned(b.root, b.artifacts, b.exe)).toBe(false); // unpinned link refuses
});

linux('Linux detection: a stray library beside the server refuses as artifact before any probe', async () => {
  const b = bundle(), runtimeRoot = join(b.root, 'R'); mkdirSync(runtimeRoot);
  const runtime = b.artifacts.filter(a => a.path.startsWith('engine/'));
  let probes = 0;
  const options = { modelsRoot: b.root, runtimeRoot, artifacts: runtime, executable: b.exe, force: true,
    facts: facts({ recordPath: join(runtimeRoot, 'gpu-detection.json'), record: { state: 'no_measurement' } }),
    systemConfigPath: join(b.root, 'absent-config'), probe: async () => { probes++;
      return { exitCode: 0, text: 'CUDA0: public fixture GPU (16384 MiB, 10000 MiB free)\n', overflow: false, timedOut: false, aborted: false }; } };
  expect((await measureLinuxGpu(options))?.outcome).toBe('measured'); expect(probes).toBe(1);
  writeFileSync(join(b.root, 'engine', 'libggml-vulkan.so'), 'stray');
  expect(await measureLinuxGpu(options)).toMatchObject({ outcome: 'failed', cause: 'artifact' }); expect(probes).toBe(1);
});
