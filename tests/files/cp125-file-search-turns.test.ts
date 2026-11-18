/** CP-stm-125 D: a cross-project file search turns the event loop between homes (C's rule, turnBetweenTargets), never inside
 * one home's search. A home and two remote projects in a federation, each with files indexed through the real producer and
 * its files consumer switched to the 8B family (fake 8B provider, no GPU).
 *
 * The owed property is C's: a turn changes when other in-process work may run, never what a home's search computes. The
 * confusables are a second call interleaved at every boundary, and a write to a remote landing between two homes (inside the
 * turn); the write must equal the same write applied at that boundary with no turn, and is shown to change the result. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation, registerProject } from '../../src/core/federation.js';
import * as loopYield from '../../src/core/loop-yield.js';
import * as scope from '../../src/core/search-scope.js';
import { executeFileSearchAsync } from '../../src/files/search.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { seedReadyFiles } from '../fixtures/cp106-writer-fixture.js';
import { arrange, fake8b, fakeVector, migratedDb, resolverFor } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const HOME = 'c1250000-0000-4000-8000-0000000000d1', R1 = 'c1250000-0000-4000-8000-0000000000d2', R2 = 'c1250000-0000-4000-8000-0000000000d3';
const owned = new Set<Database>(), spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const db of owned) { try { db.close(); } catch { /* closed */ } }
  owned.clear(); loopYield.LOOP_YIELD.sliceMs = 50;
});

/** A project whose files consumer reads the 8B family: four indexed files on `topic`. */
async function fileHome(file: string, uuid: string, topic: string) {
  const db = migratedDb(file); owned.add(db);
  for (const [key, value] of [['project_id', `files-${topic}`], ['project_name', `files-${topic}`], ['project_uuid', uuid]]) db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key!, value!);
  seedReadyFiles(db, [`quillon gantry ${topic} overview`, `quillon ordinary ${topic} notes`, `gantry ${topic} ledger detail`, `unrelated ${topic} appendix`]);
  arrange(db, 'files', 'active');
  const producer = fake8b();
  await drainSpaceFamilies(db, producer, { owner: 'cp125d', resolver: resolverFor(producer) });
  return db;
}
/** As cp125-read-path.test.ts: no handle to a remote may be left open by the code under test (20 x 50 ms, no GC between). */
function renameWhenFree(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt >= 20) throw error; Bun.sleepSync(50); }
  }
}
async function world() {
  const root = createIsolatedTestDir('cp125-file-turns-'), fed = openFederation(root); owned.add(fed);
  const files: string[] = [];
  for (const [uuid, name, topic] of [[R1, 'remote-a', 'harbour'], [R2, 'remote-b', 'ledger']] as const) {
    const project = join(root, name); mkdirSync(join(project, '.state'), { recursive: true });
    const file = join(project, '.state', 'sams.db'), build = join(root, `${name}.build.db`); files.push(file);
    const db = await fileHome(build, uuid, topic); // built elsewhere, then copied in: only the code under test opens `file`
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.exec('PRAGMA journal_mode = DELETE'); db.close(); owned.delete(db);
    copyFileSync(build, file); copyFileSync(build, `${file}.pristine`);
    registerProject(fed, uuid, project, name);
  }
  const home = await fileHome(':memory:', HOME, 'gantry');
  const reset = () => { Bun.gc(true); for (const f of files) { renameWhenFree(f, `${f}.moved`); renameSync(`${f}.moved`, f); copyFileSync(`${f}.pristine`, f); } };
  return { fed, home, files, reset };
}
const query = (text = 'quillon gantry') => Object.assign(fake8b(), { async embedQueryAttributed() {
  return { vector: fakeVector(prepareDocumentForSpace(text, 'tq1')), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION }; } });
const CTX = { project_id: 'files-gantry', project_uuid: HOME };
const ALL = { query: 'quillon gantry', cross_project: true, project_ids: [HOME, R1, R2], max_results: 6 };
async function call(w: Awaited<ReturnType<typeof world>>, params: Record<string, unknown>) {
  const provider = query(String(params.query));
  return JSON.stringify(await executeFileSearchAsync(w.home, params as any, provider, CTX, w.fed, undefined, resolverFor(provider)));
}

