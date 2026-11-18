import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildIsolatedProcessEnvironment, describeIsolationLayout } from '../../isolation/harness.js';
import { createOwnedRunRoot, publishRunMarker, serializeDescriptor, SUPERVISOR_DESCRIPTOR_ENV } from '../../isolation/supervision.js';

const root = resolve(process.argv[2]!);
assert.match(root.replaceAll('\\', '/'), /^C:\/ai-work\/testing\/_test-runs\/broker-safety-[^/]+$/iu);
mkdirSync(root, { recursive: false });
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'ses_e3df79c5dffeva6KvTkHZJWdOT', pid: process.pid, purpose: 'model-free in-memory mutation controls', bun: Bun.version }));
// Keep the harness-selected temp namespace; never mutate the controller's protected environment.
const rows = [];
for (const id of ['control', 'envelope', 'classification', 'triage', 'first-probe', 'second-probe', 'liveness', 'm2-control', 'm2-no-job', 'm2-late-resume']) {
  const run = publishRunMarker(createOwnedRunRoot());
  writeFileSync(join(run.exactRoot, 'mutation.json'), JSON.stringify({ id }));
  const suite = id.startsWith('m2-') ? 'M2' : 'M3';
  const control = id === 'control' || id === 'm2-control';
  const child = Bun.spawn([process.execPath, '--no-env-file', 'test', '--preload', join(import.meta.dir, 'mutation-preload.ts'), `tests/integration/embedding-broker-safety-${suite.toLowerCase()}.test.ts`], {
    cwd: resolve(import.meta.dir, '../../..'), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...buildIsolatedProcessEnvironment(describeIsolationLayout(run.exactRoot)),
      [SUPERVISOR_DESCRIPTOR_ENV]: serializeDescriptor(run.descriptor), SAMS_TEST_SYSTEM_TEMP_ROOT: run.systemTemp },
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  writeFileSync(join(root, `${id}.stdout.log`), stdout); writeFileSync(join(root, `${id}.stderr.log`), stderr);
  assert.equal(readFileSync(join(run.exactRoot, 'preload-ran'), 'utf8'), id);
  const applied = existsSync(join(run.exactRoot, 'mutation-applied'));
  assert.equal(applied, !control);
  const fails = stderr.split('\n').filter(line => line.startsWith(`(fail) ${suite}`));
  const row = { id, suite, applied, exit, failedTests: fails, runRoot: run.exactRoot };
  rows.push(row); console.log(JSON.stringify(row));
  writeFileSync(join(root, 'result.json'), JSON.stringify({ bun: Bun.version, rows }, null, 2));
  assert.equal(exit, control ? 0 : 1, `${id}: wrong exit`);
  assert.equal(fails.length > 0, !control, `${id}: failure must be from a safety assertion, not infrastructure`);
}
