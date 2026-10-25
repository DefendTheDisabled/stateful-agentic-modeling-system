/** Exact whole-base export + CURRENT TESTS ONLY. Prepared CPU/disk claim required.
 * No production implementation is overlaid, no module is mocked, no Git init or
 * extra linked checkout. Install this export's own frozen/copyfile dependencies.
 * bun --no-env-file base.ts <ownedroot> <repository> <exactbase40hex> <hold> */
import { strict as assert } from 'node:assert';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';
const [root, repository, base, hold] = process.argv.slice(2);
assert(root && repository && isAbsolute(root) && isAbsolute(repository) && /^[a-f0-9]{40}$/.test(base ?? '') && /^\d+$/.test(hold ?? ''));
const owner = JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8'));
assert.equal(repository.replaceAll('\\', '/').toLowerCase(), (owner.worktree ?? owner.sourceRoot).replaceAll('\\', '/').toLowerCase());
assert(/CP106 (runtime|code)/.test(owner.purpose));
const archive = join(root, `base-${base}.tar`);
const destination = join(root, `base-${base!.slice(0, 12)}`);
assert(!existsSync(destination) && !existsSync(archive), 'export and archive must be fresh');
mkdirSync(destination);
// Git owns the binary file: no stdout->Response->Bun.write pipe that can stall
// the entire host claim. Both external commands have independent 30s bounds.
const args = ['archive', '--format=tar', '--output', archive, base!, '--', '.', ':(exclude).env*', ':(exclude)**/.env*'];
const child = Bun.spawnSync(['git', ...args], { cwd: repository, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
assert.equal(child.exitCode, 0, child.stderr.toString());
const unpack = Bun.spawnSync(['tar', '-xf', archive, '-C', destination], { cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
assert.equal(unpack.exitCode, 0, unpack.stderr.toString());
const hash = async (file: string) => { const h = createHash('sha256'); for await (const b of createReadStream(file)) h.update(b); return h.digest('hex'); };
// The whole-base obligation covers every added test AND additions in modified files.
// Copy all changed test/fixture TypeScript, not any production module or mock overlay.
const diff = Bun.spawnSync(['git', 'diff', '--name-status', base!, 'HEAD', '--', 'tests'], { cwd: repository });
assert.equal(diff.exitCode, 0);
const changes = diff.stdout.toString().trim().split(/\r?\n/).filter(Boolean).map(line => line.split('\t'));
assert(changes.every(([status]) => status === 'A' || status === 'M'), 'unexpected test rename/delete needs explicit handling');
const tests = changes.map(([, file]) => file!).filter(file => file.endsWith('.ts'));
assert(tests.length > 0 && tests.every(file => file.startsWith('tests/')));
const copied: Array<{ path: string; sha256: string }> = [];
for (const file of tests) {
  assert(file.startsWith('tests/') && !relative(repository, join(repository, file)).startsWith('..'));
  const target = join(destination, file); mkdirSync(join(target, '..'), { recursive: true });
  copyFileSync(join(repository, file), target);
  const digest = await hash(target); assert.equal(digest, await hash(join(repository, file)));
  copied.push({ path: file, sha256: digest });
}
writeFileSync(join(destination, '.cp106-baseline-origin.json'), JSON.stringify({ repository, base, hold,
  archiveSha256: await hash(archive), tests: copied, changes,
  selectors: tests.filter(file => file.endsWith('.test.ts')),
  policy: 'whole tracked base, excluding .env*; current tests/fixtures only overlaid, zero production edits/mocks' }, null, 2));
console.log(JSON.stringify({ destination, base, tests: copied.length, dependencyInstall: 'UNRUN: use own frozen/copyfile install next' }));
