/**
 * CP-stm-120 M2: search timing and OWL corpus telemetry (A2 payload v4, sams_status), through the real native tool,
 * the real OWL production path over a migrated database with 8B vectors, and the real A2 recorder.
 * Author: Partner-Opus (ses_e5fe16f8affeDudFhH2t2B66Za) 2026-11-03T02:30-06:00
 *  - queryVector reports the provider's settle time once per call (success or miss), never on a throw;
 *  - a served OWL call records timing { query_vector_ms, rank_ms, present_ms } and its target's corpus use:
 *    cold on a new handle's first call, trusted on an unchanged second, rebuilt after an over-budget eviction (evicted: true);
 *  - an OWL pass with the corpus off records { state: 'uncached' } only;
 *  - a call that requests no query vector records query_vector_ms null and no corpus use;
 *  - owlCorpusStatus reports retained corpora, budgets and eviction counts;
 *  - the returned page text is the same with and without the timing (telemetry only).
 *
 *   bun run test -- tests/read/cp120-telemetry.test.ts
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../../src/types.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { queryVector } from '../../src/embedding/query.js';
import { QWEN3_8B_ATTRIBUTION, registerVectorSpace, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { readStateVectors, resetStateVectorCache } from '../../src/embedding/state-vectors.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { __testOnlyOwlCorpusBudgets, OWL_CORPUS, owlCorpusReset, owlCorpusStatus } from '../../src/read/search-owl-corpus.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { addEntry, arrange, fake8b, fakeVector, migratedDb, Q, QWEN_MODEL_ID, resolverFor } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const dbs: Database[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
  __testOnlyOwlCorpusBudgets(); owlCorpusReset(); resetStateVectorCache(); resetSpaceHealthForTests();
  for (const db of dbs.splice(0)) db.close();
});
const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'foreign-home-nomic-files', tokenizerArtifactManifest: 'same-tokenizer' };
const UUID = 'c1200000-0000-4000-8000-0000000000a2';

async function eightHome() {
  const db = migratedDb(); dbs.push(db);
  const space = spaceFromAttribution(ATTR)!;
  registerVectorSpace(db, space);
  db.query("INSERT INTO vector_table_spaces(vec_table,space_id,declared_at) VALUES ('vec_state_entries',?,datetime('now')) ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id").run(space.spaceId);
  db.query("UPDATE vector_consumers SET active_space=? WHERE consumer='state'").run(space.spaceId);
  const ids = Array.from({ length: 20 }, (_, i) => addEntry(db, `quillon fixture entry ${i} ${'ledger balance '.repeat(i + 1)}`));
  arrange(db, 'state', 'active');
  const documents = fake8b();
  await drainSpaceFamilies(db, documents, { owner: 'cp120-test', resolver: resolverFor(documents) });
  expect(readStateVectors(db, Q, ids.map(id => ({ id }))).ok).toBe(true);
  return db;
}
/** A served 8B query provider that takes `delayMs` to answer. */
function eightQuery(delayMs: number) {
  const p: EmbeddingProvider = { embeddingMode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID,
    embedDocument: async () => null, embedQuery: async () => null,
    embedQueryAttributed: async () => { await Bun.sleep(delayMs);
      return { vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION }; } };
  tagSpaceProvider(p, Q.spaceId);
  spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
  return p;
}
function nativeTool(db: Database, p: EmbeddingProvider) {
  const path = createIsolatedTestDir('cp120-telemetry-'), sessionId = 'ses_cp120_telemetry';
  const put = db.query('INSERT INTO project_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const [key, value] of [['project_id', 'fixture-home'], ['project_uuid', UUID], ['project_name', 'fixture-home'],
    ['session_counter', '25'], ['primary_session_counter', '0'], ['backup_change_counter', '0'], ['migration_status', 'adopted']]) put.run(key!, value!);
  const sessions = new SessionManager();
  sessions.getOrCreateSession(db, sessionId, path, 'build');
  const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: p, vecAvailable: true, sessionManager: sessions,
    federationDb: null, sessionDb: null, projectPath: path, resolvedConfig: CONFIG_DEFAULTS });
  let message = 0;
  return async (args: Record<string, unknown>) => {
    const ctx = { sessionID: sessionId, messageID: `msg_cp120_${++message}`, agent: 'build', directory: path, worktree: path,
      abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
    const text = await tools.sams_search.execute(args as never, ctx as never);
    const row = db.query<{ payload_version: number; payload_json: string }, []>(
      "SELECT payload_version, payload_json FROM search_observations WHERE kind='search' ORDER BY event_seq DESC LIMIT 1").get()!;
    return { text, version: row.payload_version, payload: JSON.parse(row.payload_json) as Record<string, any> };
  };
}

test('queryVector reports the settle time once on a vector or a miss, and not on a throw', async () => {
  const seen: number[] = [];
  const make = (outcome: 'vector' | 'miss' | 'throw'): EmbeddingProvider => ({ embeddingMode: 'gpu', dimensions: 4, modelId: 'nomic-embed-text-v1.5',
    embedDocument: async () => null, embedQuery: async () => null,
    embedQueryAttributed: async () => { await Bun.sleep(25); if (outcome === 'throw') throw new Error('boom');
      return outcome === 'miss' ? { vector: null, binding: null, attribution: null, miss: 'timeout' }
        : { vector: new Float32Array([1, 0, 0, 0]), binding: 'webgpu/fp16', attribution: ATTR }; } });
  await queryVector(make('vector'), 'q', 'sams_search', { onElapsed: ms => seen.push(ms), logMiss: () => {} });
  await queryVector(make('miss'), 'q', 'sams_search', { onElapsed: ms => seen.push(ms), logMiss: () => {} });
  await expect(queryVector(make('throw'), 'q', 'sams_search', { onElapsed: ms => seen.push(ms), logMiss: () => {} })).rejects.toThrow('boom');
  expect(seen).toHaveLength(2);
  for (const ms of seen) expect(ms).toBeGreaterThanOrEqual(20);
});

