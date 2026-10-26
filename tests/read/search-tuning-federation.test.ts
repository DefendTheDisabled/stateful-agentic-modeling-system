/** CP-stm-081 C1: resolved K_FTS and call-time projection on the actual read-only fan-out. */
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTrace } from '../../src/read/search.js';
import { supersedeEntry, mergeEntries } from '../../src/write/tools.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { CONFIG_DEFAULTS, writeEffectiveConfigSnapshot } from '../../src/plugin/config.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();
const LOCAL = 'c0810000-0000-4000-8000-000000000101';
const REMOTE = 'c0810000-0000-4000-8000-000000000102';
const AS_OF = '2000-01-01';
const context = { session_index: 25, current_phase: null, project_id: 'local', project_uuid: LOCAL };
const vector = (cos: number) => { const v = new Float32Array(768); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
/** A target's OWN stored context, read the way the cross-project search reads it: its project_meta session_counter and current_phase. */
function storedContext(db: Database, projectId: string) {
  const meta = new Map(db.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('session_counter', 'current_phase')",
  ).all().map(row => [row.key, row.value] as const));
  return { session_index: Number(meta.get('session_counter')), current_phase: meta.get('current_phase') ?? null, project_id: projectId, project_uuid: projectId };
}
let local: Database, remote: Database, fed: Database, root: string;
let trace: SearchTrace;
function seed(db: Database, uuid: string, seq: number, content: string, status = 'verified', cos?: number, created = '1999-01-01 00:00:00') {
  const id = `${uuid}:${seq}`;
  const row = db.query<{ id: number }, any[]>(`INSERT INTO state_entries
    (entry_id, type, content, actor_type, confidence, epistemic_status, injection_priority, created_at, modified_at)
    VALUES (?, 'observation', ?, 'agent', 0.9, ?, 'SEARCH_AVAILABLE', ?, ?) RETURNING id`).get(id, content, status, created, created)!;
  if (cos !== undefined) {
    db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(row.id, vector(cos));
    attestTestVectors(db, 'vec_state_entries', [row.id]);
    expect(db.query('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(row.id)).toEqual({ rowid: row.id });
  }
  return id;
}
beforeEach(() => {
  root = createIsolatedTestDir('cp081-replay-fed-');
  local = createTestDb().db; seedProjectMeta(local, 'local');
  local.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run('project_uuid', LOCAL);
  mkdirSync(join(root, 'remote', '.state'), { recursive: true });
  remote = new Database(join(root, 'remote', '.state', 'sams.db'), { create: true });
  applySchema(remote); expect(loadExtensions(remote).vecLoaded).toBe(true); applyVecSchema(remote);
  seedProjectMeta(remote, 'remote'); remote.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run('project_uuid', REMOTE);
  mkdirSync(join(root, 'fed'), { recursive: true }); fed = openFederation(join(root, 'fed')); registerProject(fed, REMOTE, join(root, 'remote'), 'remote');
});
afterEach(() => {
  local.close(); remote.close(); fed.close();
  // Read-only fan-out statements can retain Windows file handles until finalization. The
  // supervisor owns final bounded-root cleanup; housekeeping is not a search assertion.
  Bun.gc(true); Bun.sleepSync(50);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* supervised bounded-root cleanup */ }
});

test('CP-stm-083 remote rows use their own full pipeline, their own stored context and the resolved kFts', async () => {
  // The remote's OWN stored context differs from the caller's: counter 40 against 25, phase 'stored-phase' against 'caller-phase'.
  remote.query("UPDATE project_meta SET value = '40' WHERE key = 'session_counter'").run();
  remote.query("INSERT INTO project_meta (key, value) VALUES ('current_phase', 'stored-phase')").run();
  const callerContext = { ...context, current_phase: 'caller-phase' };
  // Two keyword matches of equal length, each tagged for ONE phase (the first has the higher term frequency, so its keyword rank is
  // fixed). Their importance order flips with the phase in force, so a search that borrowed the caller's context scores them differently.
  const storedRow = seed(remote, REMOTE, 1, 'nebula nebula'), callerRow = seed(remote, REMOTE, 2, 'nebula filler');
  remote.query('UPDATE state_entries SET tags = ? WHERE entry_id = ?').run('["stored-phase"]', storedRow);
  remote.query('UPDATE state_entries SET tags = ? WHERE entry_id = ?').run('["caller-phase"]', callerRow);
  const out = await hybridSearch(local, { query: 'nebula', cross_project: true }, null, callerContext, false, fed, undefined, undefined, { kFts: 10 });
  // The oracle is the remote's own search under the context read from the remote itself, never the caller's.
  const own = await hybridSearch(remote, { query: 'nebula' }, null, storedContext(remote, REMOTE), false, undefined, undefined, undefined, { kFts: 10 });
  expect(out.results.map(r => r.entry_id).sort()).toEqual([storedRow, callerRow].sort()); expect(out.results).toEqual(own.results);
  expect(out.total_matches).toBe(own.total_matches);
  // The fixture discriminates. The caller's phase and counter give the same rows in the same order but other scores...
  const borrowed = await hybridSearch(remote, { query: 'nebula' }, null, { ...callerContext, project_id: REMOTE, project_uuid: REMOTE }, false, undefined, undefined, undefined, { kFts: 10 });
  expect(borrowed.results.map(r => r.entry_id)).toEqual(own.results.map(r => r.entry_id));
  expect(borrowed.results.map(r => r.score)).not.toEqual(own.results.map(r => r.score));
  // ...and so does the default K, so the resolved kFts is what reached the remote pipeline.
  const defaultK = await hybridSearch(local, { query: 'nebula', cross_project: true }, null, callerContext, false, fed);
  expect(defaultK.results.map(r => r.score)).not.toEqual(out.results.map(r => r.score));
});

test('CP-stm-083 a remote\'s stored phase, session counter and decay config each reach its own importance ranking', async () => {
  // Six keyword matches in three pairs; each pair swaps its importance order when ONE part of the context is the caller's instead of
  // the remote's own, so borrowing any single part (not only all three) changes the scores.
  //   phase pair:   tagged for the remote's phase / for the caller's phase (a x1.3 boost for the row whose tag is the phase in force).
  //   session pair: created at session 70 with low storage strength / at 10 with the maximum. At the caller's counter 25 the first has
  //                 full retrieval strength (its creation lies ahead of the counter), at the remote's counter 100 both sit at the floor.
  //   decay pair:   a row with utility evidence (8 of 8) / a row without, the latter with more storage strength. A high prior mean
  //                 favours the row without evidence, a low one the row with it.
  const callerConfig = { ...CONFIG_DEFAULTS, utility_prior_mean: 0.01, utility_prior_strength: 30 };
  writeEffectiveConfigSnapshot(remote, { ...CONFIG_DEFAULTS, utility_prior_mean: 0.95, utility_prior_strength: 30 });
  remote.query("UPDATE project_meta SET value = '100' WHERE key = 'session_counter'").run();
  remote.query("INSERT INTO project_meta (key, value) VALUES ('current_phase', 'phase-stored')").run();
  const row = (seq: number, patch: Record<string, string | number>) => {
    const id = seed(remote, REMOTE, seq, 'nebula');
    for (const [column, value] of Object.entries(patch)) remote.query(`UPDATE state_entries SET ${column} = ? WHERE entry_id = ?`).run(value, id);
    return id;
  };
  const ids = [
    row(1, { tags: '["phase-stored"]' }), row(2, { tags: '["phase-caller"]' }),
    row(3, { created_session_index: 70 }), row(4, { created_session_index: 10, storage_strength: 5 }),
    row(5, { twu: 8, twem: 8 }), row(6, { storage_strength: 1.5 }),
  ];
  const callerContext = { ...context, session_index: 25, current_phase: 'phase-caller' };
  const input = { query: 'nebula', max_results: 10 };
  const out = await hybridSearch(local, { ...input, cross_project: true }, null, callerContext, false, fed, callerConfig);
  const stored = storedContext(remote, REMOTE);
  const own = await hybridSearch(remote, input, null, stored, false); // no config: the remote's own snapshot, legacy keys, constants
  expect(out.results.map(r => r.entry_id).sort()).toEqual([...ids].sort()); expect(out.results).toEqual(own.results);
  const scores = (result: { results: Array<{ score?: number }> }) => result.results.map(r => r.score);
  for (const [part, borrowedContext, borrowedConfig] of [
    ['phase', { ...stored, current_phase: callerContext.current_phase }, undefined],
    ['session counter', { ...stored, session_index: callerContext.session_index }, undefined],
    ['decay config', stored, callerConfig],
  ] as const) {
    const borrowed = await hybridSearch(remote, input, null, borrowedContext, false, undefined, borrowedConfig);
    expect([part, scores(borrowed)]).not.toEqual([part, scores(own)]);
  }
});

test('CP-stm-081 C1 remote supersession projects filters before the cut, and hides future rows on query and metadata arms', async () => {
  const old = seed(remote, REMOTE, 1, 'nebula', 'hypothesis');
  const future = seed(remote, REMOTE, 2, 'nebula future', 'hypothesis', undefined, '2050-01-01 00:00:00');
  const replacement = await supersedeEntry(remote, { entry_id: old, new_content: 'other', reason: 'fixture' }, null);
  for (const query of ['nebula', undefined]) {
    const out = await hybridSearch(local, { query, cross_project: true, confidence_min: 0.85, epistemic_status: ['hypothesis'] },
      null, context, false, fed, undefined, undefined, { asOf: AS_OF, trace: t => { trace = t; } });
    expect(out.results.map(r => r.entry_id)).toEqual([old]);
    expect(out.results.map(r => r.entry_id)).not.toContain(future);
    expect(out.results[0]).toMatchObject({ confidence: 0.45, epistemic_status: 'superseded', superseded_by: replacement.new_entry_id });
    expect(trace.reconstruction!.rule_counts.rule1).toBe(1);
    expect(trace.remote_reconstruction![REMOTE].rule_counts.rule1).toBe(1);
  }
});

test('CP-stm-081 C1 remote earlier supersession is excluded unless archives are requested', async () => {
  const old = seed(remote, REMOTE, 1, 'nebula');
  await supersedeEntry(remote, { entry_id: old, new_content: 'other', reason: 'fixture' }, null);
  for (const include_archived of [false, true]) {
    const out = await hybridSearch(local, { query: 'nebula', cross_project: true, include_archived }, null, context, false, fed,
      undefined, undefined, { asOf: '2040-01-01' });
    expect(out.results.some(r => r.entry_id === old)).toBe(include_archived);
  }
});

for (const [cos, limited] of [[0.8, true], [0.4, false]] as const) {
  test(`CP-stm-081 C1 remote filtered merge uncertainty is checked vector-only before filtering (${cos})`, async () => {
    const old = seed(remote, REMOTE, 1, 'aubergine', 'hypothesis', cos);
    const peer = seed(remote, REMOTE, 2, 'botanical');
    await mergeEntries(remote, { source_entry_ids: [old, peer], content: 'merged result' }, null);
    // A legacy-shaped (pre-CP-stm-091) merge: without its journaled retirement rows, rules 2/4 and their uncertainty apply.
    remote.query("DELETE FROM state_history WHERE change_reason LIKE 'merged into %'").run();
    const survivor = seed(local, LOCAL, 1, 'nebula survivor', 'hypothesis', 0.2);
    const provider = new MockEmbeddingProvider(); provider.registerQueryEmbedding('nebula', vector(1));
    const out = await hybridSearch(local, { query: 'nebula', cross_project: true, epistemic_status: ['hypothesis'] }, provider,
      context, true, fed, undefined, undefined, { asOf: AS_OF, trace: t => { trace = t; } });
    expect(out.results.map(r => r.entry_id)).toEqual([survivor]);
    expect(trace.remote_reconstruction![REMOTE].reconstruction_limited).toBe(limited);
    expect(trace.reconstruction!.reconstruction_limited).toBe(limited);
    expect(trace.reconstruction!.rule_counts.rule2).toBe(2);
  });
}

test('CP-stm-091 C8 remote journaled merge restores both sources exactly under rule 1, without uncertainty', async () => {
  const old = seed(remote, REMOTE, 1, 'aubergine', 'hypothesis', 0.8);
  const peer = seed(remote, REMOTE, 2, 'botanical');
  await mergeEntries(remote, { source_entry_ids: [old, peer], content: 'merged result' }, null);
  const provider = new MockEmbeddingProvider(); provider.registerQueryEmbedding('nebula', vector(1));
  await hybridSearch(local, { query: 'nebula', cross_project: true, epistemic_status: ['hypothesis'] }, provider,
    context, true, fed, undefined, undefined, { asOf: AS_OF, trace: t => { trace = t; } });
  expect(trace.remote_reconstruction![REMOTE].reconstruction_limited).toBe(false);
  expect(trace.reconstruction!.rule_counts.rule1).toBe(2);
  expect(trace.reconstruction!.rule_counts.rule2).toBe(0);
});
