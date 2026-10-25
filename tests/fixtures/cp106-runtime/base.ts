/** Exact whole-base export + CURRENT TESTS ONLY. Prepared CPU/disk claim required.
 * No production implementation is overlaid, no module is mocked, no Git init or
 * extra linked checkout. Install this export's own frozen/copyfile dependencies.
 * bun --no-env-file base.ts <ownedroot> <repository> <exactbase40hex> <hold> */
import { strict as assert } from 'node:assert';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';
const [root, repository, base, hold] = process.argv.slice(2);
assert(root && repository && isAbsolute(root) && isAbsolute(repository) && /^[a-f0-9]{40}$/.test(base ?? '') && /^\d+$/.test(hold ?? ''));
const owner = JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8'));
assert.equal(repository.replaceAll('\\', '/').toLowerCase(), owner.worktree.replaceAll('\\', '/').toLowerCase());
assert(/CP106 runtime/.test(owner.purpose));
const destination = join(root, `base-${base!.slice(0, 12)}`); assert(!existsSync(destination), 'export must be fresh');
mkdirSync(destination);
const archive = join(root, `base-${base}.tar`);
const args = ['archive', '--format=tar', base!, '--', '.', ':(exclude).env*', ':(exclude)**/.env*'];
const child = Bun.spawn(['git', ...args], { cwd: repository, stdout: 'pipe', stderr: 'pipe' });
const errors = new Response(child.stderr).text();
await Bun.write(archive, new Response(child.stdout)); assert.equal(await child.exited, 0, await errors);
const unpack = Bun.spawnSync(['tar', '-xf', archive, '-C', destination], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
assert.equal(unpack.exitCode, 0);
const hash = async (file: string) => { const h = createHash('sha256'); for await (const b of createReadStream(file)) h.update(b); return h.digest('hex'); };
const tests = ['tests/integration/embedding-cp106-broker.test.ts', 'tests/integration/embedding-cp106-compat.test.ts',
  'tests/plugin/embedding-cp106-mode.test.ts', 'tests/integration/embedding-cp106-runtime-instrument.test.ts',
  ...readdirSync(join(repository, 'tests/fixtures/cp106-runtime')).filter(f => f.endsWith('.ts')).map(f => 'tests/fixtures/cp106-runtime/' + f)];
const copied: Array<{ path: string; sha256: string }> = [];
for (const file of tests) {
  assert(file.startsWith('tests/') && !relative(repository, join(repository, file)).startsWith('..'));
  const target = join(destination, file); mkdirSync(join(target, '..'), { recursive: true });
  copyFileSync(join(repository, file), target);
  const digest = await hash(target); assert.equal(digest, await hash(join(repository, file)));
  copied.push({ path: file, sha256: digest });
}
writeFileSync(join(destination, '.cp106-baseline-origin.json'), JSON.stringify({ repository, base, hold,
  archiveSha256: await hash(archive), tests: copied,
  policy: 'whole tracked base, excluding .env*; current tests/fixtures only overlaid, zero production edits/mocks' }, null, 2));
console.log(JSON.stringify({ destination, base, tests: copied.length, dependencyInstall: 'UNRUN: use own frozen/copyfile install next' }));
