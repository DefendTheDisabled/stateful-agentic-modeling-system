/** CP-stm-125 read-path fixes, cross-project OWL side: A (remote lease page cache), B (phase-1 corpus telemetry), C (turns of
 * the event loop between targets), and S1's cut (vector-space.ts). Production dispatch throughout: a home and two remote
 * projects in a federation, the compiled 8B families filled by the drain with the fake 8B provider (no GPU).
 *
 * C's owed property: the yield changes when other in-process work may run, never what a pass computes. The confusables are
 * a second call interleaved at every boundary, and a write landing between two targets (realistically, inside the turn);
 * each must equal the reference in which the same write is applied at the same boundary with no turn at all, and the
 * uncached build under that history. The writes are shown to change the result, so equality is not vacuous. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation, registerProject } from '../../src/core/federation.js';
import * as loopYield from '../../src/core/loop-yield.js';
import { openSearchProject, SEARCH_LEASE_CACHE_KIB } from '../../src/core/search-scope.js';
import * as accessor from '../../src/embedding/state-vectors.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { eligibleCutSql, eligibleRowidsSql, QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { observeCoverage } from '../../src/embedding/vector-coverage.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { hybridSearch } from '../../src/read/search.js';
import { OWL_CORPUS, owlCorpusReset } from '../../src/read/search-owl-corpus.js';
import { recordSearchObservation } from '../../src/plugin/search-observations.js';
import { SEARCH_OBSERVATION_PAYLOAD_VERSION } from '../../src/core/search-observation-schema.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const HOME = 'c1250000-0000-4000-8000-0000000000b1', R1 = 'c1250000-0000-4000-8000-0000000000b2', R2 = 'c1250000-0000-4000-8000-0000000000b3';
const HCTX = { project_id: 'owl125', project_uuid: HOME, session_index: 25, current_phase: null };
const owned = new Set<Database>(), spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const db of owned) { try { db.close(); } catch { /* closed */ } }
  owned.clear(); accessor.resetStateVectorCache(); resetSpaceHealthForTests(); owlCorpusReset(); OWL_CORPUS.mode = 'token';
  loopYield.LOOP_YIELD.sliceMs = 50; observeCoverage(null);
});

async function vectorHome(file: string, uuid: string, topic: string) {
  const db = migratedDb(file); owned.add(db);
  for (const [key, value] of [['project_id', 'owl125'], ['project_name', 'owl125'], ['project_uuid', uuid]]) db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key!, value!);
  for (let i = 0; i < 14; i++) {
    const id = addEntry(db, i === 0 ? longText(`quillon gantry ${topic}`) : `quillon ${i % 3 ? 'ordinary' : 'gantry'} ${topic} fixture ${i}`);
    db.query('UPDATE state_entries SET entry_id=?, title=? WHERE id=?').run(`${uuid}:${i + 1}`, `note ${i} ${topic}`, id);
    if (i % 5 === 4) db.query("UPDATE state_entries SET invalid_at = '2026-10-01 00:00:00', epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE id = ?").run(id); // fixed times: runs compare byte for byte
  }
  arrange(db, 'state', 'active'); const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'cp125-test', resolver: resolverFor(provider) });
  return db;
}
/** The rename is reset()'s check that no handle to a remote is left open by the code under test. A handle another process
 * holds briefly is waited out for up to ~1 s, 20 x 50 ms, with no garbage collection in between: a lease the search left
 * open, or one closed with statements only the collector would finalize, still fails. */
