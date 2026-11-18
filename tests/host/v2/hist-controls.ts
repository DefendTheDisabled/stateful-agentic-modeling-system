/** CP107 hist assertion controls. One owned copy, never mutate the product checkout. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { copyTree } from '../../../scripts/v2/materialize-packet.js';

const source = resolve(import.meta.dir, '../../..'), label = process.argv[2];
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error('Supply a fresh lowercase run label');
const root = `C:/Users/Sean/AppData/Local/Temp/opencode/cp107-hist-controls-${label}`, copy = join(root, 'copy');
if (!existsSync(dirname(root)) || existsSync(root)) throw new Error('Fresh owned root required');
mkdirSync(root);
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'Partner-GPT ses_e7545ff4cffeZWXAH25d41WsPr',
  purpose: 'CP107 hist assertion controls', source, retained: true, noRuntimeStore: true }));
for (const name of ['src', 'tests', 'node_modules', 'scripts', 'package.json', 'tsconfig.json', 'bunfig.toml', 'bun.lock'])
  copyTree(join(source, name), join(copy, name));
const exact = (text: string, before: string, after: string) => {
  if (text.split(before).length !== 2) throw new Error('Missing/nonunique mutation anchor: ' + before);
  return text.replace(before, after);
};
const changes = 'src/host/v2/history-changes.ts';
const controls = [
  { id: 'skip-delta', file: changes, before: 'for (const entry of result.entries)', after: 'for (const entry of (result.reset ? result.entries : []))' },
  { id: 'ignore-compaction', file: changes, before: "if (row.type === 'compaction' && row.status === 'completed')", after: 'if (false)' },
  { id: 'ignore-reset', file: changes, before: 'const prior = result.reset ? undefined : previous;', after: 'const prior = previous;' },
  { id: 'ignore-revert', file: 'src/host/v2/events.ts', before: "if (accepted.type === 'session.revert.committed') effects.history.forget?.(data.sessionID);", after: '/* committed revert ignored */' },
  { id: 'keep-pending', file: 'src/host/v2/work.ts', before: 'if (read.storedSnapshot.noticeKeys.has(saved.key) || read.storedSnapshot.presence.present)', after: 'if (false)' },
];
async function run(id: string) {
  const out = join(root, id); mkdirSync(out);
  const runtime = 'C:/ai-work/testing/runtime/bun-1.4.2/bun.exe';
  const child = Bun.spawn([runtime, '--no-env-file', 'tests/isolation/supervisor.ts',
    'tests/host/v2/p3-replica.test.ts', 'tests/host/v2/hist-record.test.ts', '--bail=1'], {
    cwd: copy, env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
    stdout: Bun.file(join(out, 'stdout.log')), stderr: Bun.file(join(out, 'stderr.log')),
  });
  const exit = await child.exited;
  const log = readFileSync(join(out, 'stdout.log'), 'utf8') + readFileSync(join(out, 'stderr.log'), 'utf8');
  return { id, exit, assertion: /error: expect\(|AssertionError/.test(log), failures: log.split(/\r?\n/).filter(line => /^\(fail\)/.test(line)) };
}
const baseline = await run('positive');
if (baseline.exit !== 0) throw new Error('Positive control failed: ' + JSON.stringify(baseline));
const results = [];
for (const control of controls) {
  const file = join(copy, control.file), original = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, exact(original, control.before, control.after));
    const result = await run(control.id); results.push(result); console.info(JSON.stringify(result));
  } finally { writeFileSync(file, original); }
}
writeFileSync(join(root, 'result.json'), JSON.stringify({ baseline, results, root }, null, 2));
if (!results.every(result => result.exit !== 0 && result.assertion && result.failures.length)) throw new Error('A control survived or did not fail by assertion');
console.info(JSON.stringify({ controls: '5/5 assertion-killed', root }));
