/** CP-stm-081 C1/C3b. Every history row below is produced by the actual governed writers. */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTuning, SearchTrace } from '../../src/read/search.js';
import { supersedeEntry, mergeEntries, updateEntry, writeEntry } from '../../src/write/tools.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { TYPE_BOOSTS } from '../../src/constants.js';
import { effectiveConfidence } from '../../src/utils/scoring-helpers.js';
import type { SearchInput } from '../../src/types.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

const AS_OF = '2000-01-01T00:00:00Z';
const ctx = { session_index: 25, current_phase: null, project_id: 'cp081' };
const r0: Partial<SearchTuning> = { idLookup: false, kFts: 60, kVector: 40, kImportance: 120,
  importanceCredit: true, candidateSource: 'importance', typeBoost: true };
const vector = (cos = 1) => {
  const v = new Float32Array(768); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v;
};
let db: Database;
let provider: MockEmbeddingProvider;
let trace: SearchTrace;
let sequence: number;
function seed(content: string, options: { status?: string; confidence?: number; type?: string; triggers?: string[]; vector?: number; strength?: number; created?: string;
  section?: string | null; tags?: string[] | null; subject_type?: string | null; subject_id?: string | null; prefix?: string } = {}) {
  const entryId = `${options.prefix ?? 'cp081'}:${++sequence}`;
  const id = db.query<{ id: number }, any[]>(`INSERT INTO state_entries
    (entry_id, type, title, content, section, actor_type, actor_id, confidence, epistemic_status,
      injection_priority, created_at, modified_at, created_session_index, storage_strength, tags, triggers, subject_type, subject_id)
     VALUES (?, ?, ?, ?, ?, 'agent', 'fixture', ?, ?, 'SEARCH_AVAILABLE', ?, ?, 25, ?, ?, ?, ?, ?) RETURNING id`
  ).get(entryId, options.type ?? 'observation', content, content, options.section === undefined ? 'fixtures' : options.section,
    options.confidence ?? 0.9, options.status ?? 'verified', options.created ?? '1999-01-01 00:00:00', '1999-01-01 00:00:00',
    options.strength ?? 1, options.tags === null ? null : JSON.stringify(options.tags ?? []), JSON.stringify(options.triggers ?? []),
    options.subject_type ?? null, options.subject_id ?? null)!.id;
  if (options.vector !== undefined) {
    db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(id, vector(options.vector));
    attestTestVectors(db, 'vec_state_entries', [id]);
    expect(db.query('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(id)).toEqual({ rowid: id });
  }
  return entryId;
}
async function search(query: string, tuning: Partial<SearchTuning> = {}, input: Partial<SearchInput> = {}) {
  provider.registerQueryEmbedding(query, vector());
  return hybridSearch(db, { query, max_results: 10, include_scoring: true, ...input }, provider, ctx, true,
    null, undefined, undefined, { ...tuning, trace: t => { trace = t; } });
}
const candidate = (id: string) => {
  const row = trace.candidates.find(c => c.entry_id === id); expect(row).toBeDefined(); return row!;
};
beforeEach(() => {
  const made = createTestDb(); db = made.db; expect(made.vecAvailable).toBe(true);
  seedProjectMeta(db, 'cp081'); provider = new MockEmbeddingProvider(); sequence = 0;
});
afterEach(() => cleanupDb(db));

describe('CP-stm-081 settings and copied-data trace', () => {
  test('defaults and explicit R0 are identical and call-local; every trace field is present', async () => {
    const id = seed('nebula', { vector: 0.9, type: 'decision' });
    const defaults = await search('nebula');
    const first = structuredClone(trace);
    expect(await search('nebula', r0)).toEqual(defaults);
    // Raw importance uses julianday('now'); public selection/order/scores above are exact,
    // while the copied importance value truthfully advances with the clock between calls.
    const stable = (t: SearchTrace) => ({ ...t, candidates: t.candidates.map(c => ({ ...c, importance_score: null })) });
    expect(stable(trace)).toEqual(stable(first));
    expect(trace.candidates[0].importance_score!).toBeCloseTo(first.candidates[0].importance_score!, 10);
    expect(first).toMatchObject({ max_results: 10, list_depth: 30, as_of: null, reconstruction: null });
    expect(candidate(id)).toMatchObject({ type: 'decision', epistemic_status: 'verified', modified_at: '1999-01-01 00:00:00',
      source: ['keyword', 'vector', 'importance'] });
    expect(candidate(id)).not.toHaveProperty('negative_feedback_count'); // CP-stm-090 B-N2
    expect(candidate(id).raw_bm25).not.toBeNull(); expect(candidate(id).importance_score).not.toBeNull();
    await search('nebula', { kFts: 1 });
    expect(await search('nebula')).toEqual(defaults);
  });

  for (const [field, contribution, setting] of [
    ['kFts', 'fts_contribution', 10], ['kVector', 'vector_contribution', 20], ['kImportance', 'importance_score_contribution', 30],
  ] as const) {
    test(`${field} changes only its list contribution, with the exact applied trace/output score`, async () => {
      const id = seed('nebula', { vector: 0.9 });
      const baseline = (await search('nebula')).results[0].scoring_breakdown!;
      const changed = (await search('nebula', { [field]: setting })).results[0].scoring_breakdown!;
      expect(changed[contribution]).toBe(1 / (setting + 1));
      for (const key of ['fts_contribution', 'vector_contribution', 'importance_score_contribution'] as const) {
        if (key !== contribution) expect(changed[key]).toBe(baseline[key]);
      }
      expect(candidate(id).final_score).toBe(changed.final_score);
      expect(candidate(id).fts_rank).toBe(1); expect(candidate(id).vec_rank).toBe(1); expect(candidate(id).importance_rank).toBe(1);
    });
  }

  test('importanceCredit and typeBoost turn off only their own points/modifier', async () => {
    seed('nebula', { vector: 0.9, type: 'decision' });
    const base = (await search('nebula')).results[0].scoring_breakdown!;
    const noCredit = (await search('nebula', { importanceCredit: false })).results[0].scoring_breakdown!;
    expect(noCredit.importance_score_contribution).toBe(0);
    expect(noCredit.fts_contribution).toBe(base.fts_contribution);
    expect(trace.candidates[0].importance_rank).toBe(1); expect(trace.candidates[0].importance_score).not.toBeNull();
    const neutral = (await search('nebula', { typeBoost: false })).results[0].scoring_breakdown!;
    expect(base.type_boost).toBe(TYPE_BOOSTS.decision); expect(base.type_boost).toBeGreaterThan(1);
    expect(neutral.type_boost).toBe(1); expect(trace.candidates[0].type_boost).toBe(1);
    expect(neutral.final_score).toBe(base.final_score / base.type_boost);
  });

  test('minListDepth changes all local depths, never the result cap or the default depth floor', async () => {
    for (let i = 0; i < 12; i++) seed(`nebula ${i}`, { vector: 0.9 });
    expect((await search('nebula', { minListDepth: 2 }, { max_results: 1 })).results).toHaveLength(1);
    expect(trace.list_depth).toBe(3);
    expect((await search('nebula', { minListDepth: 12 }, { max_results: 1 })).results).toHaveLength(1);
    expect(trace.list_depth).toBe(12);
    expect(trace.candidates.filter(c => c.fts_rank !== null)).toHaveLength(12);
    expect(trace.candidates.filter(c => c.vec_rank !== null)).toHaveLength(12);
    expect(trace.candidates.filter(c => c.importance_rank !== null)).toHaveLength(12);
  });

  test('importance source with points off still carries a trigger outside the keyword list', async () => {
    for (let i = 0; i < 12; i++) seed('nebula');
    const id = seed('aubergine', { triggers: ['nebula'], strength: 5 });
    await search('nebula', { importanceCredit: false }, { max_results: 1 });
    const c = candidate(id);
    expect(c.fts_rank).toBeNull(); expect(c.vec_rank).toBeNull(); expect(c.importance_rank).not.toBeNull();
    expect(c.trigger_match).toBe(true); expect(c.admitted).toBe(true); expect(c.final_score).toBe(0);
  });

  test('trigger source reaches beyond importance top 3N, assigns zero points, and runs no importance CTE', async () => {
    for (let i = 0; i < 12; i++) seed('nebula', { strength: 5 });
    const id = seed('aubergine', { triggers: ['nebula'], strength: 0 });
    await search('nebula', { importanceCredit: false }, { max_results: 1 });
    expect(trace.candidates.some(c => c.entry_id === id)).toBe(false);
    const queries: string[] = []; const original = db.query.bind(db);
    const spy = spyOn(db, 'query').mockImplementation((sql: string) => { queries.push(sql); return original(sql); });
    try { await search('nebula', { importanceCredit: false, candidateSource: 'trigger' }, { max_results: 1 }); }
    finally { spy.mockRestore(); }
    const c = candidate(id);
    expect(c.source).toEqual(['trigger']); expect(c.fts_rank).toBeNull(); expect(c.importance_rank).toBeNull();
    expect(c.importance_score).toBeNull(); expect(c.semantic_similarity).toBeNull();
    expect(c.final_score).toBe(0); expect(c.final_rank).toBeGreaterThan(3);
    expect(trace.candidates.filter(c => c.admitted && c.final_score! > 0)).toHaveLength(3);
    expect(queries.some(sql => sql.includes('WITH utility_decay'))).toBe(false);
  });

  test('trigger source matches the raw phrase even when every keyword is a stop word', async () => {
    const id = seed('aubergine', { triggers: ['the'] });
    expect((await search('the')).results).toEqual([]);
    expect((await search('the', { candidateSource: 'trigger', importanceCredit: false })).results.map(r => r.entry_id)).toEqual([id]);
    expect(candidate(id).source).toEqual(['trigger']); expect(candidate(id).final_score).toBe(0);
  });

  test('trigger source applies filters, validity, created-at and asOf before admission', async () => {
    const older = seed('aubergine', { triggers: ['nebula'] });
    const future = seed('botanical', { triggers: ['nebula'], created: '2050-01-01 00:00:00' });
    const replacement = await supersedeEntry(db, { entry_id: older, new_content: 'other', reason: 'fixture' }, null);
    const tuning = { candidateSource: 'trigger' as const, importanceCredit: false, asOf: AS_OF };
    const past = await search('nebula', tuning);
    expect(past.results.map(r => r.entry_id)).toContain(older); expect(past.results.map(r => r.entry_id)).not.toContain(future);
    expect((await search('nebula', tuning, { confidence_min: 0.95 })).results).toEqual([]);
    const current = (await search('nebula', { ...tuning, asOf: '2040-01-01' })).results.map(r => r.entry_id);
    expect(current).not.toContain(older); expect(current).not.toContain(future);
    expect(current).toContain(replacement.new_entry_id); // the writer intentionally inherits triggers
  });

  test('changed formula reorders a baseline-rank tie; new order uses modified_at and entry_id', async () => {
    // Opposite keyword/vector ranks produce exactly equal sums when K_FTS = K_VECTOR.
    const first = seed('nebula', { vector: 0.8 });
    const second = seed('nebula', { vector: 0.9 });
    db.query('UPDATE state_entries SET modified_at = ? WHERE entry_id = ?').run('2001-01-01 00:00:00', first);
    const base = await search('nebula', { importanceCredit: false });
    expect(base.results[0].entry_id).toBe(second);
    const tie = await search('nebula', { importanceCredit: false, kVector: 60 });
    expect(candidate(first).final_score).toBe(candidate(second).final_score);
    expect(tie.results[0].entry_id).toBe(first); // modified_at, not baseline final_rank
    db.query('UPDATE state_entries SET modified_at = ? WHERE entry_id = ?').run('1999-01-01 00:00:00', first);
    expect((await search('nebula', { importanceCredit: false, kVector: 60 })).results[0].entry_id).toBe(first); // entry_id ASC
  });
});

describe('CP-stm-081 supported asOf projection and pre-filter uncertainty', () => {
  // CP-stm-091: merges and supersedes now journal every retirement field, so rules 2 and 4 apply only to rows an older
  // build retired. These fixtures model such rows by deleting the real writer's CP-stm-091 retirement rows (the suite's
  // established method: remove real marks, never invent journal values). Journaled retirements: cp091-history T15.
  const legacyShape = (...entryIds: string[]) => {
    for (const entryId of entryIds) db.query(`DELETE FROM state_history WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)
      AND (change_reason LIKE 'merged into %' OR change_reason LIKE 'superseded by %')`).run(entryId);
  };
  test('rule 1 restores later supersession on keyword, vector and importance arms before filters', async () => {
    const id = seed('nebula', { vector: 0.9 });
    const later = await supersedeEntry(db, { entry_id: id, new_content: 'other', reason: 'fixture' }, null);
    const result = await search('nebula', { asOf: AS_OF }, { confidence_min: 0.85, epistemic_status: ['verified'] });
    expect(result.results.map(r => r.entry_id)).toEqual([id]);
    const c = candidate(id);
    expect(c.fts_rank).toBe(1); expect(c.vec_rank).toBe(1); expect(c.importance_rank).toBe(1);
    expect(c.epistemic_status).toBe('verified'); expect(c.confidence_multiplier).toBe(effectiveConfidence(0.9));
    expect(c.status_multiplier).toBe(1);
    expect(trace.reconstruction!.rule_counts).toEqual({ rule1: 1, rule2: 0, rule3: 1, rule4: 0, same_second_created: 0, same_second_invalidated: 0 });
    expect(trace.reconstruction!.reconstruction_limited).toBe(false);
    // C5 describes the stored delivered row; the projected values are in trace/breakdown only.
    expect(result.results[0]).toMatchObject({ confidence: 0.45, epistemic_status: 'superseded', superseded_by: later.new_entry_id });
    expect(result.results[0]).toHaveProperty('invalid_at');
    expect(trace.candidates.some(c => c.entry_id === later.new_entry_id)).toBe(false);
  });

  test('earlier supersession stays excluded unless archived, including the hook importance population', async () => {
    const id = seed('nebula', { vector: 0.9 });
    await supersedeEntry(db, { entry_id: id, new_content: 'other', title: 'other', reason: 'fixture' }, null);
    expect((await search('nebula', { asOf: '2040-01-01' })).results).toEqual([]);
    const archived = await search('nebula', { asOf: '2040-01-01' }, { include_archived: true });
    expect(archived.results.map(r => r.entry_id)).toContain(id);
    expect(candidate(id).importance_rank).toBeNull(); expect(candidate(id).epistemic_status).toBe('superseded');
    expect(archived.results.find(r => r.entry_id === id)!.scoring_breakdown!.importance_score_contribution).toBe(0);
    expect(trace.reconstruction!.rule_counts.rule1).toBe(0);
  });

  test('earlier supersession excludes the predecessor but finds the successor by its inherited title in asOf replay', async () => {
    const id = seed('nebula', { vector: 0.9 });
    const successor = await supersedeEntry(db, { entry_id: id, new_content: 'other', reason: 'fixture' }, null);
    const result = await search('nebula', { asOf: '2040-01-01' });
    expect(result.results.map(row => row.entry_id)).not.toContain(id);
    expect(result.results.map(row => row.entry_id)).toContain(successor.new_entry_id);
    expect(result.results.find(row => row.entry_id === successor.new_entry_id)!.title).toBe('nebula');
  });

  test('rule 3 reverses every still-valid entry newest first, and counts latest-content residuals', async () => {
    const id = seed('nebula');
    await updateEntry(db, { entry_id: id, version: 1, confidence: 0.7, epistemic_status: 'hypothesis', content: 'nebula changed' }, null);
    await updateEntry(db, { entry_id: id, version: 2, confidence: 0.3, epistemic_status: 'disputed' }, null);
    const output = await search('nebula', { asOf: AS_OF }, { confidence_min: 0.85, epistemic_status: ['verified'] });
    expect(output.results.map(r => r.entry_id)).toEqual([id]);
    expect(candidate(id).confidence_multiplier).toBe(effectiveConfidence(0.9)); expect(candidate(id).epistemic_status).toBe('verified');
    expect(trace.reconstruction!.rule_counts.rule3).toBe(1); expect(trace.reconstruction!.rule3_history_changes).toBe(4);
    expect(trace.reconstruction!.content_changed_after_as_of_count).toBe(1);
    expect(trace.reconstruction!.content_changed_after_as_of_entry_ids).toEqual([id]);
    expect(output.results[0].content).toBe('nebula changed'); expect(output.results[0].confidence).toBe(0.3);
    expect(output.results[0].epistemic_status).toBe('disputed');
    expect(trace.reconstruction).toMatchObject({ modified_at_source: 'stored', importance_history_source: 'snapshot' });
  });

  test('rules 1 then 3 undo a pre-supersession update rather than double-inverting its confidence', async () => {
    const id = seed('nebula');
    await updateEntry(db, { entry_id: id, version: 1, confidence: 0.6, epistemic_status: 'hypothesis' }, null);
    await supersedeEntry(db, { entry_id: id, new_content: 'other', reason: 'fixture' }, null);
    await search('nebula', { asOf: AS_OF }, { confidence_min: 0.85, epistemic_status: ['verified'] });
    expect(candidate(id).epistemic_status).toBe('verified'); expect(candidate(id).confidence_multiplier).toBe(effectiveConfidence(0.9));
    // CP-stm-091: the supersede's own confidence row (0.6 -> 0.3) is reversed exactly too: 2 update + 2 supersede rows.
    expect(trace.reconstruction!.rule3_history_changes).toBe(4);
  });

  test('rule 2 former merged hypothesis remains reconstruction-limited after a hypothesis filter hides it', async () => {
    const old = seed('nebula', { status: 'hypothesis', confidence: 0.8 });
    const peer = seed('nebula peer'); const surviving = seed('nebula surviving', { status: 'hypothesis' });
    await mergeEntries(db, { source_entry_ids: [old, peer], content: 'merged result' }, null);
    legacyShape(old, peer);
    const out = await search('nebula', { asOf: AS_OF }, { epistemic_status: ['hypothesis'] });
    expect(out.results.map(r => r.entry_id)).toEqual([surviving]);
    expect(trace.candidates.some(c => c.entry_id === old)).toBe(false);
    expect(trace.reconstruction!.rule_counts.rule2).toBe(2); expect(trace.reconstruction!.rule_counts.rule4).toBe(0);
    expect(trace.reconstruction!.reconstruction_limited).toBe(true);
    expect(trace.reconstruction!.reconstruction_limited_entry_ids).toContain(old);
    expect(trace.reconstruction!.uncertain_entries.find(e => e.entry_id === old)).toEqual({ entry_id: old, status: true, confidence: false, existence: false, validity: false });
  });

  test('rule 4 missing writer provenance is uncertain before confidence/status filtering can hide it', async () => {
    const id = seed('nebula'); const surviving = seed('nebula surviving');
    await supersedeEntry(db, { entry_id: id, new_content: 'other', reason: 'fixture' }, null);
    // Deliberately remove a real writer's mark to model incomplete provenance. No invented
    // history values or manually inserted journal rows are used anywhere in these fixtures.
    db.query("DELETE FROM state_history WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?) AND field_changed = 'epistemic_status'").run(id);
    legacyShape(id); // CP-stm-091: an older writer recorded no other retirement field either
    const out = await search('nebula', { asOf: AS_OF }, { confidence_min: 0.85, epistemic_status: ['verified'] });
    expect(out.results.map(r => r.entry_id)).toEqual([surviving]);
    expect(trace.reconstruction!.rule_counts.rule4).toBe(1); expect(trace.reconstruction!.rule_counts.rule1).toBe(0);
    expect(trace.reconstruction!.uncertain_entries).toEqual([{ entry_id: id, status: true, confidence: true, existence: false, validity: false }]);
    expect(trace.reconstruction!.reconstruction_limited).toBe(true);
  });

  for (const [cos, expected] of [[0.8, true], [0.4, false]] as const) {
    test(`uncertainty vector-only match cosine ${cos} is detected without request filters (${expected})`, async () => {
      const old = seed('aubergine', { status: 'hypothesis', vector: cos });
      const peer = seed('botanical'); seed('nebula surviving', { status: 'hypothesis' });
      await mergeEntries(db, { source_entry_ids: [old, peer], content: 'merged result' }, null);
      legacyShape(old, peer);
      const out = await search('nebula', { asOf: AS_OF }, { epistemic_status: ['hypothesis'] });
      expect(out.results).toHaveLength(1); expect(trace.candidates.some(c => c.entry_id === old)).toBe(false);
      expect(trace.reconstruction!.reconstruction_limited).toBe(expected);
      expect(trace.reconstruction!.reconstruction_limited_entry_ids.includes(old)).toBe(expected);
    });
  }

  test('uncertainty trigger-only match is detected without keyword terms or request filters', async () => {
    const old = seed('aubergine', { status: 'hypothesis', triggers: ['the'] });
    const peer = seed('botanical'); seed('nebula surviving', { status: 'hypothesis' });
    await mergeEntries(db, { source_entry_ids: [old, peer], content: 'merged result' }, null);
    legacyShape(old, peer);
    await search('nebula the', { asOf: AS_OF }, { epistemic_status: ['hypothesis'] });
    expect(trace.candidates.some(c => c.entry_id === old)).toBe(false);
    expect(trace.reconstruction!.reconstruction_limited_entry_ids).toContain(old);
  });

  test('metadata-only replay uses the same projected filters and born/validity bounds', async () => {
    const old = seed('nebula');
    const later = await supersedeEntry(db, { entry_id: old, new_content: 'other', reason: 'fixture' }, null);
    const out = await hybridSearch(db, { confidence_min: 0.85, epistemic_status: ['verified'] }, undefined, ctx, true,
      null, undefined, undefined, { asOf: AS_OF });
    expect(out.results.map(r => r.entry_id)).toEqual([old]); expect(out.results.map(r => r.entry_id)).not.toContain(later.new_entry_id);
  });

  test('type, section, tags and subjects use journalled call-time values on every arm and the phase calculation', async () => {
    const id = seed('nebula', { vector: 0.9, section: 'old/sub', tags: ['old'], subject_type: 'tool', subject_id: 'old-id' });
    await updateEntry(db, { entry_id: id, version: 1, type: 'decision', section: 'new', tags: ['new'],
      subject_type: 'concept', subject_id: 'new-id', reason: 'fixture' }, null);
    const filters = { type: 'observation' as const, section: 'old', tags: ['old'], subject_type: 'tool' as const, subject_id: 'old-id' };
    expect((await search('nebula', {}, filters)).results).toEqual([]);
    provider.registerQueryEmbedding('nebula', vector());
    const out = await hybridSearch(db, { query: 'nebula', ...filters }, provider, { ...ctx, current_phase: 'old' }, true,
      null, undefined, undefined, { asOf: AS_OF, trace: t => { trace = t; } });
    expect(out.results.map(r => r.entry_id)).toEqual([id]);
    expect(candidate(id)).toMatchObject({ type: 'observation', section: 'old/sub', tags: '["old"]', subject_type: 'tool', subject_id: 'old-id',
      fts_rank: 1, vec_rank: 1, importance_rank: 1, type_boost: TYPE_BOOSTS.observation, phase_boost: 1.3 });
    // C5's stored-result contract is separate from projected scoring/filter/trace values.
    expect(out.results[0]).toMatchObject({ type: 'decision', section: 'new' });
    const phaseScore = candidate(id).importance_score!;
    await hybridSearch(db, { query: 'nebula', ...filters }, provider, ctx, true, null, undefined, undefined,
      { asOf: AS_OF, trace: t => { trace = t; } });
    expect(phaseScore / candidate(id).importance_score!).toBeCloseTo(1.3, 7);
    expect(trace.reconstruction!.rule3_history_changes).toBe(5);
  });

  test('MALFORMED current retired type does not hide the supported journalled active type under the hook', async () => {
    const id = seed('nebula', { vector: 0.9 });
    await updateEntry(db, { entry_id: id, version: 1, type: 'decision', reason: 'fixture' }, null);
    // Only the current data row is corrupted, AFTER the writer's recorded change. The call is
    // before that first later change; no invented history is needed to establish its old type.
    db.query('UPDATE state_entries SET type = ? WHERE entry_id = ?').run('context_consolidated', id);
    expect((await search('nebula')).results).toEqual([]);
    const out = await search('nebula', { asOf: AS_OF });
    expect(out.results.map(r => r.entry_id)).toEqual([id]);
    expect(candidate(id)).toMatchObject({ type: 'observation', fts_rank: 1, vec_rank: 1, importance_rank: 1 });
    const meta = await hybridSearch(db, { type: 'observation' }, null, ctx, false, null, undefined, undefined, { asOf: AS_OF });
    expect(meta.results.map(r => r.entry_id)).toEqual([id]);
  });

  test('the real update writer NULL-to-value journal restores NULL, not the later stored field', async () => {
    const id = seed('nebula', { vector: 0.9, section: null, tags: null });
    await updateEntry(db, { entry_id: id, version: 1, section: 'later', tags: ['later'],
      triggers: ['the'], subject_type: 'tool', subject_id: 'later-id' }, null);
    // No history rows are fabricated. This is the writer's actual codec, not SQL COALESCE.
    const journals = db.query<{ field_changed: string; old_value: string | null; kind: string }, [string]>(`
      SELECT field_changed, old_value, typeof(old_value) AS kind FROM state_history
      WHERE state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)
        AND field_changed IN ('section', 'tags', 'subject_type', 'subject_id') ORDER BY field_changed`).all(id);
    expect(journals).toHaveLength(4);
    for (const h of journals) expect(h).toMatchObject({ old_value: 'null', kind: 'text' });
    expect((await search('nebula', { asOf: AS_OF })).results.map(r => r.entry_id)).toEqual([id]);
    expect(candidate(id)).toMatchObject({ section: null, tags: null, subject_type: null, subject_id: null });
    for (const filter of [{ section: 'later' }, { section: 'null' }, { tags: ['later'] }, { subject_type: 'tool' as const }, { subject_id: 'later-id' }]) {
      expect((await search('nebula', { asOf: AS_OF }, filter)).results).toEqual([]);
    }
    provider.registerQueryEmbedding('nebula', vector());
    await hybridSearch(db, { query: 'nebula' }, provider, { ...ctx, current_phase: 'null' }, true, null, undefined, undefined,
      { asOf: AS_OF, trace: t => { trace = t; } });
    expect(candidate(id).phase_boost).toBe(1); // literal 'null' would incorrectly give 1.3
  });

  test('journalled trigger removal/restoration governs C3b and importance-carried admission on the raw query', async () => {
    const removed = seed('aubergine', { triggers: ['the'] }); const added = seed('botanical');
    await updateEntry(db, { entry_id: removed, version: 1, triggers: [] }, null);
    await updateEntry(db, { entry_id: added, version: 1, triggers: ['the'] }, null);
    const profile = { candidateSource: 'trigger' as const, importanceCredit: false };
    expect((await search('the', profile)).results.map(r => r.entry_id)).toEqual([added]);
    expect((await search('the', { ...profile, asOf: AS_OF })).results.map(r => r.entry_id)).toEqual([removed]);
    expect(candidate(removed).triggers).toBe('["the"]');
    expect((await search('nebula the', { asOf: AS_OF, importanceCredit: false })).results.map(r => r.entry_id)).toEqual([removed]);
    expect(candidate(removed).trigger_match).toBe(true); expect(candidate(added).trigger_match).toBe(false);
  });

  test('expected IDs normalize local display/project-ID/UUID forms without foreign-prefix rewrite and change no results', async () => {
    const uuid = 'c0810000-0000-4000-8000-00000000a081';
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run('project_uuid', uuid);
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run('project_name', 'cp081-name');
    const old = seed('aubergine', { status: 'hypothesis', prefix: uuid }); const peer = seed('botanical', { prefix: uuid });
    seed('nebula survivor', { status: 'hypothesis', prefix: uuid });
    await mergeEntries(db, { source_entry_ids: [old, peer], content: 'merged result' }, null);
    legacyShape(old, peer);
    const base = await search('nebula', { asOf: AS_OF }, { epistemic_status: ['hypothesis'] });
    expect(trace.reconstruction!.reconstruction_limited).toBe(false);
    for (const address of ['cp081:1', 'cp081-name:1', old]) {
      expect(await search('nebula', { asOf: AS_OF, expectedEntryIds: [address] }, { epistemic_status: ['hypothesis'] })).toEqual(base);
      expect(trace.reconstruction!.reconstruction_limited_entry_ids).toEqual([old]);
    }
    expect(await search('nebula', { asOf: AS_OF, expectedEntryIds: ['foreign-name:1'] }, { epistemic_status: ['hypothesis'] })).toEqual(base);
    expect(trace.reconstruction!.reconstruction_limited).toBe(false);
    expect(trace.reconstruction!.expected_entry_ids_unresolved).toEqual(['foreign-name:1']);
    expect(await search('nebula', { expectedEntryIds: [old] })).toEqual(await search('nebula')); // inert without asOf
  });

  test('same-second creation is uncertain before a type filter removes it; unrelated creations do not limit a call', async () => {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run('entry_sequence', '100');
    const born = await writeEntry(db, { type: 'observation', content: 'nebula newborn', skip_audn: true }, null);
    const row = db.query<{ created_at: string }, [string]>('SELECT created_at FROM state_entries WHERE entry_id = ?').get(born.entry_id)!;
    const asOf = row.created_at.replace(' ', 'T') + '.500Z'; seed('nebula survivor', { type: 'decision' });
    const out = await search('nebula', { asOf }, { type: 'decision' });
    expect(out.results).toHaveLength(1); expect(trace.as_of).toBe(asOf);
    expect(trace.reconstruction!.rule_counts.same_second_created).toBe(1);
    expect(trace.reconstruction!.reconstruction_limited_entry_ids).toEqual([born.entry_id]);
    await search('unrelated', { asOf }, { type: 'decision' });
    expect(trace.reconstruction!.rule_counts.same_second_created).toBe(1);
    expect(trace.reconstruction!.reconstruction_limited).toBe(false);
    await search('unrelated', { asOf, expectedEntryIds: [born.entry_id] }, { type: 'decision' });
    expect(trace.reconstruction!.reconstruction_limited_entry_ids).toEqual([born.entry_id]);
  });

  test('same-second invalidation is uncertain before validity/status/confidence filters remove it', async () => {
    const old = seed('nebula old'); seed('nebula survivor');
    await supersedeEntry(db, { entry_id: old, new_content: 'other', reason: 'fixture' }, null);
    const invalidAt = db.query<{ invalid_at: string }, [string]>('SELECT invalid_at FROM state_entries WHERE entry_id = ?').get(old)!.invalid_at;
    const asOf = invalidAt.replace(' ', 'T') + '.750Z';
    for (const include_archived of [false, true]) {
      const out = await search('nebula', { asOf }, { include_archived, confidence_min: 0.85, epistemic_status: ['verified'] });
      expect(out.results).toHaveLength(1); expect(out.results.map(r => r.entry_id)).not.toContain(old);
      expect(trace.reconstruction!.rule_counts.same_second_invalidated).toBe(1);
      expect(trace.reconstruction!.reconstruction_limited_entry_ids).toContain(old);
    }
    await search('nebula', { asOf: '2040-01-01' });
    expect(trace.reconstruction!.rule_counts.same_second_invalidated).toBe(0); expect(trace.reconstruction!.reconstruction_limited).toBe(false);
  });

  test('a recorded status change before merge establishes call-time status rather than over-excluding it', async () => {
    const old = seed('nebula', { status: 'hypothesis' }); const peer = seed('botanical');
    await updateEntry(db, { entry_id: old, version: 1, epistemic_status: 'asserted' }, null);
    await mergeEntries(db, { source_entry_ids: [old, peer], content: 'merged result' }, null);
    legacyShape(old, peer);
    const out = await search('nebula', { asOf: AS_OF }, { epistemic_status: ['hypothesis'] });
    expect(out.results.map(r => r.entry_id)).toEqual([old]);
    expect(candidate(old).epistemic_status).toBe('hypothesis');
    expect(trace.reconstruction!.rule_counts.rule2).toBe(2);
    expect(trace.reconstruction!.uncertain_entries.map(e => e.entry_id)).toEqual([peer]);
    expect(trace.reconstruction!.reconstruction_limited).toBe(false);
  });

  test('latest title/section/tags/triggers index drift is counted separately from content drift', async () => {
    const id = seed('nebula');
    await updateEntry(db, { entry_id: id, version: 1, title: 'later nebula title', section: 'later', tags: ['later'], triggers: ['the'] }, null);
    await search('nebula', { asOf: AS_OF });
    expect(trace.reconstruction!.content_changed_after_as_of_count).toBe(0);
    expect(trace.reconstruction!.keyword_index_changed_after_as_of_count).toBe(1);
    expect(trace.reconstruction!.keyword_index_changed_after_as_of_entry_ids).toEqual([id]);
  });

  test('future asOf reproduces production ranks/order/scores, including archived and importance-carried triggers', async () => {
    const old = seed('nebula', { vector: 0.9, triggers: ['the'] });
    seed('nebula tie', { vector: 0.8 }); seed('aubergine', { triggers: ['the'] });
    await supersedeEntry(db, { entry_id: old, new_content: 'other', reason: 'fixture' }, null);
    for (const include_archived of [false, true]) {
      for (const tuning of [{}, { candidateSource: 'trigger' as const, importanceCredit: false }, { typeBoost: false, kVector: 60 }]) {
        const ordinary = await search('nebula the', tuning, { include_archived });
        const productionTrace = structuredClone(trace);
        expect(await search('nebula the', { ...tuning, asOf: '2040-01-01' }, { include_archived })).toEqual(ordinary);
        const ranks = (t: SearchTrace) => t.candidates.map(c => [c.entry_id, c.fts_rank, c.vec_rank, c.importance_rank, c.final_score, c.final_rank]);
        expect(ranks(trace)).toEqual(ranks(productionTrace));
      }
    }
  });

  test('C2 makes zero embeddings; ordinary and asOf query searches invoke the same producer at most once', async () => {
    const id = seed('nebula', { vector: 0.9 });
    provider.embedQueryCalls.length = 0; await search(id);
    expect(provider.embedQueryCalls).toHaveLength(0);
    for (const tuning of [{}, { asOf: AS_OF }, { asOf: AS_OF, candidateSource: 'trigger' as const }]) {
      provider.embedQueryCalls.length = 0; await search('nebula', tuning);
      expect(provider.embedQueryCalls).toEqual(['nebula']);
    }
    provider.embedQueryCalls.length = 0; await search('the', { asOf: AS_OF });
    expect(provider.embedQueryCalls).toEqual(['the']); // diagnostic-only path, never doubled
  });
});
