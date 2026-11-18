/** CP114 query selection: legacy nomic keeps this computer's query identity; only OWL binds an exact requested space. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider, SearchOutput } from '../../src/types.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { QWEN3_8B_ATTRIBUTION, registerVectorSpace, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { readStateVectors, resetStateVectorCache, stateSpaces } from '../../src/embedding/state-vectors.js';
import { prepareStateSearch } from '../../src/read/search-owl-production.js';
import { hybridSearch, type SearchCallObservation, type StateSearchPage } from '../../src/read/search.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import * as observationLog from '../../src/plugin/search-observations.js';
import { addEntry, arrange, fake8b, fakeVector, migratedDb, Q, QWEN_MODEL_ID, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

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

// Local planning fault boundary: raw exceptions take frozen L1; settled refusals/misses keep the normal ladder.
// Exercise the real wrapper/recorder, not a hand-built A2 payload or simulated ranker observation.
const RAW_FAULT = 'CP114_RAW_QUERY_FAULT';
const BOUNDARY_INPUT = { query: 'quillon', cross_project: false, max_results: 10, include_scoring: true };
const BOUNDARY_UUID = 'c1140000-0000-4000-8000-0000000000f1';
type NativePage = SearchOutput & { error?: string; search_ref: string };
interface RecordedSearch {
  family: string; route: string; regime?: string; regime_reason?: { reason: string; detail?: string };
  targets: Array<{ project_id: string; family: string; path: string; fallback: string | null }>;
  page: Array<{ canonical_id: string; final_score: number | null }>;
  total_matches: number; error_code: string | null; owl?: unknown;
}
async function recordedSearch(db: Database, p: EmbeddingProvider) {
  const path = createIsolatedTestDir('cp114-query-boundary-'), sessionId = 'ses_cp114_query_boundary';
  const put = db.query('INSERT INTO project_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const [key, value] of [['project_id', 'fixture-home'], ['project_uuid', BOUNDARY_UUID], ['project_name', 'fixture-home'],
    ['session_counter', '25'], ['primary_session_counter', '0'], ['backup_change_counter', '0'], ['migration_status', 'adopted']]) put.run(key!, value!);
  const sessions = new SessionManager();
  const session = sessions.getOrCreateSession(db, sessionId, path, 'build');
  const context = { project_id: 'fixture-home', project_uuid: BOUNDARY_UUID, session_index: session.context.session_index, current_phase: null };
  const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: p, vecAvailable: true, sessionManager: sessions,
    federationDb: null, sessionDb: null, projectPath: path, resolvedConfig: CONFIG_DEFAULTS });
  const recorder = spyOn(observationLog, 'recordSearchObservation'); // call through to the real logger
  try {
    const ctx = { sessionID: sessionId, messageID: 'msg_cp114_query_boundary', agent: 'build', directory: path, worktree: path,
      abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
    const out = JSON.parse(await tools.sams_search.execute(BOUNDARY_INPUT as never, ctx as never)) as NativePage;
    expect(out.error).toBeUndefined();
    expect(out.results.length).toBeGreaterThan(0);
    expect(recorder).toHaveBeenCalledTimes(1);
    expect(recorder.mock.results[0]!.value).toBe(true); // no silent best-effort append loss
    const observed = recorder.mock.calls[0]![1];
    const rows = db.query<{ observation_id: string; payload_version: number; payload_json: string }, []>(
      "SELECT observation_id,payload_version,payload_json FROM search_observations WHERE kind='search' ORDER BY event_seq").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload_version).toBe(6); // CP-stm-120 v4, CP-stm-125 v5 and CP-stm-132 v6 are additive over v3
    expect(out.search_ref).toBe(`${BOUNDARY_UUID}/${rows[0]!.observation_id}`);
    const payload = JSON.parse(rows[0]!.payload_json) as RecordedSearch;
    expect(payload).toMatchObject({ route: 'ranked', total_matches: out.total_matches, error_code: null });
    expect(payload.targets).toHaveLength(1);
    expect(payload.page.map(row => row.canonical_id)).toEqual(out.results.map(row => row.entry_id));
    const recordedScores: Array<number | null | undefined> = payload.page.map(row => row.final_score);
    expect(recordedScores).toEqual(out.results.map(row => row.score));
    return { out, observed, payload, context };
  } finally { recorder.mockRestore(); }
}

function queryFault(space: 'nomic' | '8b', outcome: 'throw' | 'refused' | 'service_starting') {
  const calls: unknown[][] = [];
  const p: EmbeddingProvider = { embeddingMode: 'gpu', dimensions: space === '8b' ? 1024 : 768,
    modelId: space === '8b' ? QWEN_MODEL_ID : 'nomic-embed-text-v1.5', embedDocument: async () => null,
    embedQuery: async (...args) => { calls.push(['unattributed', ...args]); throw new Error('unexpected unattributed retry'); },
    embedQueryAttributed: async (...args) => {
      calls.push(args);
      if (outcome === 'throw') throw new Error(RAW_FAULT);
      return { vector: null, binding: null, attribution: null, miss: outcome };
    } };
  if (space === '8b') tagSpaceProvider(p, Q.spaceId);
  return { p, calls };
}
function nomicBoundaryHome() {
  const db = fresh(); legacyHome(db);
  for (const content of ['quillon ledger policy', 'quillon audit trail', 'unrelated nebula']) addEntry(db, content);
  return db;
}

for (const space of ['nomic', '8b'] as const) {
  test(`raw local ${space} query throw returns the frozen L1 page once and records the fault in actual A2 v3`, async () => {
    const db = space === '8b' ? (await eightHome()).db : nomicBoundaryHome();
    const failing = queryFault(space, 'throw'), nomic = provider();
    let resolve: ReturnType<typeof spyOn> | undefined;
    if (space === '8b') { resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: failing.p }); spies.push(resolve); }
    const value = await recordedSearch(db, space === '8b' ? nomic.p : failing.p);
    expect(failing.calls).toEqual([space === '8b' ? ['quillon', { foregroundPatienceMs: 25_000 }] : ['quillon']]);
    expect(nomic.calls()).toBe(0); // a raw selected-8B throw is not a nomic ladder retry
    if (resolve) { expect(resolve).toHaveBeenCalledTimes(1); expect(resolve.mock.calls[0]![1]).toBe(Q.spaceId); }
    expect(value.observed.targets[0]!.observation).toMatchObject({ family: 'l1', path: 'lists', fallback: `embedding: ${RAW_FAULT}` });
    expect(value.payload.targets[0]).toMatchObject({ family: 'l1', path: 'lists', fallback: `embedding: ${RAW_FAULT}` });
    expect(value.payload.regime).toBe('b2c-words');
    expect(value.payload.owl).toBeUndefined();
    // The successful fallback's top-level error_code stays null; the actual target carries the exact fault marker.
    const reference = await hybridSearch(db, BOUNDARY_INPUT, null, value.context, true, undefined, undefined, undefined, { family: 'l1' });
    const rows = (out: SearchOutput) => out.results.map(row => ({ entry_id: row.entry_id, score: row.score, scoring_breakdown: row.scoring_breakdown }));
    expect(value.out.results[0]!.score).toBeGreaterThan(0);
    expect(value.out.results[0]!.scoring_breakdown).toBeDefined();
    expect(rows(value.out)).toEqual(rows(reference));
    expect(value.out.total_matches).toBe(reference.total_matches);
    expect(failing.calls).toHaveLength(1);
  });
}

for (const outcome of ['refused', 'service_starting'] as const) {
  const reason = { reason: 'query_embedding_missed', detail: outcome } as const;
  test(`settled nomic ${outcome} keeps B2c words and its reason, not the raw-throw L1 boundary`, async () => {
    const db = nomicBoundaryHome(), settled = queryFault('nomic', outcome);
    const value = await recordedSearch(db, settled.p);
    expect(settled.calls).toEqual([['quillon']]);
    expect(value.observed).toMatchObject({ family: 'b2c', regime: 'b2c-words', regimeReason: reason });
    expect(value.observed.targets[0]!.observation).toMatchObject({ family: 'b2c', fallback: null });
    expect(value.payload).toMatchObject({ family: 'b2c', regime: 'b2c-words', regime_reason: reason });
    expect(value.payload.targets[0]).toMatchObject({ family: 'b2c', fallback: null });
    expect(value.payload.owl).toBeUndefined();
    expect(value.out.meaning_skipped).toEqual(reason);
  });

  for (const nomicServes of [true, false]) {
    test(`settled selected 8B ${outcome} keeps ${nomicServes ? 'maintained nomic' : 'OWL words'} ladder and original reason, never L1`, async () => {
      const { db } = await eightHome(), selected = queryFault('8b', outcome), nomic = provider();
      // A differently classified last miss must not erase the selected 8B provider's first reason.
      const lastMiss = queryFault('nomic', outcome === 'refused' ? 'service_starting' : 'refused');
      const resolve = spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: selected.p }); spies.push(resolve);
      const value = await recordedSearch(db, nomicServes ? nomic.p : lastMiss.p);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve.mock.calls[0]![1]).toBe(Q.spaceId);
      expect(selected.calls).toEqual([['quillon', { foregroundPatienceMs: 25_000 }]]);
      expect(nomic.calls()).toBe(nomicServes ? 1 : 0);
      expect(lastMiss.calls).toEqual(nomicServes ? [] : [['quillon']]);
      const regime = nomicServes ? 'b2c-nomic' : 'owl-words', family = nomicServes ? 'b2c' : 'owl';
      expect(value.observed).toMatchObject({ family, regime, regimeReason: reason });
      expect(value.observed.targets[0]!.observation).toMatchObject({ family, fallback: null });
      expect(value.payload).toMatchObject({ family, regime, regime_reason: reason });
      expect(value.payload.targets[0]).toMatchObject({ family, fallback: null });
      if (nomicServes) expect(value.payload.owl).toBeUndefined();
      else {
        expect(value.out.meaning_skipped).toEqual(reason);
        expect(value.payload.owl).toMatchObject({ lane: { selected: 0, delivered: 0, rows: [] } });
      }
    });
  }
}
