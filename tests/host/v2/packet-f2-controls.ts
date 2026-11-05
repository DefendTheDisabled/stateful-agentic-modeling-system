/** Author: Partner-GPT 2026-11-05T07:34:42-06:00 — existing owned-copy control pattern; S1 and source-stage closure only. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { copyTree } from '../../../scripts/v2/materialize-packet.js';

const source = resolve(import.meta.dir, '../../..'), label = process.argv[2];
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error('Fresh explicit label required');
const root = `C:/Users/Sean/AppData/Local/Temp/opencode/cp107-f2-controls-${label}`, copy = join(root, 'copy');
if (!existsSync(dirname(root)) || existsSync(root)) throw new Error('Fresh owned control root required');
mkdirSync(root);
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'Partner-GPT ses_e8324d40cffeQeKt3duAWPywmI',
  source, purpose: 'Packet-f2 S1/closure assertion controls, both Buns', retained: true, noRuntimeStore: true }));
const receipts = process.argv[3] ? resolve(process.argv[3]) : root;
if (receipts !== root) {
  if (!existsSync(dirname(receipts)) || existsSync(receipts)) throw new Error('Fresh receipt directory required');
  mkdirSync(receipts);
}
for (const name of ['src', 'tests', 'node_modules', 'scripts', 'package.json', 'tsconfig.json', 'bunfig.toml', 'bun.lock'])
  copyTree(join(source, name), join(copy, name));
const workFile = join(copy, 'src/host/v2/work.ts'), regimeFile = join(copy, 'src/plugin/file-search-regime.ts');
const originals = new Map([workFile, regimeFile].map(file => [file, readFileSync(file, 'utf8')]));
const historical = Bun.spawnSync(['git', 'show', 'fc6517bbb62ea58cbe3339a98f1c41991f4a57ab:src/plugin/file-search-regime.ts'], { cwd: source });
if (historical.exitCode !== 0) throw new Error('Actual fc6517bb source unavailable');
const handover = ['tests/host/v2/handover-native.test.ts', '--test-name-pattern', 'packet-f2 S1'];
const closure = ['tests/host/v2/source-closure.test.ts', '--test-name-pattern', 'static relative production imports stay under src'];
const skip = "if (typeof copyOf === 'string' && read.storedSnapshot.notices.some(notice => notice.id === copyOf)) return null;";
const variants = [
  { id: 'same-session-skip-removed', file: workFile, before: skip, after: '', selectors: handover },
  { id: 'facts-use-snapshot-provider', file: workFile,
    before: 'const facts = state.systemInstructionHandler?.getSessionStartFacts(agent, id);',
    after: 'const facts = entry.deps.startFacts?.(id, agent);', selectors: handover },
  { id: 'same-session-membership-removed', file: workFile, before: skip,
    after: "if (typeof copyOf === 'string') return null;", selectors: handover },
  { id: 'fc6517bb-outside-import', file: regimeFile, before: originals.get(regimeFile)!,
    after: historical.stdout.toString(), selectors: closure },
];
const results: unknown[] = [];
for (const [name, runtime] of [
  ['bun1314', 'C:/Users/Sean/AppData/Local/Temp/opencode/bunx-1996244086-bun@1.3.14/node_modules/bun/bin/bun.exe'],
  ['bun142', 'C:/ai-work/testing/runtime/bun-1.4.2/bun.exe'],
]) {
  const run = async (id: string, selectors: string[]) => {
    const out = join(receipts, `${name}-${id}`); mkdirSync(out);
    const child = Bun.spawn([runtime, '--no-env-file', 'tests/isolation/supervisor.ts', ...selectors, '--bail=1'], { cwd: copy,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      stdout: Bun.file(join(out, 'stdout.log')), stderr: Bun.file(join(out, 'stderr.log')) });
    const exit = await child.exited, log = readFileSync(join(out, 'stdout.log'), 'utf8') + readFileSync(join(out, 'stderr.log'), 'utf8');
    return { runtime: name, id, exit, assertion: /error: expect\(|AssertionError/.test(log),
      failures: log.split(/\r?\n/).filter(line => /^\(fail\)/.test(line)) };
  };
  for (const [id, selectors] of [['positive-s1', handover], ['positive-closure', closure]] as const) {
    const positive = await run(id, selectors); results.push(positive);
    if (positive.exit !== 0) throw new Error('Positive failed: ' + JSON.stringify(positive));
  }
  for (const variant of variants) {
    const original = originals.get(variant.file)!;
    if (original.split(variant.before).length !== 2) throw new Error('Nonunique control anchor: ' + variant.id);
    try {
      writeFileSync(variant.file, original.replace(variant.before, variant.after));
      const negative = await run(variant.id, variant.selectors); results.push(negative); console.info(JSON.stringify(negative));
      if (negative.exit === 0 || !negative.assertion || !negative.failures.length)
        throw new Error('Control survived or failed without an assertion: ' + variant.id);
    } finally { writeFileSync(variant.file, original); }
  }
}
writeFileSync(join(receipts, 'result.json'), JSON.stringify({ source, root, receipts,
  files: [...originals].map(([file, bytes]) => ({ file: file.slice(copy.length + 1), sha256: createHash('sha256').update(bytes).digest('hex') })),
  historical: 'fc6517bbb62ea58cbe3339a98f1c41991f4a57ab:src/plugin/file-search-regime.ts', results }, null, 2));
console.info(JSON.stringify({ controls: 'S1(a), S1(b), same-session scope and actual fc6517bb import assertion-killed on both Buns', root, receipts }));
