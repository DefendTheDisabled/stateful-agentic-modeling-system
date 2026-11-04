import { expect, test } from 'bun:test';
import { join } from 'node:path';
test('CP121 A2 source controls: baseline holds; eleven installed source mutants fail their own invariant', async () => {
  for (const mutation of ['control', 'profile_os', 'windows_profile', 'windows_pins', 'path_case', 'env_leak', 'wire_admission',
    'cause_missing', 'config_ignored', 'loader_ignored', 'generation_ignored', 'guard_count']) {
    const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-a2-mutation-actor.ts'), mutation],
      { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const out = new Response(child.stdout).text(), err = new Response(child.stderr).text(), code = await child.exited;
    if (mutation === 'control') expect(code, await err).toBe(0);
    else { expect(code, mutation).not.toBe(0); expect(await err, mutation).not.toContain('unique mutation anchor');
      expect(await err, mutation).toContain('AssertionError'); expect(await err, mutation).toContain(mutation); }
    await out;
  }
}, 30000);
