/** Windows incumbent D5m. Child is a recording test interpreter, never a SAMS worker or native runtime. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
const recording = (globalThis as any)[Symbol.for('cp122-d5m-record')] === true;
async function check(recordBase: boolean, mode?: string) {
  const scratch = createIsolatedTestDir('cp122-d5m-');
  const actor = fileURLToPath(new URL('../fixtures/cp122-d5m-actor.ts', import.meta.url));
  const child = Bun.spawn([process.execPath, '--no-env-file', actor, mode ?? (recordBase ? 'base' : 'candidate')], {
    cwd: scratch, env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, err }).toEqual({ code: 0, err: '' });
  expect(JSON.parse(out)).toMatchObject(mode === 'selection-name' ? { timing: 'FAILURE_GUARDED', cause: 'device', sentinelCalls: 0 }
    : { d5m: 'PASS', texts: 20, ...(mode === 'selection' ? { addedWarmRequests: 2 } : {}) });
}
test.skipIf(process.platform !== 'win32' || recording)('D5m frozen 06ad77ce worker/native HTTP, argv/profile and stored vector bytes', () => check(false), 20_000);
test.skipIf(process.platform !== 'win32' || recording)('S2 selection-bearing D5m retains frozen bytes plus only the asserted warm q256 pair and 325/262 timing', () => check(false, 'selection'), 20_000);
test.skipIf(process.platform !== 'win32' || recording)('S2 wrong/prefix device name refuses before READY', () => check(false, 'selection-name'), 20_000);
// Explicit one-time capture entry only; ordinary/Full runs never regenerate the base observation.
test.skipIf(process.platform !== 'win32' || !recording)('D5m record base (maintainers\' one-time capture entry only; skipped in every ordinary run)', () => check(true), 20_000);
