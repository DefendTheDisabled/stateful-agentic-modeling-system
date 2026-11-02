/** CP114 F1/F8: real request-wide planning/ranking; fault spies change only an open or the phase-2 accessor result.
 * Every database is a newly initialized supervisor-isolated fixture. No model, inherited store or filesystem-open quirk.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openFederation, registerProject } from '../../src/core/federation.js';
import * as scopeModule from '../../src/core/search-scope.js';
import * as accessor from '../../src/embedding/state-vectors.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { QWEN3_8B_ATTRIBUTION, registerVectorSpace } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { hybridSearch, type SearchCallObservation, type StateSearchPage } from '../../src/read/search.js';
import { owlCorpusReset } from '../../src/read/search-owl-corpus.js';
import * as production from '../../src/read/search-owl-production.js';
import type { EmbeddingProvider, SearchInput } from '../../src/types.js';
import { addEntry, arrange, fake8b, fakeVector, migratedDb, Q, QWEN_MODEL_ID, resolverFor } from '../fixtures/cp108-families.js';
import { attributeTestProvider, TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const LOCAL = 'c1140000-0000-4000-8000-0000000000f1';
const BAD = 'c1140000-0000-4000-8000-0000000000f2';
const GOOD = 'c1140000-0000-4000-8000-0000000000f3';
const CTX = { project_id: LOCAL, project_uuid: LOCAL, session_index: 1, current_phase: null };
const opened = new Set<Database>(), spies: { mockRestore(): void }[] = [];
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const db of opened) db.close(); opened.clear();
  accessor.resetStateVectorCache(); resetSpaceHealthForTests(); owlCorpusReset();
});

function identity(db: Database, id: string, name: string) {
  for (const [key, value] of [['project_uuid', id], ['project_id', name], ['project_name', name]])
    db.query('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key!, value!);
}
async function world() {
  const root = createIsolatedTestDir('cp114-fault-paths-'), fed = own(openFederation(root));
  const homes = new Map<string, { db: Database; path: string }>();
  for (const [id, name] of [[LOCAL, 'local'], [BAD, 'bad'], [GOOD, 'good']] as const) {
    const dir = join(root, name); mkdirSync(join(dir, '.state'), { recursive: true });
    const path = join(dir, '.state', 'sams.db'), db = own(migratedDb(path)); identity(db, id, name);
    for (let i = 0; i < 20; i++) {
      const rowid = addEntry(db, `quillon fixture ${name} entry ${i}`);
      db.query('UPDATE state_entries SET entry_id=? WHERE id=?').run(`${id}:${rowid}`, rowid);
    }
    arrange(db, 'state', 'active');
    const documents = fake8b();
    await drainSpaceFamilies(db, documents, { owner: 'cp114-fault-test', resolver: resolverFor(documents) });
    expect(accessor.readStateVectors(db, Q, [{ id: 1 }]).ok).toBe(true);
    homes.set(id, { db, path });
    if (id !== LOCAL) registerProject(fed, id, dir, name);
  }
  return { fed, homes, local: homes.get(LOCAL)!.db };
}
type QueryMode = 'serve' | 'miss' | 'throw';
function queryProvider() {
  let mode: QueryMode = 'serve';
  const calls: unknown[][] = [];
  const p: EmbeddingProvider = { embeddingMode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID,
    embedDocument: async () => null, embedQuery: async () => null,
    embedQueryAttributed: async (...args) => {
      calls.push(args);
      if (mode === 'throw') throw new Error('injected call-level query failure');
      return mode === 'miss' ? { vector: null, binding: null, attribution: null, miss: 'service_starting' }
        : { vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION };
    } };
  tagSpaceProvider(p, Q.spaceId);
  const resolver = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }); spies.push(resolver);
  return { p, calls, resolver, mode: (value: QueryMode) => { mode = value; } };
}
async function invoke(w: Awaited<ReturnType<typeof world>>, p: EmbeddingProvider, input: Partial<SearchInput> = {}, page: StateSearchPage = {}) {
  const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] };
  const out = await hybridSearch(w.local, { query: 'quillon', cross_project: true, max_results: 100, ...input }, p, CTX,
    true, w.fed, undefined, undefined, undefined, observation, undefined, page);
  return { out, observation, page };
}

type OpenMode = 'healthy' | 'throw' | 'transient' | 'missing';
function observeOpens(mode: OpenMode) {
  const original = scopeModule.openSearchProject, attempts = new Map<string, number>();
  const leases: { id: string; close: ReturnType<typeof spyOn<Database, 'close'>> }[] = [];
  const open = spyOn(scopeModule, 'openSearchProject').mockImplementation(project => {
    const attempt = (attempts.get(project.id) ?? 0) + 1; attempts.set(project.id, attempt);
    if (project.id === BAD) {
      if (mode === 'missing') return null;
      if (mode === 'throw' || (mode === 'transient' && attempt === 1)) throw new Error('injected plan open failure');
    }
    const lease = original(project);
    if (lease) {
      own(lease.db);
      const close = lease.db.close.bind(lease.db);
      const observed = spyOn(lease.db, 'close').mockImplementation((...args) => {
        try { return close(...args); } finally { opened.delete(lease.db); }
      });
      spies.push(observed); leases.push({ id: project.id, close: observed });
    }
    return lease;
  });
  spies.push(open);
  return { attempts, leases, open };
}
function closedOnce(read: ReturnType<typeof observeOpens>, expected: string[]) {
  expect(read.leases.map(lease => lease.id).sort()).toEqual(expected.sort());
  for (const lease of read.leases) expect(lease.close).toHaveBeenCalledTimes(1);
}

for (const mode of ['healthy', 'throw', 'transient', 'missing'] as const) {
  test(`F1 plan open ${mode}: keep healthy homes, metadata placeholder and exactly-once lease closure; no retry`, async () => {
    const w = await world(), q = queryProvider(), page: StateSearchPage = {};
    // The same real request first proves the otherwise-bad home is healthy/OWL and fills the reused page container.
    const baseline = await invoke(w, q.p, {}, page);
    expect(page.regime).toBe('owl'); expect(page.owl).toBeDefined();
    expect(baseline.out.results).toHaveLength(60);
    const read = observeOpens(mode), plan = spyOn(production, 'prepareStateSearch'); spies.push(plan);
    const value = await invoke(w, q.p, {}, page);
    expect(read.attempts.get(BAD)).toBe(1); expect(read.attempts.get(GOOD)).toBe(1);
    expect(plan).toHaveBeenCalledTimes(1);
    const homes = plan.mock.calls[0]![0]; expect(homes.map(home => home.projectId)).toEqual([LOCAL, BAD, GOOD]);
    const searched = value.out.sources!.searched.map(home => home.project_id).sort();
    if (mode === 'healthy') {
      expect(value.out).toEqual(baseline.out); expect(searched).toEqual([LOCAL, BAD, GOOD].sort());
      expect(page.regime).toBe('owl'); expect(value.out.space_metadata_unavailable).toBeUndefined();
      expect(value.out.sources!.not_searched).toBeUndefined(); closedOnce(read, [BAD, GOOD]);
    } else {
      expect(searched).toEqual([LOCAL, GOOD].sort()); expect(value.out.results).toHaveLength(40);
      expect(value.out.results.some(row => row.project_id === BAD)).toBe(false);
      expect(value.out.sources!.not_searched).toEqual([{ given: 'bad', project_id: BAD, project: 'bad',
        reason: mode === 'missing' ? 'unavailable' : 'error' }]);
      expect(homes.find(home => home.projectId === BAD)).toMatchObject({ meaning: false, unavailable: true });
      expect(value.out.space_metadata_unavailable).toEqual([{ project_id: BAD, reason: 'unavailable' }]);
      expect(page.regime).toBe('b2c-words'); // Dropping the unavailable home would incorrectly regain OWL.
      expect(page.owl).toBeUndefined(); expect(page.laneParents).toBeUndefined(); closedOnce(read, [GOOD]);
    }
  });
}

for (const mode of ['healthy', 'transient'] as const) {
  test(`F1 ${mode} open does not catch/retry a call-level provider throw; every held healthy lease still closes once`, async () => {
    const w = await world(), q = queryProvider(), read = observeOpens(mode); q.mode('throw');
    await expect(invoke(w, q.p)).rejects.toThrow('injected call-level query failure');
    expect(q.calls).toHaveLength(1); expect(read.attempts.get(BAD)).toBe(1); expect(read.attempts.get(GOOD)).toBe(1);
    closedOnce(read, mode === 'healthy' ? [BAD, GOOD] : [GOOD]);
  });
}

for (const mode of ['healthy', 'refused', 'words', 'empty'] as const) {
  test(`F8 real production ${mode}: sources report the evaluated meaning arm, not the shared query's mere presence`, async () => {
    const w = await world(), q = queryProvider(); if (mode === 'words') q.mode('miss');
    const original = accessor.readStateVectors, counts = new Map<string, number>();
    const badPath = resolve(w.homes.get(BAD)!.path).toLowerCase();
    const reader = spyOn(accessor, 'readStateVectors').mockImplementation((db, space, rows) => {
      if (rows.length) {
        const path = resolve(db.filename).toLowerCase(), n = (counts.get(path) ?? 0) + 1; counts.set(path, n);
        // P1 is healthy. Only this home's P2 read is refused, despite a served, non-null shared 8B query.
        if (mode === 'refused' && path === badPath && n === 2) return { ok: false, reason: 'checking' };
      }
      return original(db, space, rows);
    });
    const plan = spyOn(production, 'prepareStateSearch'); spies.push(reader, plan);
    const value = await invoke(w, q.p, mode === 'empty' ? { type: 'decision' } : {});
    const selected = await (plan.mock.results[0]!.value as ReturnType<typeof production.prepareStateSearch>);
    expect(selected.regime).toBe(mode === 'words' ? 'owl-words' : 'owl');
    expect(value.out.sources!.not_searched).toBeUndefined(); expect(value.out.sources!.searched).toHaveLength(3);
    expect(value.out.results.length).toBe(mode === 'empty' ? 0 : 60);
    for (const id of [LOCAL, BAD, GOOD]) {
      const source = value.out.sources!.searched.find(home => home.project_id === id)!;
      const target = value.observation.targets.find(home => home.project_id === id)!.observation!;
      const meaning = mode !== 'words' && !(mode === 'refused' && id === BAD);
      expect(source.search).toBe(meaning ? 'hybrid' : 'keyword');
      expect(target.owl!.meaning).toBe(meaning); expect(target.regime).toBe(meaning ? 'owl' : 'owl-words');
      if (mode === 'refused' && id === BAD) {
        expect(source.meaning).toEqual({ status: 'skipped', reason: 'checking' });
        expect(target.regime_reason).toEqual({ reason: 'checking' });
      } else if (mode === 'words') {
        expect(source.meaning).toEqual({ status: 'skipped', reason: 'query_embedding_missed' });
        expect(target.regime_reason).toEqual({ reason: 'query_embedding_missed', detail: 'service_starting' });
      } else { expect(source.meaning).toBeUndefined(); expect(target.regime_reason).toBeUndefined(); }
      if (mode === 'empty') expect(target.total_matches).toBe(0); // Healthy-empty meaning remains a successful arm.
    }
    if (mode === 'words' || mode === 'empty') expect(counts.size).toBe(0);
    else { expect(counts.size).toBe(3); for (const n of counts.values()) expect(n).toBe(2); }
    if (mode === 'words') expect(selected.query.vector).toBeNull();
    else {
      expect(q.calls).toHaveLength(1); expect(selected.query.vector?.length).toBe(1024);
      expect(selected.query.meaning_skipped).toBeUndefined(); expect(selected.owl!.query).not.toBeNull();
      expect(value.out.meaning_skipped).toBeUndefined(); // A per-home refusal must not contaminate the selected query.
    }
  });
}

test('F8 non-OWL healthy-empty B2c meaning keeps its hybrid source and existing observation semantics', async () => {
  const db = own(migratedDb()); identity(db, LOCAL, 'local'); registerVectorSpace(db, TEST_VECTOR_SPACE);
  db.query("INSERT INTO vector_table_spaces(vec_table,space_id) VALUES ('vec_state_entries',?) ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id").run(TEST_VECTOR_SPACE.spaceId);
  db.query("UPDATE vector_consumers SET active_space=? WHERE consumer='state'").run(TEST_VECTOR_SPACE.spaceId);
  const vector = new Float32Array(768); vector[0] = 1;
  const p = attributeTestProvider<EmbeddingProvider>({ dimensions: 768, embeddingMode: 'gpu', modelId: 'nomic-embed-text-v1.5',
    embedDocument: async () => vector, embedQuery: async () => vector });
  const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] }, page: StateSearchPage = {};
  const out = await hybridSearch(db, { query: 'quillon', cross_project: true, project_ids: [] }, p, CTX, true,
    undefined, undefined, undefined, undefined, observation, undefined, page);
  expect(out.results).toEqual([]); expect(out.total_matches).toBe(0); expect(out.meaning_skipped).toBeUndefined();
  expect(page.regime).toBe('b2c-nomic'); expect(out.sources!.searched).toHaveLength(1);
  expect(out.sources!.searched[0]).toMatchObject({ project_id: LOCAL, search: 'hybrid' });
  expect(out.sources!.searched[0]!.meaning).toBeUndefined();
  expect(observation.targets[0]!.observation).toMatchObject({ family: 'b2c', regime: 'b2c-nomic', total_matches: 0 });
  expect(observation.targets[0]!.observation!.owl).toBeUndefined();
});
