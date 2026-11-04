import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
test('T5/T10 real enabled 4B record: pair stores/readers/client/scorer and duplicate controls, no native execution', async () => {
  const root = createIsolatedTestDir('cp122-pairs');
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp122-pair-actor.ts'), root],
    { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(stdout).toContain('"cp122_pairs":"PASS"');
}, 30_000);
