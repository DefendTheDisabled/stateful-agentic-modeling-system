import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { linuxCpuBundle, skipWithout } from '../fixtures/external-material.js';
// The device and libgomp cases copy a CPU-only llama.cpp Linux build supplied by the maintainer; without it they skip and say why.
const NEEDS_CPU_BUNDLE = new Set(['device', 'libgomp']);
const noCpuBundle = process.platform === 'linux' && skipWithout(linuxCpuBundle(), import.meta.path, 'the device and libgomp cases');
const run = async (args: string[], env: Record<string, string | undefined> = {}) => {
  const child = Bun.spawn([process.execPath, '--no-env-file', ...args], { env: { ...process.env, ...env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code };
};
for (const mode of ['unadmitted', 'serve', 'system_config', 'config_output', 'runtime_library', 'device', 'libgomp', 'nomic']) {
  test.skipIf(process.platform !== 'linux' || (NEEDS_CPU_BUNDLE.has(mode) && noCpuBundle))(`CP121 composed case discriminates prior host gate / nomic admission mutant: ${mode}`, async () => {
    const args = ['--conditions=browser', join(import.meta.dir, '../fixtures/cp121-composed-actor.ts'), mode];
    const control = await run(args); expect(control.code, control.err).toBe(0);
    const seeded = await run([...args, mode === 'nomic' ? 'nomic-provider' : 'pre121-hostgate']);
    expect(seeded.code, seeded.out).not.toBe(0); expect(seeded.err).toMatch(/AssertionError|ERR_ASSERTION/);
    expect(seeded.err).not.toMatch(/fixture source anchor|SyntaxError|ResolveMessage|BuildMessage|ReferenceError/);
  }, 45000);
}
for (const [mutation, pattern] of [['platform', 'composition admits'], ['watch', 'refusal reads'], ['recovery', 'query recovery'], ['status', 'healthy/faulted status']]) {
  test.skipIf(process.platform !== 'linux')(`CP121 real-Linux space case discriminates mutant: ${mutation}`, async () => {
    // Use the real external supervisor, not an unsupervised nested bun test.
    const args = [join(import.meta.dir, '../fixtures/cp121-space-supervisor.ts'),
      'tests/embedding/cp121-linux-space.test.ts', '--test-name-pattern', pattern!];
    const control = await run(args, { CP121_TEST_SPACE_MUTANT: 'control' }); expect(control.code, control.err).toBe(0); expect(control.err).toContain('1 pass');
    const seeded = await run(args, { CP121_TEST_SPACE_MUTANT: mutation }); expect(seeded.code, seeded.err + seeded.out).not.toBe(0);
    expect(seeded.err).toContain('(fail) CP121'); expect(seeded.err).toMatch(/Expected|Received/);
    expect(seeded.err).not.toMatch(/unique space mutant anchor|SyntaxError|ResolveMessage|BuildMessage|ReferenceError/);
  }, 30000);
}
