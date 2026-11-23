/** Source-fixture execution is authorised by session 2 ISC15385; never G1 evidence. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { linuxCpuBundle, skipWithout } from '../fixtures/external-material.js';
// The device and libgomp cases copy a CPU-only llama.cpp Linux build supplied by the maintainer; without it they skip and say why.
const NEEDS_CPU_BUNDLE = new Set(['device', 'libgomp']);
const noCpuBundle = process.platform === 'linux' && skipWithout(linuxCpuBundle(), import.meta.path, 'the device and libgomp cases');
for (const mode of ['unadmitted', 'serve', 'system_config', 'config_output', 'runtime_library', 'device', 'libgomp', 'nomic',
  'stop_start', 'native-timeout', 'native-null', 'native-early', 'native-packet', 'native-xattr-probe', 'native-xattr-server',
  // Release item B: an unpinned library beside the server refuses at worker start (#3); the WSL shared-GPU guard
  // on the same guarded probe path (#9).
  'stray_library', 'native-wsl-short', 'native-wsl-enough', 'native-wsl-unreadable', 'native-wsl-native']) {
  test.skipIf(process.platform !== 'linux' || (NEEDS_CPU_BUNDLE.has(mode) && noCpuBundle))(`CP121 model-free composed client->election->supervisor->worker->shim: ${mode}`, async () => {
    const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', join(import.meta.dir, '../fixtures/cp121-composed-actor.ts'), mode],
      { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
    expect(code, err + out).toBe(0); expect(out).toContain('"fixture":true');
    if (mode === 'unadmitted') expect(out).toContain('"refusal":"binding_not_admitted"');
    if (mode === 'serve') expect(out).toContain('"provenance":["state","files","sessions"]');
  }, 45000);
}
