/** CP-stm-116 assertion controls: one owned copy, never modify the product checkout. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { copyTree } from '../../../scripts/v2/materialize-packet.js';

const source = resolve(import.meta.dir, '../../..'), label = process.argv[2];
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error('A fresh explicit run label is required');
const root = `C:/Users/Sean/AppData/Local/Temp/opencode/cp116-controls-${label}`, copy = join(root, 'copy');
if (!existsSync(dirname(root)) || existsSync(root)) throw new Error('Fresh owned root required');
mkdirSync(root);
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'Partner-GPT ses_e7545ff4cffeZWXAH25d41WsPr',
  purpose: 'CP116 assertion controls on both Buns', source, retained: true, noRuntimeStore: true }));
const receipts = process.argv[3] ? resolve(process.argv[3]) : root;
if (receipts !== root) {
  if (!existsSync(dirname(receipts)) || existsSync(receipts)) throw new Error('Fresh receipt directory required');
  mkdirSync(receipts);
  writeFileSync(join(receipts, 'OWNER.json'), JSON.stringify({ source, root, purpose: 'CP116 assertion-control receipts', retained: true }));
}
for (const name of ['src', 'tests', 'node_modules', 'scripts', 'package.json', 'tsconfig.json', 'bunfig.toml', 'bun.lock'])
  copyTree(join(source, name), join(copy, name));
const exact = (text: string, before: string, after: string) => {
  if (text.split(before).length !== 2) throw new Error('Missing/nonunique mutation anchor: ' + before);
  return text.replace(before, after);
};
const controls = [
  { id: 'floor-ignored', file: 'start-view.ts', before: '(floor === undefined || (parseStartSelectionMs(notice.key) ?? -Infinity) >= floor)', after: 'true' },
  { id: 'epoch-not-advanced', file: 'start-view.ts', before: 'const generation = floor === undefined ? clock : JSON.stringify([clock, floor]);', after: 'const generation = clock;' },
  { id: 'floor-deleted-on-forget', file: 'work.ts', before: 'const minimal = new Map<string, NoticeStoreInput>();',
    after: 'const forget = history.forget; history.forget = id => { refreshFloors.delete(id); forget(id); };\n  const minimal = new Map<string, NoticeStoreInput>();' },
  { id: 'line-always-appended', file: 'work.ts', before: "floor(id) === undefined ? '' :", after: "false ? '' :" },
  { id: 'awareness-reset', file: 'events.ts', before: 'effects.history.noteRefresh(data.sessionID, accepted.created);',
    after: 'effects.history.noteRefresh(data.sessionID, accepted.created);\n        effects.manager.markCompactionCompleted(data.sessionID);' },
];
const results: unknown[] = [];
for (const [name, runtime] of [['bun1314', process.execPath], ['bun142', 'C:/ai-work/testing/runtime/bun-1.4.2/bun.exe']]) {
  const run = async (id: string) => {
    const out = join(receipts, `${name}-${id}`); mkdirSync(out);
    const child = Bun.spawn([runtime, '--no-env-file', 'tests/isolation/supervisor.ts',
      'tests/host/v2/instruction-refresh.test.ts', '--bail=1'], { cwd: copy,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      stdout: Bun.file(join(out, 'stdout.log')), stderr: Bun.file(join(out, 'stderr.log')) });
    const exit = await child.exited;
    const log = readFileSync(join(out, 'stdout.log'), 'utf8') + readFileSync(join(out, 'stderr.log'), 'utf8');
    return { runtime: name, id, exit, assertion: /error: expect\(|AssertionError/.test(log),
      failures: log.split(/\r?\n/).filter(line => /^\(fail\)/.test(line)) };
  };
  const baseline = await run('positive'); results.push(baseline);
  if (baseline.exit !== 0) throw new Error('Positive control failed: ' + JSON.stringify(baseline));
  for (const control of controls) {
    const file = join(copy, 'src/host/v2', control.file), original = readFileSync(file, 'utf8');
    try {
      writeFileSync(file, exact(original, control.before, control.after));
      const result = await run(control.id); results.push(result); console.info(JSON.stringify(result));
      if (result.exit === 0 || !result.assertion || !result.failures.length) throw new Error('Control survived or failed without an assertion');
    } finally { writeFileSync(file, original); }
  }
}
writeFileSync(join(receipts, 'result.json'), JSON.stringify({ source, root, receipts, results }, null, 2));
console.info(JSON.stringify({ controls: '5/5 assertion-killed on each Bun', root, receipts }));
