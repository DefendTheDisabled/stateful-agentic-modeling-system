/** CP-stm-081 C1 rule 3: actor history comes from the real governed maintenance writer. */
import { beforeEach, afterEach, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { executeMaintenanceSQL } from '../../src/read/tools.js';
import { buildSearchReplay } from '../../src/read/search-replay.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTrace } from '../../src/read/search.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

const AS_OF = '2000-01-01T00:00:00Z';
const bound = '2000-01-01 00:00:00';
const context = { session_index: 25, current_phase: null, project_id: 'actor-fixture' };
let db: Database;
let provider: MockEmbeddingProvider;
const v = new Float32Array(768); v[0] = 1;

beforeEach(() => {
  const made = createTestDb(); db = made.db; expect(made.vecAvailable).toBe(true);
  seedProjectMeta(db, 'actor-fixture');
  provider = new MockEmbeddingProvider(); provider.registerQueryEmbedding('nebula', v);
});
afterEach(() => cleanupDb(db));

function seed(actor: string | null): string {
  const entryId = 'actor-fixture:1';
  const row = db.query<{ id: number }, [string, string | null]>(`INSERT INTO state_entries
    (entry_id, type, title, content, actor_type, actor_id, confidence, epistemic_status,
     created_at, modified_at, created_session_index, injection_priority, tags, triggers)
    VALUES (?, 'observation', 'nebula', 'nebula', 'agent', ?, 0.9, 'verified',
      '1999-01-01 00:00:00', '1999-01-01 00:00:00', 25, 'SEARCH_AVAILABLE', '[]', '["the"]') RETURNING id`
  ).get(entryId, actor)!;
  db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(row.id, v);
  attestTestVectors(db, 'vec_state_entries', [row.id]);
  return entryId;
}
function maintain(id: string, actor: string | null) {
  const result = executeMaintenanceSQL(db, {
    query: 'UPDATE state_entries SET actor_id = ? WHERE entry_id = ?', params: [actor, id],
    write_tables: ['state_entries'], affected_entry_ids: [id], max_rows: 1,
    reason: 'Isolated CP081 actor projection fixture; no live-data correction',
  }, null);
  expect(result.row_count).toBe(1); expect(result.write_audit_id).toMatch(/^wlog:/);
}
async function search(actor?: string, asOf: string | null = AS_OF) {
  let trace: SearchTrace | undefined;
  const out = await hybridSearch(db, { query: 'nebula', max_results: 10, ...(actor === undefined ? {} : { actor_id: actor }) },
    provider, context, true, null, undefined, undefined, { asOf: asOf ?? undefined, trace: t => { trace = t; } });
  expect(trace).toBeDefined();
  return { out, trace: trace! };
}

test('maintenance SQL NULL journal is restored by existence, across repeated real edits and all arms', async () => {
  const id = seed(null); maintain(id, 'later-actor'); maintain(id, 'latest-actor');
  const journal = db.query<{ old_value: string | null; kind: string; change_reason: string }, [string]>(`
    SELECT old_value, typeof(old_value) AS kind, change_reason FROM state_history
    WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?) AND field_changed = 'actor_id'
    ORDER BY sequence_number`).all(id);
  expect(journal).toHaveLength(2);
  expect(journal[0]).toMatchObject({ old_value: null, kind: 'null' });
  expect(journal[0].change_reason).toContain('[MAINTENANCE_EDIT]');
  expect(journal[1].old_value).toBe('later-actor');
  const replay = buildSearchReplay(db, bound, AS_OF);
  expect(replay.byEntryId.get(id)!.actor_id).toBeNull();
  expect(db.query<{ actor_id: string | null }, Record<string, string>>(`SELECT actor_id FROM ${replay.stateSource}`)
    .get(replay.stateSourceParams)!.actor_id).toBeNull();
  const { out, trace } = await search(); expect(out.results.map(r => r.entry_id)).toEqual([id]);
  expect(trace.candidates[0]).toMatchObject({ actor_id: null, fts_rank: 1, vec_rank: 1, importance_rank: 1 });
  expect(trace.reconstruction!.rule_counts.rule3).toBe(1);
  expect(trace.reconstruction!.rule3_history_changes).toBe(2);
  expect((await search('later-actor')).out.results).toEqual([]);
  expect((await search('latest-actor')).out.results).toEqual([]);
});

test('first later maintenance value governs keyword/vector/importance, trigger, metadata and current filters', async () => {
  const id = seed('original-actor'); maintain(id, 'latest-actor');
  const { out, trace } = await search('original-actor'); expect(out.results.map(r => r.entry_id)).toEqual([id]);
  expect(trace.candidates[0]).toMatchObject({ actor_id: 'original-actor', fts_rank: 1, vec_rank: 1, importance_rank: 1 });
  let triggerTrace: SearchTrace | undefined;
  const trigger = await hybridSearch(db, { query: 'the', actor_id: 'original-actor' }, null, context, false,
    null, undefined, undefined, { asOf: AS_OF, candidateSource: 'trigger', importanceCredit: false,
      trace: t => { triggerTrace = t; } });
  expect(trigger.results.map(r => r.entry_id)).toEqual([id]);
  expect(triggerTrace!.candidates).toHaveLength(1);
  expect(triggerTrace!.candidates[0]).toMatchObject({ actor_id: 'original-actor', trigger_match: true,
    source: ['trigger'], fts_rank: null, vec_rank: null, importance_rank: null });
  const hidden = await hybridSearch(db, { query: 'the', actor_id: 'latest-actor' }, null, context, false,
    null, undefined, undefined, { asOf: AS_OF, candidateSource: 'trigger', importanceCredit: false });
  expect(hidden.results).toEqual([]);
  const meta = await hybridSearch(db, { actor_id: 'original-actor' }, null, context, false,
    null, undefined, undefined, { asOf: AS_OF });
  expect(meta.results.map(r => r.entry_id)).toEqual([id]);
  expect((await search('latest-actor')).out.results).toEqual([]);
  expect((await search('original-actor', null)).out.results).toEqual([]);
  expect((await search('latest-actor', null)).out.results.map(r => r.entry_id)).toEqual([id]);
});

test('maintenance literal actor string null is text, not the ordinary update writer JSON-null codec', async () => {
  const id = seed('null'); maintain(id, 'later-actor');
  const journal = db.query<{ old_value: string; kind: string }, [string]>(`SELECT old_value, typeof(old_value) AS kind
    FROM state_history WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?) AND field_changed = 'actor_id'`).get(id)!;
  expect(journal).toEqual({ old_value: 'null', kind: 'text' });
  expect(buildSearchReplay(db, bound).byEntryId.get(id)!.actor_id).toBe('null');
  const { out, trace } = await search('null'); expect(out.results.map(r => r.entry_id)).toEqual([id]);
  expect(trace.candidates[0].actor_id).toBe('null');
});

test('unjournalled actor retains its stored value and causes no projection count', async () => {
  const id = seed('stored-actor');
  const { out, trace } = await search('stored-actor'); expect(out.results.map(r => r.entry_id)).toEqual([id]);
  expect(trace.candidates[0].actor_id).toBe('stored-actor');
  expect(trace.reconstruction!.rule_counts.rule3).toBe(0);
});
