import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
test('CP121 nine source mutants are killed by their invariant; the identical unmodified path passes', async () => {
  for (const mutation of ['control', 'unreadable_cpu', 'first_device', 'failed_exit_success', 'failed_writer_erases',
    'subset_rewrites', 'served_os_ignored', 'overflow_ignored', 'stale_check', 'streams_joined']) {
    const root = createIsolatedTestDir(`cp121-mutant-${mutation}-`);
    const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-mutation-actor.ts'), root, mutation],
      { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (mutation === 'control') { expect({ code, stderr }).toEqual({ code: 0, stderr: '' }); expect(stdout).toContain('all invariants held'); }
    else { expect({ mutation, code }).toEqual({ mutation, code: 1 }); expect(stderr).toContain('AssertionError');
      expect(stderr).not.toContain('unique source mutation anchor'); expect(stderr).not.toContain('mutation must actually be installed'); }
    console.log(JSON.stringify({ cp121_source_mutant: mutation, exit: code, caught: mutation === 'control' ? code === 0 : code === 1 }));
  }
}, 30_000);
