/** Release item B (state-model:1456 #3, #9): the exact Linux bundle set and the WSL shared-GPU free-memory reader.
 * Pure helpers run everywhere; the detection arms run on Linux only. The guarded-launch arms (nvidia-smi through the
 * shim, refusal before any model server) are the native-wsl-* modes in tests/integration/cp121-startup.test.ts. */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundleDirectoryHoldsOnlyPinned, QWEN3_06B_GGUF, QWEN3_4B_GGUF, QWEN3_8B_GGUF, type ModelArtifact } from '../../src/core/model-artifacts.js';
import { bindingDescription } from '../../src/embedding/vector-space.js';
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

test('WSL free reader: least free among rows naming the device; any unknown matching row makes the reading unknown', () => {
  const name = 'NVIDIA GeForce RTX 5060 Ti';
  expect(wslSharedFreeMiB(`${name}, 16311, 4376\n`, name)).toBe(4376);
  // Differently named boards, in either order: only the named one counts.
  expect(wslSharedFreeMiB(`other card, 24576, 1\r\n${name}, 16311, 9000\r\n`, name)).toBe(9000);
  expect(wslSharedFreeMiB(`${name}, 16311, 9000\nother card, 24576, 1\n`, name)).toBe(9000);
  // Identical boards: CUDA and NVML order need not agree, so the least figure is used.
  expect(wslSharedFreeMiB(`${name}, 16311, 9000\n${name}, 16311, 4000\n`, name)).toBe(4000);
  // An identical board whose figure is unknown or malformed never disappears from the minimum: unknown.
  expect(wslSharedFreeMiB(`${name}, 16311, 9000\n${name}, 16311, [N/A]\n`, name)).toBeNull();
  expect(wslSharedFreeMiB(`${name}, [N/A], [N/A]\n`, name)).toBeNull();
  expect(wslSharedFreeMiB(`${name}, 9000\n`, name)).toBeNull(); // wrong column count
  expect(wslSharedFreeMiB(`${name}, 16311, 16312\n`, name)).toBeNull(); // free above total
  expect(wslSharedFreeMiB(`${name}, 0, 0\n`, name)).toBeNull(); // no memory
  // Names containing a comma still match exactly, and a longer name sharing the prefix is another device.
  expect(wslSharedFreeMiB('Card, Rev B, 8192, 5000\n', 'Card, Rev B')).toBe(5000);
  expect(wslSharedFreeMiB('Card, Rev B, 16311, 1000\nCard, 8192, 5000\n', 'Card')).toBe(5000);
  expect(wslSharedFreeMiB('Card, 8192, 5000\nCard, Rev B, 16311, 1000\n', 'Card, Rev B')).toBe(1000);
  // Padding and quotes identify the same device; its unknown figure is never skipped.
  expect(wslSharedFreeMiB(' "Card" , 8192 , 5000 \n', 'Card')).toBe(5000);
  expect(wslSharedFreeMiB('Card, 8192, 5000\n"Card", 8192, [N/A]\n', 'Card')).toBeNull();
  expect(wslSharedFreeMiB('Card, 8192, 5000\n  Card, [N/A]\n', 'Card')).toBeNull(); // an unidentifiable row naming it
  // A near name or none at all is unknown.
  expect(wslSharedFreeMiB(`${name}x, 16311, 9000\n`, name)).toBeNull();
  expect(wslSharedFreeMiB('other card, 24576, 9000\n', name)).toBeNull();
  expect(wslSharedFreeMiB('', name)).toBeNull();
  // A warning line never counts and never blocks a valid row.
  expect(wslSharedFreeMiB(`WARNING: something\n${name}, 16311, 4376\n`, name)).toBe(4376);
  expect(WSL_NVIDIA_SMI_ARGUMENTS).toEqual(['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits']);
});

