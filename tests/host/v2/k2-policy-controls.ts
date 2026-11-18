/** Author: Partner-GPT 2026-10-31T23:44:08-05:00 — CP116's owned-copy control pattern, narrowed to the K2 policy read. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { copyTree } from '../../../scripts/v2/materialize-packet.js';

const source = resolve(import.meta.dir, '../../..'), label = process.argv[2];
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error('A fresh explicit run label is required');
const root = `C:/Users/Sean/AppData/Local/Temp/opencode/cp107-k2-controls-${label}`, copy = join(root, 'copy');
if (!existsSync(dirname(root)) || existsSync(root)) throw new Error('Fresh owned root required');
mkdirSync(root);
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'Partner-GPT ses_e8324d40cffeQeKt3duAWPywmI',
  purpose: 'CP107 packet-e K2 assertion control on both Buns', source, retained: true, noRuntimeStore: true }));
const receipts = process.argv[3] ? resolve(process.argv[3]) : root;
if (receipts !== root) {
  if (!existsSync(dirname(receipts)) || existsSync(receipts)) throw new Error('Fresh receipt directory required');
  mkdirSync(receipts);
  writeFileSync(join(receipts, 'OWNER.json'), JSON.stringify({ source, root, purpose: 'K2 assertion-control receipts', retained: true }));
}
for (const name of ['src', 'tests', 'node_modules', 'scripts', 'package.json', 'tsconfig.json', 'bunfig.toml', 'bun.lock'])
  copyTree(join(source, name), join(copy, name));
const file = join(copy, 'src/host/v2/work.ts'), original = readFileSync(file, 'utf8');
const before = "options.policy ?? event?.notices?.requestOnly ?? 'allow'", after = "options.policy ?? 'allow'";
if (original.split(before).length !== 2) throw new Error('Missing/nonunique K2 mutation anchor');
const results: unknown[] = [];
for (const [name, runtime] of [
  ['bun1314', 'C:/Users/Sean/AppData/Local/Temp/opencode/bunx-1996244086-bun@1.3.14/node_modules/bun/bin/bun.exe'],
  ['bun142', 'C:/ai-work/testing/runtime/bun-1.4.2/bun.exe'],
]) {
  const run = async (id: string) => {
    const out = join(receipts, `${name}-${id}`); mkdirSync(out);
    const child = Bun.spawn([runtime, '--no-env-file', 'tests/isolation/supervisor.ts',
      'tests/host/v2/p3-notices-events.test.ts', '--test-name-pattern', 'K2 native policy', '--bail=1'], { cwd: copy,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      stdout: Bun.file(join(out, 'stdout.log')), stderr: Bun.file(join(out, 'stderr.log')) });
    const exit = await child.exited;
    const log = readFileSync(join(out, 'stdout.log'), 'utf8') + readFileSync(join(out, 'stderr.log'), 'utf8');
    return { runtime: name, id, exit, assertion: /error: expect\(|AssertionError/.test(log),
      failures: log.split(/\r?\n/).filter(line => /^\(fail\)/.test(line)) };
  };
  const positive = await run('positive'); results.push(positive);
  if (positive.exit !== 0) throw new Error('Positive control failed: ' + JSON.stringify(positive));
  try {
    writeFileSync(file, original.replace(before, after));
    const negative = await run('policy-read-removed'); results.push(negative); console.info(JSON.stringify(negative));
    if (negative.exit === 0 || !negative.assertion || !negative.failures.length)
      throw new Error('K2 control survived or failed without an assertion');
  } finally { writeFileSync(file, original); }
}
writeFileSync(join(receipts, 'result.json'), JSON.stringify({ source, root, receipts, results }, null, 2));
console.info(JSON.stringify({ controls: 'K2 read removal assertion-killed on each Bun', root, receipts }));
