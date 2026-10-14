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
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
const LOCAL = 'c0810000-0000-4000-8000-000000000101';
const REMOTE = 'c0810000-0000-4000-8000-000000000102';
const AS_OF = '2000-01-01';
const context = { session_index: 25, current_phase: null, project_id: 'local', project_uuid: LOCAL };
const vector = (cos: number) => { const v = new Float32Array(768); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
let local: Database, remote: Database, fed: Database, root: string;
let trace: SearchTrace;
function seed(db: Database, uuid: string, seq: number, content: string, status = 'verified', cos?: number, created = '1999-01-01 00:00:00') {
  const id = `${uuid}:${seq}`;
  const row = db.query<{ id: number }, any[]>(`INSERT INTO state_entries
    (entry_id, type, content, actor_type, confidence, epistemic_status, injection_priority, created_at, modified_at)
    VALUES (?, 'observation', ?, 'agent', 0.9, ?, 'SEARCH_AVAILABLE', ?, ?) RETURNING id`).get(id, content, status, created, created)!;
  if (cos !== undefined) {
    db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(row.id, vector(cos));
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
  fed = openFederation(join(root, 'fed')); registerProject(fed, REMOTE, join(root, 'remote'), 'remote');
});
afterEach(() => {
  local.close(); remote.close(); fed.close();
  // Read-only fan-out statements can retain Windows file handles until finalization. The
  // supervisor owns final bounded-root cleanup; housekeeping is not a search assertion.
  Bun.gc(true); Bun.sleepSync(50);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* supervised bounded-root cleanup */ }
});

test('CP-stm-083 remote rows use their own full pipeline and the resolved kFts', async () => {
  const id = seed(remote, REMOTE, 1, 'nebula');
  const out = await hybridSearch(local, { query: 'nebula', cross_project: true }, null, context, false, fed, undefined, undefined, { kFts: 10 });
  const own = await hybridSearch(remote, { query: 'nebula' }, null,
    { ...context, project_id: REMOTE, project_uuid: REMOTE }, false, undefined, undefined, undefined, { kFts: 10 });
  expect(out.results.map(r => r.entry_id)).toEqual([id]); expect(out.results).toEqual(own.results);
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