test('Linux 0.6B provenance is recognised on every platform; the held 4B and unknown manifests are not', () => {
  // The admission rows are platform-independent recognition of Linux-made vectors (as the 8B's row already is):
  // a Windows reader of a shared project accepts Linux 0.6B rows in the same space. No Windows launch path changes.
  expect(bindingDescription('llamacpp-cuda-linux/q8_0', QWEN3_06B_GGUF.sha256)).not.toBeNull();
  expect(bindingDescription('llamacpp-cuda-linux/q8_0', QWEN3_8B_GGUF.sha256)).not.toBeNull();
  expect(bindingDescription('llamacpp-cuda-linux/q8_0', QWEN3_4B_GGUF.sha256)).toBeNull();
  expect(bindingDescription('llamacpp-cuda-linux/q8_0', 'f'.repeat(64))).toBeNull();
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
  // Same count, different name: the set, not the count, must match.
  const w = bundle(); unlinkSync(join(w.root, 'engine', 'libggml-base.so')); writeFileSync(join(w.root, 'engine', 'libggml-other.so'), 'x');
  expect(await bundleDirectoryHoldsOnlyPinned(w.root, w.artifacts, w.exe)).toBe(false);
  // The executable itself must be a pin of that folder, and a pinned folder that is missing refuses.
  const e = bundle();
  expect(await bundleDirectoryHoldsOnlyPinned(e.root, e.artifacts.filter(a => !a.path.endsWith('llama-server')), e.exe)).toBe(false);
  expect(await bundleDirectoryHoldsOnlyPinned(e.root, [...e.artifacts, { ...e.artifacts[1]!, path: 'gone/llama-server' }],
    join(e.root, 'gone', 'llama-server'))).toBe(false);
});

linux('exact bundle set: SONAME links may only name a pinned file beside them; the executable is never a link', async () => {
  const b = bundle();
  symlinkSync('libggml-base.so', join(b.root, 'engine', 'libggml-base.so.0'));
  const linked = [...b.artifacts, { ...b.artifacts[2]!, path: 'engine/libggml-base.so.0' }];
  expect(await bundleDirectoryHoldsOnlyPinned(b.root, linked, b.exe)).toBe(true);
  expect(await bundleDirectoryHoldsOnlyPinned(b.root, b.artifacts, b.exe)).toBe(false); // unpinned link refuses
  // A pinned name whose link leaves the folder (absolute or relative) refuses, even with matching target bytes.
  for (const absolute of [true, false]) {
    const o = bundle(); const outside = join(o.root, 'elsewhere'); mkdirSync(outside);
    const bytes = join(outside, 'libggml-base.so'); writeFileSync(bytes, 'engine/libggml-base.so');
    symlinkSync(absolute ? bytes : '../elsewhere/libggml-base.so', join(o.root, 'engine', 'libggml-base.so.0'));
    expect(await bundleDirectoryHoldsOnlyPinned(o.root, [...o.artifacts, { ...o.artifacts[2]!, path: 'engine/libggml-base.so.0' }], o.exe)).toBe(false);
  }
  // llama-server as a link would move /proc/self/exe, and so ggml's backend search, to the target's folder.
  const x = bundle(); const real = join(x.root, 'elsewhere'); mkdirSync(real);
  writeFileSync(join(real, 'llama-server'), 'engine/llama-server'); unlinkSync(x.exe); symlinkSync(join(real, 'llama-server'), x.exe);
  expect(await bundleDirectoryHoldsOnlyPinned(x.root, x.artifacts, x.exe)).toBe(false);
});

linux('Linux detection: a dangling /etc/llama.cpp/config.ini link refuses as system_config before any probe', async () => {
  const b = bundle(), runtimeRoot = join(b.root, 'R'); mkdirSync(runtimeRoot);
  const config = join(b.root, 'config.ini'); symlinkSync(join(b.root, 'no-such-target'), config);
  let probes = 0;
  const check = await measureLinuxGpu({ modelsRoot: b.root, runtimeRoot, artifacts: b.artifacts.filter(a => a.path.startsWith('engine/')),
    executable: b.exe, force: true, facts: facts({ recordPath: join(runtimeRoot, 'gpu-detection.json'), record: { state: 'no_measurement' } }),
    systemConfigPath: config, probe: async () => { probes++; throw new Error('must not probe'); } });
  expect(check).toMatchObject({ outcome: 'failed', cause: 'system_config' }); expect(probes).toBe(0);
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