test('a served OWL call records timing and its corpus use: cold, trusted, revalidated after a write, rebuilt after eviction', async () => {
  const db = await eightHome();
  const search = nativeTool(db, eightQuery(30));
  const first = await search({ query: 'quillon ledger', max_results: 10 });
  expect(first.version).toBe(6); // CP-stm-125 v5 is additive over v4; CP-stm-132 v6 over v5
  expect(first.payload.regime).toBe('owl');
  const t1 = first.payload.timing;
  expect(t1.query_vector_ms).toBeGreaterThanOrEqual(25); // the provider's 30 ms wait, measured, not inferred
  expect(t1.rank_ms).toBeGreaterThanOrEqual(0);
  expect(t1.present_ms).toBeGreaterThanOrEqual(0);
  expect(first.payload.targets[0].owl_corpus).toMatchObject({ state: 'cold', new_handle: true, evicted: false });
  expect(first.payload.targets[0].owl_corpus.rows_built).toBeGreaterThanOrEqual(20);
  expect(first.payload.targets[0].owl_corpus.est_mib).toBeGreaterThan(0);
  expect(first.payload.presentation.displaced_for_lane).toBe(0);
  const second = await search({ query: 'quillon ledger', max_results: 10 });
  expect(second.payload.targets[0].owl_corpus).toMatchObject({ state: 'trusted', new_handle: false, rows_built: 0, evicted: false });
  expect(second.text.replace(/"search_ref":"[^"]*"/, '')).toBe(first.text.replace(/"search_ref":"[^"]*"/, '')); // telemetry only
  // the confusable twin of trusted: any write to state_entries between calls (here one that changes no value) forces revalidation
  db.run('UPDATE state_entries SET confidence = confidence WHERE id = (SELECT MIN(id) FROM state_entries)');
  const third = await search({ query: 'quillon ledger', max_results: 10 });
  expect(third.payload.targets[0].owl_corpus).toMatchObject({ state: 'revalidated', new_handle: false, rows_built: 0, evicted: false });
  expect(owlCorpusStatus()).toMatchObject({ projects: 1, budgets: { project_mib: 96, total_mib: 256 }, calls: { cold: 1, rebuilt: 0, trusted: 1, revalidated: 1 },
    evictions: { over_project_budget: 0, over_total_budget: 0 } });
  // the eviction cliff: a corpus over the project budget is dropped before the call (rebuilt: every row built again) and not kept after it
  __testOnlyOwlCorpusBudgets(1, 256 * 1024 * 1024);
  for (let i = 0; i < 2; i++) {
    const over = await search({ query: 'quillon ledger', max_results: 10 });
    expect(over.payload.targets[0].owl_corpus).toMatchObject({ state: 'rebuilt', new_handle: false, rows_built: first.payload.targets[0].owl_corpus.rows_built, evicted: true });
  }
  // the retained corpus dropped before the first such call, then each call's own corpus after it
  expect(owlCorpusStatus()).toMatchObject({ projects: 0, calls: { cold: 1, rebuilt: 2 }, evictions: { over_project_budget: 3, over_total_budget: 0 } });
  // back under budget: the next call is rebuilt once more (its corpus was dropped after the last call), then retained and trusted
  __testOnlyOwlCorpusBudgets();
  expect((await search({ query: 'quillon ledger', max_results: 10 })).payload.targets[0].owl_corpus).toMatchObject({ state: 'rebuilt', evicted: false });
  expect((await search({ query: 'quillon ledger', max_results: 10 })).payload.targets[0].owl_corpus).toMatchObject({ state: 'trusted', rows_built: 0 });
});

test('an OWL pass that ranks without the retained corpus reports state uncached and nothing else', async () => {
  const db = await eightHome();
  const search = nativeTool(db, eightQuery(0));
  const mode = OWL_CORPUS.mode;
  OWL_CORPUS.mode = 'off';
  try {
    const off = await search({ query: 'quillon ledger', max_results: 10 });
    expect(off.payload.regime).toBe('owl');
    expect(off.payload.targets[0].owl_corpus).toEqual({ state: 'uncached' });
    expect(owlCorpusStatus()).toMatchObject({ projects: 0, calls: { cold: 0, rebuilt: 0, trusted: 0, revalidated: 0 } });
  } finally { OWL_CORPUS.mode = mode; }
});

test('a call that requests no query vector records query_vector_ms null and no corpus use', async () => {
  const db = await eightHome();
  const search = nativeTool(db, eightQuery(0));
  const metadata = await search({ type: 'observation', max_results: 5 });
  expect(metadata.payload.route).toBe('metadata');
  expect(metadata.payload.timing).toMatchObject({ query_vector_ms: null });
  expect(metadata.payload.targets.every((t: Record<string, unknown>) => !('owl_corpus' in t))).toBe(true);
});
