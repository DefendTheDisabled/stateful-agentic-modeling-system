import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeliveryEnvironment, runDelivery } from '../fixtures/cp122-delivery-driver.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
test('delivery environment is explicit and owned; a wrong live-root string refuses before SAMS composition', async () => {
  const root = createIsolatedTestDir('cp122-delivery-guard-'), environment = createDeliveryEnvironment(root);
  expect(() => createDeliveryEnvironment(root)).toThrow();
  await expect(runDelivery({ tree: root, environment: { ...environment, XDG_STATE_HOME: 'C:/ai-work/DTD/test-home/state' },
    modelsRoot: root, spaceLabel: 'unknown', textsJson: join(root, 'never-read.json'), output: join(root, 'out') })).rejects.toThrow('ENVIRONMENT');
});
for (const mode of ['good', 'sentinel', 'memory']) test.skipIf(process.platform !== 'win32')(`delivery driver against recording fake Vulkan server: ${mode}`, async () => {
  const root = createIsolatedTestDir('cp122-delivery-'), env = createDeliveryEnvironment(root);
  const child = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp122-delivery-actor.ts', import.meta.url)), mode], {
    cwd: join(root, 'project'), env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ err, code }).toEqual({ err: '', code: 0 }); expect(JSON.parse(out)).toMatchObject({ delivery: 'PASS', mode, nativeProcesses: 0, startupRecords: 1 });
}, 10_000);