describe('CP-stm-125 D: turns between homes', () => {
  test('a cross-project call turns once before each home past the slice, never with an unexpired slice; the page is the same', async () => {
    const w = await world();
    const turns = spyOn(loopYield, 'yieldToLoop'); spies.push(turns);
    loopYield.LOOP_YIELD.sliceMs = 1e9; const none = await call(w, ALL);
    expect(turns).toHaveBeenCalledTimes(0);
    loopYield.LOOP_YIELD.sliceMs = 0; const every = await call(w, ALL);
    expect(turns).toHaveBeenCalledTimes(3);
    expect(every).toBe(none);
    const out = JSON.parse(every);
    const searched = out.sources.searched.map((s: any) => s.project_id);
    expect(searched).toHaveLength(3); expect(searched).toEqual(expect.arrayContaining([R1, R2]));
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.sources.searched.every((s: any) => s.search === 'hybrid')).toBe(true); // the 8B meaning arm ran in every home
  });

  test('confusable negatives: no turn for a local call, a federated one-home call, or while the home has a transaction open', async () => {
    const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
    const turns = spyOn(loopYield, 'yieldToLoop'); spies.push(turns);
    await call(w, { query: 'quillon gantry', max_results: 6 });
    expect(turns).toHaveBeenCalledTimes(0);
    const one = await call(w, { query: 'quillon gantry', project_ids: [R1], max_results: 6 });
    expect(turns).toHaveBeenCalledTimes(0);
    expect(JSON.parse(one).sources.searched.map((s: any) => s.project_id)).toEqual([R1]); // a remote, not the local path
    w.home.exec('BEGIN'); try { await call(w, ALL); } finally { w.home.exec('ROLLBACK'); }
    expect(turns).toHaveBeenCalledTimes(0);
  });

  test('no turn while a remote lease the call holds has a transaction open', async () => {
    const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
    const open = scope.openSearchProject;
    const leases = spyOn(scope, 'openSearchProject').mockImplementation((project: any, source?: any) => {
      const lease = open(project, source); if (lease && project.id === R1) lease.db.exec('BEGIN'); return lease; }); spies.push(leases);
    const turns = spyOn(loopYield, 'yieldToLoop'); spies.push(turns);
    const out = JSON.parse(await call(w, ALL));
    expect(leases).toHaveBeenCalledTimes(2);
    expect(turns).toHaveBeenCalledTimes(0);
    expect(out.sources.searched).toHaveLength(3); // the held transaction only stops turns; every home is still searched
  });

  test('two calls interleaved at every boundary each equal the same call made alone', async () => {
    const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
    const a = { ...ALL }, b = { ...ALL, query: 'gantry ledger detail', max_results: 4 };
    const soloA = await call(w, a), soloB = await call(w, b);
    let inFlight = 0, overlap = 0;
    const turns = spyOn(loopYield, 'yieldToLoop').mockImplementation(async () => { if (inFlight === 2) overlap++; await new Promise(r => setTimeout(r, 0)); }); spies.push(turns);
    const run = async (p: Record<string, unknown>) => { inFlight++; try { return await call(w, p); } finally { inFlight--; } };
    const [x, y] = await Promise.all([run(a), run(b)]);
    expect(overlap).toBeGreaterThan(0);
    expect(x).toBe(soloA); expect(y).toBe(soloB);
  });

  test('a write to a remote between two homes, inside the turn, equals the same write at that boundary without a turn', async () => {
    const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
    // Before the third home's search (remote-b), another connection renames remote-b's matching file.
    const write = () => { const db = new Database(w.files[1]!); try { db.exec('PRAGMA busy_timeout = 2000');
      db.query("UPDATE project_file_manifest SET file_path = 'moved-ledger.md' WHERE file_path = 'writer.md'").run(); } finally { db.close(); } };
    const at = (mode: 'turn' | 'boundary') => { let n = 0; return spyOn(loopYield, 'yieldToLoop').mockImplementation(async () => {
      if (++n !== 3) return; if (mode === 'turn') { await new Promise(r => setTimeout(r, 0)); write(); } else write(); }); };
    const before = await call(w, ALL);
    const turned = at('turn'); spies.push(turned); const inTurn = await call(w, ALL); turned.mockRestore();
    w.reset();
    const plain = at('boundary'); spies.push(plain); const atBoundary = await call(w, ALL); plain.mockRestore();
    expect(inTurn).toBe(atBoundary);
    expect(inTurn).not.toBe(before);
    expect(inTurn).toContain('moved-ledger.md');
    w.reset();
  });

  test('every remote lease is closed when the call returns, with one home turning and with several', async () => {
    const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
    for (const params of [{ query: 'quillon gantry', project_ids: [R2], max_results: 6 }, ALL]) {
      const out = JSON.parse(await call(w, params));
      expect(out.sources.not_searched ?? []).toEqual([]);
      for (const f of w.files) { renameSync(f, `${f}.moved`); renameSync(`${f}.moved`, f); } // first attempt, no GC
    }
  });
});

describe('CP-stm-125 C and D: turnBetweenTargets', () => {
  const clock = () => { let t = 1000; const now = spyOn(performance, 'now').mockImplementation(() => t); spies.push(now); return (ms: number) => { t += ms; }; };
  const free = [{ inTransaction: false }], busy = [{ inTransaction: false }, { inTransaction: true }];
  test('turns only with two or more targets, after the slice, with no transaction open; each turn restarts the slice', async () => {
    loopYield.LOOP_YIELD.sliceMs = 50;
    const advance = clock();
    let n = 0; const turn = async () => { n++; };
    const one = loopYield.turnBetweenTargets(1, () => free, turn);
    advance(500); await one(); expect(n).toBe(0);
    const two = loopYield.turnBetweenTargets(2, () => free, turn);
    advance(49); await two(); expect(n).toBe(0);
    advance(1); await two(); expect(n).toBe(1);
    await two(); expect(n).toBe(1);            // the slice restarted at the turn
    advance(60); await two(); expect(n).toBe(2);
    const held = loopYield.turnBetweenTargets(3, () => busy, turn);
    advance(500); await held(); expect(n).toBe(2);
  });
});
