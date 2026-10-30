/** Reuse the frozen P3d/P34 fixture, launcher and production-hook timing path. No measurement here. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
const root = 'C:/Users/Sean/AppData/Local/Temp/opencode/cp107-hist-measure-e754-r3';
if (!existsSync(dirname(root)) || existsSync(root)) throw new Error('Fresh owned measurement root required');
mkdirSync(root);
const source = 'C:/ai-work/DTD/state-model/Artifacts_Agents/evidence/cp107/p34/measurement-r8';
let text = readFileSync(join(source, 'measure-hook.ts'), 'utf8');
const original = text;
const replace = (before: string, after: string) => {
  if (text.split(before).length !== 2) throw new Error('Missing/nonunique derivation anchor: ' + before);
  text = text.replace(before, after);
};
replace(String.raw`state-model\\sams\\cp107-p34\\worktree`, String.raw`state-model\\sams\\cp107-hist\\worktree`);
replace("const ROOT_PREFIX = 'cp107-p3d-measure-';", "const ROOT_PREFIX = 'cp107-hist-measure-';");
replace("  resident: { representation: 'whole rows, persistent indexes; no compact projection claim',", "  firstHookProcessDelta: { representation: 'first-hook process delta includes retained harness rows; NOT record RAM',");
replace("    if (!o.smoke && o.path === 's14' && o.project === 'adopted' && o.deltaBytes === 50000) result.retention = await measureRetention(ctx, m, bus, o, root, checkBudget);", '    // Legacy eight-session LRU exercise is intentionally retired.');
replace('  await activation.cleanup(); db.close();', `  const redrive = { prompt: [] as number[], context: [] as number[] };
  expectedPayload = undefined;
  for (let i = 0; i < 10; i++) for (const kind of ['prompt', 'context'] as const) {
    work.history.forget(sid);
    const sample = await invoke(kind);
    assert(sample.reset && sample.deltaRows === plan.size, 'Re-derivation did not scan a full baseline');
    redrive[kind].push(sample.total);
  }
  record.rederive = { prompt: stats(redrive.prompt), context: stats(redrive.context) };
  record.resident = await retainedRecord(ctx, plan, o);
  await activation.cleanup(); db.close();`);
replace('async function measureFixture(', `async function retainedRecord(ctx: any, plan: Plan, o: Options) {
  const { createHookHistory } = await import(pathToFileURL(join(SAMS, 'src/host/v2/history.ts')).href);
  const samples: number[] = [], copies = 16;
  for (let round = 0; round < 3; round++) {
    const adapters = Array.from({ length: copies }, () => createHookHistory(ctx.session, undefined, undefined,
      () => plan.carriers.map(carrier => carrier.id)));
    for (const adapter of adapters) await adapter.enter(plan.sessionID, { served: o.served });
    await Bun.sleep(0); Bun.gc(true); const retained = process.memoryUsage().heapUsed;
    for (const adapter of adapters) adapter.forget(plan.sessionID);
    await Bun.sleep(0); Bun.gc(true); const forgotten = process.memoryUsage().heapUsed;
    samples.push((retained - forgotten) / copies);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return { heapBytesPerRecord: sorted[1], samples, copiesPerRound: copies, rounds: 3,
    scope: 'GC-separated heap freed by forget, divided by 16 native-read records; median of 3. Includes authored IDs. Not RSS or peak allocation.' };
}

async function measureFixture(`);
text = text.replaceAll('cp107-p3d-measure-', 'cp107-hist-measure-')
  .replaceAll('Whole rows retained with structurally shared indexes; no compact representation claim.',
  'Only notice/carrier metadata, authored IDs and the latest prompt are retained; no conversation payload replica.')
  .replaceAll('replica or full materialization', 'compact record or full S9 materialization');
let upgrade = readFileSync(join(source, 'core-upgrade.ts'), 'utf8')
  .replace(String.raw`opencode_main\\cp107-p3d\\worktree`, String.raw`opencode_main\\cp107-hist\\worktree`)
  .replace('8408fe5178787b83a9abb0d1d26c4c2acea2f482', '42a5a0761244aaabb152c7b01d12b3ba27651cb6');
writeFileSync(join(root, 'measure-hook.ts'), text); writeFileSync(join(root, 'core-upgrade.ts'), upgrade);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ owner: 'Partner-GPT ses_e7545ff4cffeZWXAH25d41WsPr',
  purpose: 'CP107 hist derived P3d/P34 measurement instrument', source, sourceSHA256: sha(original),
  derivedSHA256: sha(text), upgradeSHA256: sha(upgrade), sams: resolve(import.meta.dir, '../../..'), retained: true, executed: false }, null, 2));
console.info(JSON.stringify({ root, parsedBytes: new Bun.Transpiler({ loader: 'ts' }).transformSync(text).length }));
