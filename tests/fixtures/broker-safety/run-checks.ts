/** Owning launcher: only model-free tests in an explicitly marked private root. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const root = resolve(process.argv[2]!);
assert.match(root.replaceAll('\\', '/'), /^C:\/ai-work\/testing\/_test-runs\/broker-safety-[^/]+$/iu);
mkdirSync(root, { recursive: false });
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'ses_e3df79c5dffeva6KvTkHZJWdOT', pid: process.pid, purpose: 'model-free broker tests', bun: Bun.version }));
const args = process.argv.slice(3);
const checkout = args.find(arg => arg.startsWith('--checkout='))?.slice('--checkout='.length);
if (checkout) assert.match(resolve(checkout).replaceAll('\\', '/'), /^C:\/ai-work\/DTD\/_agent-worktrees\/state-model\/sams\/broker-safety\/(control|worktree)$/iu);
const selectors = args.filter(arg => !arg.startsWith('--checkout='));
const child = Bun.spawn([process.execPath, '--no-env-file', 'tests/isolation/supervisor.ts', ...selectors], {
  cwd: checkout ?? resolve(import.meta.dir, '../../..'),
  env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root, CP063_GPU: '', SAMS_TEST_PUBLIC_MODELS_ROOT: '' },
  stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
});
const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
writeFileSync(join(root, 'stdout.log'), stdout);
writeFileSync(join(root, 'stderr.log'), stderr);
const result = { root, bun: Bun.version, exit, checkout: checkout ?? 'candidate', selectors,
  totals: stderr.split('\n').filter(line => /^\s*\d+ (pass|fail|skip)|^Ran \d+/.test(line)),
  failures: stderr.split('\n').filter(line => line.startsWith('(fail)')) };
writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
process.exit(exit);
