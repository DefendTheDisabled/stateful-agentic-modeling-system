/** Author: Partner-GPT 2026-11-05T04:27:44-06:00 — existing K2 owned-copy pattern, two public-copy filters. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { copyTree } from '../../../scripts/v2/materialize-packet.js';

const source = resolve(import.meta.dir, '../../..'), label = process.argv[2];
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error('A fresh explicit run label is required');
const root = `C:/Users/Sean/AppData/Local/Temp/opencode/cp107-copyof-controls-${label}`, copy = join(root, 'copy');
if (!existsSync(dirname(root)) || existsSync(root)) throw new Error('Fresh owned root required');
mkdirSync(root);
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'Partner-GPT ses_e8324d40cffeQeKt3duAWPywmI',
  purpose: 'CP107 packet-f copyOf assertion controls on both Buns', source, retained: true, noRuntimeStore: true }));
const receipts = process.argv[3] ? resolve(process.argv[3]) : root;
if (receipts !== root) {
  if (!existsSync(dirname(receipts)) || existsSync(receipts)) throw new Error('Fresh receipt directory required');
  mkdirSync(receipts);
}
for (const name of ['src', 'tests', 'node_modules', 'scripts', 'package.json', 'tsconfig.json', 'bunfig.toml', 'bun.lock'])
  copyTree(join(source, name), join(copy, name));
const file = join(copy, 'src/host/v2/session-tools.ts'), original = readFileSync(file, 'utf8');
const variants = [
  ['projection-filter-removed', "typeof record(row.metadata?.acf)?.copyOf !== 'string'", 'true'],
  ['sql-filter-removed', "const originalRowSql = `json_type(m.data, '$.metadata.acf.copyOf') IS NOT 'text'`;", "const originalRowSql = '1';"],
];
const results: unknown[] = [];
for (const [name, runtime] of [
  ['bun1314', 'C:/Users/Sean/AppData/Local/Temp/opencode/bunx-1996244086-bun@1.3.14/node_modules/bun/bin/bun.exe'],
  ['bun142', 'C:/ai-work/testing/runtime/bun-1.4.2/bun.exe'],
]) {
  const run = async (id: string) => {
    const out = join(receipts, `${name}-${id}`); mkdirSync(out);
    const child = Bun.spawn([runtime, '--no-env-file', 'tests/isolation/supervisor.ts',
      'tests/host/v2/p4-session-tools.test.ts', '--test-name-pattern', 'packet-f public tools', '--bail=1'], { cwd: copy,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      stdout: Bun.file(join(out, 'stdout.log')), stderr: Bun.file(join(out, 'stderr.log')) });
    const exit = await child.exited, log = readFileSync(join(out, 'stdout.log'), 'utf8') + readFileSync(join(out, 'stderr.log'), 'utf8');
    return { runtime: name, id, exit, assertion: /error: expect\(|AssertionError/.test(log),
      failures: log.split(/\r?\n/).filter(line => /^\(fail\)/.test(line)) };
  };
  const positive = await run('positive'); results.push(positive);
  if (positive.exit !== 0) throw new Error('Positive control failed: ' + JSON.stringify(positive));
  for (const [id, before, after] of variants) {
    if (original.split(before).length !== 2) throw new Error('Missing/nonunique copyOf mutation anchor: ' + id);
    try {
      writeFileSync(file, original.replace(before, after));
      const negative = await run(id); results.push(negative); console.info(JSON.stringify(negative));
      if (negative.exit === 0 || !negative.assertion || !negative.failures.length)
        throw new Error('copyOf control survived or failed without an assertion');
    } finally { writeFileSync(file, original); }
  }
}
writeFileSync(join(receipts, 'result.json'), JSON.stringify({ source, root, receipts,
  sourceSha256: createHash('sha256').update(original).digest('hex'), results }, null, 2));
console.info(JSON.stringify({ controls: 'Two copyOf filters assertion-killed on each Bun', root, receipts }));
