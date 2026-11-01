/** CP114 query selection: legacy nomic keeps this computer's query identity; only OWL binds an exact requested space. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../../src/types.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { QWEN3_8B_ATTRIBUTION, registerVectorSpace, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { readStateVectors, resetStateVectorCache, stateSpaces } from '../../src/embedding/state-vectors.js';
import { prepareStateSearch } from '../../src/read/search-owl-production.js';
import { hybridSearch, type SearchCallObservation, type StateSearchPage } from '../../src/read/search.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { addEntry, arrange, fake8b, fakeVector, migratedDb, Q, QWEN_MODEL_ID, resolverFor, set8b } from '../fixtures/cp108-families.js';

const dbs: Database[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); resetStateVectorCache(); resetSpaceHealthForTests(); for (const db of dbs.splice(0)) db.close(); });
const fresh = () => { const db = migratedDb(); dbs.push(db); return db; };
const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'this-computer-other-nomic-files', tokenizerArtifactManifest: 'same-tokenizer' };
const SPACE = spaceFromAttribution(ATTR)!;
function legacyHome(db: Database) {
  const space = spaceFromAttribution({ ...ATTR, modelArtifactManifest: 'foreign-home-nomic-files' })!;
  registerVectorSpace(db, space);
  db.query("INSERT INTO vector_table_spaces(vec_table,space_id,declared_at) VALUES ('vec_state_entries',?,datetime('now')) ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id").run(space.spaceId);
  db.query("UPDATE vector_consumers SET active_space=? WHERE consumer='state'").run(space.spaceId);
}
function provider() {
  let calls = 0;
  const unit = () => { const v = new Float32Array(768); v[0] = 1; return v; };
  const p: EmbeddingProvider = { dimensions: 768, embeddingMode: 'gpu', modelId: 'nomic-embed-text-v1.5',
    embedDocument: async () => unit(), embedQuery: async () => { calls++; return unit(); },
    embedQueryAttributed: async () => { calls++; return { vector: unit(), binding: ATTR.binding, attribution: ATTR }; } };
  return { p, calls: () => calls };
}

test('legacy nomic query is not bound to the first home artifact identity; per-home provenance still owns compatibility', async () => {
  const db = fresh(), { p, calls } = provider();
  legacyHome(db);
  const metadata = stateSpaces(db);
  expect(Array.isArray(metadata)).toBe(true);
  expect(Array.isArray(metadata) && metadata.some(s => s.spaceId !== SPACE.spaceId && s.label.startsWith('nomic-'))).toBe(true);
  const resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }); spies.push(resolve);
  const plan = await prepareStateSearch([{ db, projectId: 'home', meaning: true }], p, 'aubergine');
  expect(calls()).toBe(1);
  expect(plan.regime).toBe('b2c-nomic');
  expect(plan.query.space?.spaceId).toBe(SPACE.spaceId);
  expect(plan.query.vector).not.toBeNull();
  expect(plan.owl).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
});

test('a nominal 8B resolver returning a nomic vector cannot run OWL; exact-space refusal then takes legacy nomic', async () => {
  const db = fresh(); legacyHome(db); arrange(db, 'state', 'active');
  expect(readStateVectors(db, Q, []).ok).toBe(true); // fixture must actually reach the 8B query branch
  const { p, calls } = provider();
  const resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }); spies.push(resolve);
  const plan = await prepareStateSearch([{ db, projectId: 'home', meaning: true }], p, 'aubergine');
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve.mock.calls[0]![1]).toBe(Q.spaceId);
  expect(calls()).toBe(2); // rejected wrong-space 8B attempt, then the real legacy query
  expect(plan.regime).toBe('b2c-nomic');
  expect(plan.query.space?.spaceId).toBe(SPACE.spaceId);
  expect(plan.owl).toBeUndefined();
  expect(plan.regimeReason).toEqual({ reason: 'space_mismatch' });
});

async function eightHome() {
  const db = fresh(); legacyHome(db);
  const ids = Array.from({ length: 20 }, (_, i) => addEntry(db, `quillon fixture entry ${i}`));
  arrange(db, 'state', 'active');
  const documents = fake8b();
  await drainSpaceFamilies(db, documents, { owner: 'cp114-test', resolver: resolverFor(documents) });
  expect(readStateVectors(db, Q, ids.map(id => ({ id }))).ok).toBe(true);
  return { db, ids };
}
function eightQuery() {
  let miss = false;
  const calls: unknown[][] = [];
  const p: EmbeddingProvider = { embeddingMode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID,
    embedDocument: async () => null, embedQuery: async () => null,
    embedQueryAttributed: async (...args) => {
      calls.push(args);
      return miss ? { vector: null, binding: null, attribution: null, miss: 'service_starting' }
        : { vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION };
    } };
  tagSpaceProvider(p, Q.spaceId);
  const resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }); spies.push(resolve);
  return { p, calls, miss: (value: boolean) => { miss = value; } };
}
async function actual(db: Database, p: EmbeddingProvider) {
  const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] };
  const page: StateSearchPage = {};
  const out = await hybridSearch(db, { query: 'quillon', cross_project: false }, p,
    { project_id: 'fixture-home', session_index: 1, current_phase: null }, true, undefined, undefined, undefined,
    undefined, observation, undefined, page);
  return { out, observation, page };
}

test('8B meaningUsable: below ten percent is quiet; ten percent is partial without changing OWL', async () => {
  const { db, ids } = await eightHome(), q = eightQuery(), lead = set8b('state').lead;
  const remove = db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?');
  remove.run(lead, ids[0]!);
  const below = await actual(db, q.p);
  expect(below.out.results.length).toBeGreaterThan(0);
  expect(below.page.regime).toBe('owl');
  expect(below.out.meaning_skipped).toBeUndefined();
  remove.run(lead, ids[1]!);
  const partial = await actual(db, q.p);
  expect(partial.page.regime).toBe('owl');
  expect(partial.out.meaning_skipped).toEqual({ reason: 'checking', scope: 'entries', partial: true });
  expect(partial.observation.targets[0]!.observation!.owl!.meaning).toBe(true);
});

test('8B meaningUsable unavailable means owl-words, not a healthy empty meaning arm or a nomic switch', async () => {
  const { db } = await eightHome(), q = eightQuery();
  db.query('DELETE FROM vector_provenance WHERE vec_table=?').run(set8b('state').lead);
  const value = await actual(db, q.p);
  expect(value.out.results.length).toBeGreaterThan(0);
  expect(value.out.meaning_skipped).toEqual({ reason: 'checking', scope: 'entries' });
  expect(value.page.regime).toBe('owl-words');
  expect(value.page.owl!.lane).toEqual([]);
  expect(value.observation).toMatchObject({ regime: 'owl-words', regime_reason: { reason: 'checking' } });
  expect(q.calls).toHaveLength(1); // maintained nomic metadata exists, but the unavailable-family verdict is words-only
});

test('a served 8B call and a patience miss discriminate through dispatch; the miss reason survives a nomic fallback', async () => {
  const { db } = await eightHome(), q = eightQuery();
  const served = await actual(db, q.p);
  expect(served.page.regime).toBe('owl');
  expect(served.observation.regime_reason).toBeUndefined();
  expect(q.calls).toEqual([['quillon', { foregroundPatienceMs: 25_000 }]]);
  // This provider models the production client's settled miss, not a second OWL timer. The CP108 client test
  // proves establishment continues after that miss; this test proves OWL's call-level routing and A2 facts.
  q.miss(true);
  const missed = await actual(db, q.p);
  expect(missed.page.regime).toBe('owl-words');
  expect(missed.observation).toMatchObject({ regime: 'owl-words', regime_reason: { reason: 'query_embedding_missed', detail: 'service_starting' } });
  expect(missed.out.meaning_skipped).toMatchObject({ reason: 'query_embedding_missed', detail: 'service_starting' });
  q.miss(false);
  expect((await actual(db, q.p)).page.regime).toBe('owl');

  q.miss(true);
  const nomic = provider();
  const fallback = await prepareStateSearch([{ db, projectId: 'fixture-home', meaning: true }], nomic.p, 'quillon');
  expect(fallback.regime).toBe('b2c-nomic');
  expect(fallback.regimeReason).toEqual({ reason: 'query_embedding_missed', detail: 'service_starting' });
  expect(fallback.query.meaning_skipped).toBeUndefined(); // nomic actually served, so no false words-only tool note
});