function renameWhenFree(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt >= 20) throw error;
      Bun.sleepSync(50);
    }
  }
}
/** A home (in memory) and two remotes on disk; `reset()` restores the remotes' pristine bytes and builds a fresh home. */
async function world() {
  const root = createIsolatedTestDir('cp125-read-path-'), fed = openFederation(root); owned.add(fed);
  const remotes = [[R1, 'remote-a', 'harbour'], [R2, 'remote-b', 'ledger']] as const, files: string[] = [];
  for (const [uuid, name, topic] of remotes) {
    const project = join(root, name); mkdirSync(join(project, '.state'), { recursive: true });
    const file = join(project, '.state', 'sams.db'); files.push(file);
    // Built at a separate path and copied in: the setup connection is a plain Database that prepares more distinct
    // statements than Bun finalizes on close, so its file can stay open until garbage collection (EBUSY on a later
    // rename; evidence/cp125/raw/holder-diag2.jsonl). The remote's own file is then opened only by the code under test.
    const build = join(root, `${name}.build.db`);
    const db = await vectorHome(build, uuid, topic);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.exec('PRAGMA journal_mode = DELETE'); db.close(); owned.delete(db);
    copyFileSync(build, file); copyFileSync(build, `${file}.pristine`);
    registerProject(fed, uuid, project, name);
  }
  const p = fake8b(); p.embedQueryAttributed = async () => ({ vector: fakeVector('quillon gantry'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION });
  tagSpaceProvider(p, Q.spaceId);
  spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
  let home: Database | null = null;
  const reset = async () => {
    if (home) { home.close(); owned.delete(home); }
    Bun.gc(true);
    for (const f of files) { renameWhenFree(f, `${f}.moved`); renameSync(`${f}.moved`, f); copyFileSync(`${f}.pristine`, f); } // no handle left open
    accessor.resetStateVectorCache(); owlCorpusReset();
    home = await vectorHome(':memory:', HOME, 'gantry');
    return home;
  };
  return { fed, p, files, reset, home: () => home! };
}
const INPUT = (query = 'quillon gantry', extra: Record<string, unknown> = {}) => ({ query, cross_project: true, project_ids: [HOME, R1, R2], max_results: 6, ...extra });
async function call(w: Awaited<ReturnType<typeof world>>, input: Record<string, unknown>, observation?: any) {
  const page: any = {};
  const out = await hybridSearch(w.home(), input as any, w.p, HCTX, true, w.fed, undefined, undefined, undefined, observation, new Map(), page);
  return JSON.stringify({ out: { ...out, results: out.results.map((r: any) => ({ ...r, staleness_days: undefined })) }, owl: page.owl ?? null });
}

describe('CP-stm-125 A: remote search leases', () => {
  test('a lease opens with the 16 MB page cache; the home connection is not touched', async () => {
    const w = await world(); await w.reset();
    const project = { id: R1, name: 'remote-a', given: R1, path: join(w.files[0]!, '..', '..'), db_relative: '.state/sams.db' } as any;
    const lease = openSearchProject(project)!;
    try {
      expect(lease.db.query<{ cache_size: number }, []>('PRAGMA cache_size').get()!.cache_size).toBe(-SEARCH_LEASE_CACHE_KIB);
      expect(SEARCH_LEASE_CACHE_KIB).toBe(16_000);
    } finally { lease.db.close(); }
  });
  test('every remote lease is closed when a cross-project call returns, with one target and with several', async () => {
    const w = await world(); await w.reset();
    for (const input of [INPUT('quillon gantry', { project_ids: [R1] }), INPUT('quillon gantry', { project_ids: [R1, R2] }), INPUT()]) {
      await call(w, input);
      // No garbage collection here: a lease the call left open, or closed with statements only the collector would
      // finalize, keeps its file open and the rename fails.
      for (const f of w.files) { renameWhenFree(f, `${f}.moved`); renameSync(`${f}.moved`, f); }
    }
  });
});

describe('CP-stm-125 B: phase-1 corpus use on a cross-project call', () => {
  test('each target records its phase-1 pass (cold first; then the home trusted, each new remote lease revalidated); owl_corpus keeps the ranking pass; payload v5 stores both', async () => {
    const w = await world(); await w.reset();
    const o1: any = { targets: [] }; await call(w, INPUT(), o1);
    expect(o1.targets).toHaveLength(3);
    for (const t of o1.targets) {
      expect(t.observation.owl_corpus_phase1).toEqual({ state: 'cold', new_handle: true, rows_built: expect.any(Number), est_mib: expect.any(Number), evicted: false });
      expect(t.observation.owl_corpus_phase1.rows_built).toBeGreaterThan(0);
      expect(Object.keys(t.observation.owl_corpus).sort()).toEqual(['est_mib', 'evicted', 'new_handle', 'rows_built', 'state']);
      expect(t.observation.owl_corpus.state).toBe('trusted'); // the reading CP-120's first field read took for warm
      expect(t.observation.owl_corpus.rows_built).toBe(0);
    }
    // warm: the home's own connection trusts its token; each remote lease is a new handle, so phase 1 revalidates (nothing built)
    const o2: any = { targets: [] }; await call(w, INPUT('quillon ordinary'), o2);
    expect(o2.targets.map((t: any) => [t.observation.owl_corpus_phase1.state, t.observation.owl_corpus_phase1.new_handle, t.observation.owl_corpus_phase1.rows_built]))
      .toEqual([['trusted', false, 0], ['revalidated', true, 0], ['revalidated', true, 0]]);
    expect(o2.targets.map((t: any) => t.observation.owl_corpus.state)).toEqual(['trusted', 'trusted', 'trusted']);
    // stored as payload v5 with both keys on every target
    const db = w.home();
    expect(SEARCH_OBSERVATION_PAYLOAD_VERSION).toBe(6); // CP-stm-132 v6 is additive over v5
    expect(recordSearchObservation({ db, sessionDb: null, ownerProjectUuid: HOME, executorSessionId: 'ses_cp125', executorMessageId: null, observedAgentId: 't', surface: 'native', hostCallId: null },
      { args: INPUT(), effectiveMaxResults: 6, family: 'owl', route: 'ranked', targets: o1.targets, results: [], totalMatches: 0, text: '', errorCode: null, startedAtMs: Date.now() })).toBe(true);
    const row = db.query<{ v: number; p: string }, []>('SELECT payload_version AS v, payload_json AS p FROM search_observations ORDER BY event_seq DESC LIMIT 1').get()!;
    expect(row.v).toBe(6);
    const stored = JSON.parse(row.p).targets;
    expect(stored.map((t: any) => t.owl_corpus_phase1?.state)).toEqual(['cold', 'cold', 'cold']);
    expect(stored.map((t: any) => t.owl_corpus?.state)).toEqual(['trusted', 'trusted', 'trusted']);
  });
  test('a single-project call has no phase 1 and records none', async () => {
    const w = await world(); await w.reset();
    const o: any = { targets: [] };
    await hybridSearch(w.home(), { query: 'quillon gantry', max_results: 6 } as any, w.p, HCTX, true, w.fed, undefined, undefined, undefined, o);
    expect(o.targets).toHaveLength(1);
    expect(o.targets[0].observation.owl_corpus_phase1).toBeUndefined();
    expect(o.targets[0].observation.owl_corpus.state).toBe('cold');
  });
  test('with retention off, phase 1 says uncached as the ranking pass does', async () => {
    const w = await world(); await w.reset(); OWL_CORPUS.mode = 'off';
    const o: any = { targets: [] }; await call(w, INPUT(), o);
    for (const t of o.targets) { expect(t.observation.owl_corpus_phase1).toEqual({ state: 'uncached' }); expect(t.observation.owl_corpus).toEqual({ state: 'uncached' }); }
  });
});

describe('CP-stm-125 C: turns of the loop between targets', () => {
  test('the call turns at target boundaries only once a slice has run, and the page is the same with or without turns', async () => {
    const w = await world(); await w.reset();
    const turns = spyOn(loopYield, 'yieldToLoop'); spies.push(turns);
    loopYield.LOOP_YIELD.sliceMs = 1e9; const none = await call(w, INPUT());
    expect(turns).toHaveBeenCalledTimes(0);
    await w.reset(); loopYield.LOOP_YIELD.sliceMs = 0; const every = await call(w, INPUT());
    expect(turns).toHaveBeenCalledTimes(6); // three targets, two phases
    expect(every).toBe(none);
    const home = w.home(); turns.mockClear();
    home.exec('BEGIN'); // a caller's transaction on the home connection: no turn, so no other work runs inside it
    try { await call(w, INPUT()); } finally { home.exec('COMMIT'); }
    expect(turns).toHaveBeenCalledTimes(0);
    // A single-project call never turns, even with no slice threshold: it has no boundary between targets.
    await w.reset(); turns.mockClear();
    await hybridSearch(w.home(), { query: 'quillon gantry', max_results: 6 } as any, w.p, HCTX, true, w.fed);
    expect(turns).toHaveBeenCalledTimes(0);
    // A local call returns before the dispatcher's target loops, so it cannot see the guard; a federated call with one
    // target goes through them and still must not turn: there is no boundary between targets.
    await w.reset(); turns.mockClear();
    await call(w, INPUT('quillon gantry', { project_ids: [R1] }));
    expect(turns).toHaveBeenCalledTimes(0);
  });

  test('two calls interleaved at every boundary each equal their own call alone, cached and uncached', async () => {
    const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
    const qa = INPUT('quillon gantry'), qb = INPUT('quillon ordinary', { include_archived: true });
    await w.reset(); const a = await call(w, qa); await w.reset(); const b = await call(w, qb);
    await w.reset(); OWL_CORPUS.mode = 'off'; const aOff = await call(w, qa), bOff = await call(w, qb); OWL_CORPUS.mode = 'token';
    expect(aOff).toBe(a); expect(bOff).toBe(b);
    let overlap = 0, inFlight = 0;
    const turns = spyOn(loopYield, 'yieldToLoop').mockImplementation(async () => { if (inFlight === 2) overlap++; await new Promise(r => setTimeout(r, 0)); }); spies.push(turns);
    await w.reset();
    const run = async (input: Record<string, unknown>) => { inFlight++; try { return await call(w, input); } finally { inFlight--; } };
    const [a2, b2] = await Promise.all([run(qa), run(qb)]);
    expect(overlap).toBeGreaterThan(2); // they did interleave
    expect(a2).toBe(a); expect(b2).toBe(b);
    // and again with both calls warm
    const [a3, b3] = await Promise.all([run(qa), run(qb)]);
    expect(a3).toBe(a); expect(b3).toBe(b);
  });

  /** One write, applied at the k-th turn: inside the turn (another tool's write), or at the boundary with no turn at all. */
  const WRITES: Record<string, (w: Awaited<ReturnType<typeof world>>) => void> = {
    // the home's own connection, same process: a page row's content changes (its 8B vector provenance goes with it)
    'home, same connection': w => { w.home().query("UPDATE state_entries SET content = content || ' quillon gantry quillon gantry' WHERE entry_id = ?").run(`${HOME}:2`); },
    // a remote, through another connection (another process's write): its top row is archived
    'remote, another connection': w => { const db = new Database(w.files[0]!); try { db.exec('PRAGMA busy_timeout = 5000');
      db.query("UPDATE state_entries SET invalid_at = '2026-11-01 00:00:00', epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(`${R1}:1`); } finally { db.close(); } },
  };
  // Turns 1-3 come before the home's, remote-a's and remote-b's phase 1; turns 4-6 before their ranking passes.
  const AT: Record<string, [number, string][]> = {
    'home, same connection': [[2, 'after its phase 1, before the remotes\' phase 1'], [4, 'between the phases, before its ranking pass']],
    'remote, another connection': [[3, 'after its phase 1, before the next target\'s'], [5, 'before its ranking pass']],
  };
  for (const [name, write] of Object.entries(WRITES)) for (const [k, where] of AT[name]!) {
    test(`a write between targets (${name}, turn ${k}: ${where}) equals the same write with no turn, and the uncached build`, async () => {
      const w = await world(); loopYield.LOOP_YIELD.sliceMs = 0;
      const at = (mode: 'turn' | 'boundary') => { let n = 0; return spyOn(loopYield, 'yieldToLoop').mockImplementation(async () => {
        n++;
        if (n !== k) { await new Promise(r => setTimeout(r, 0)); return; }
        if (mode === 'boundary') { write(w); return; }       // reference: applied at the boundary, no turn
        setTimeout(() => write(w), 0);                        // realistic: runs inside this call's turn
        await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0));
      }); };
      for (const extra of [{}, { include_archived: true }]) {
        await w.reset(); const plain = await call(w, INPUT('quillon gantry', extra));
        await w.reset(); let s = at('turn'); const turned = await call(w, INPUT('quillon gantry', extra)); s.mockRestore();
        await w.reset(); s = at('boundary'); const boundary = await call(w, INPUT('quillon gantry', extra)); s.mockRestore();
        await w.reset(); OWL_CORPUS.mode = 'off'; s = at('boundary'); const uncached = await call(w, INPUT('quillon gantry', extra)); s.mockRestore(); OWL_CORPUS.mode = 'token';
        expect(turned).toBe(boundary);
        expect(uncached).toBe(boundary);
        expect(boundary).not.toBe(plain); // the write mattered
      }
    });
  }
});

describe('CP-stm-125 S1: the KNN cut skips coverage it cannot use', () => {
  test('a CP-108 family (no maintained memo): the joined cut, with no reference count spent on it', async () => {
    const db = migratedDb(); owned.add(db);
    arrange(db, 'sessions', 'active');
    const lead = set8b('sessions').lead, scope = 'SELECT id FROM session_message_embeddings WHERE session_id = ?';
    const events: string[] = []; observeCoverage(event => { events.push(event); });
    db.exec('BEGIN');
    try {
      const cut = eligibleCutSql(db, lead, Q, scope, ['ses_x']);
      expect(cut).toEqual(eligibleRowidsSql(db, lead, Q, scope, ['ses_x'])); // what coverage()'s null list led to before
      expect(events).toEqual([]); // no reference count spent on it
    } finally { db.exec('COMMIT'); }
  });
});
