import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
test('CP121 FC-1 request-path repair: Linux llama/CPU and Windows keep 5 s; minute-repair mutant fails', async () => {
  for (const mutation of ['control', 'minute-repair']) {
    const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-request-repair-actor.ts'), mutation],
      { env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (mutation === 'control') expect(code, err).toBe(0);
    else { expect(code, out).not.toBe(0); expect(err).toContain('request_path_deadline');
      expect(err).not.toMatch(/unique request-repair|request repair mutant installed|SyntaxError|ResolveMessage|BuildMessage/); }
  }
}, 5000);
