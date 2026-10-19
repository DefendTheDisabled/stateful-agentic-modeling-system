/** CP-stm-084 T-A1/A1a/A2. CHANGE assertions fail behaviorally on 325bf41. */
import { test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { getState, resolveEntryIds, executeSamsSQL } from '../../src/read/tools.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { logMode3Retrievals } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { fixture, seed, body, snapshot, tools, ctx, UUID, OTHER, federationFixture, longContent } from '../fixtures/cp084.js';
let db: Database;
beforeEach(() => { db = fixture().db; });
afterEach(() => db.close());
const fetch = (id: string) => getState(db, { entry_ids: [id] }).entries[0];

test('[CHANGE T-A1] strict per-input resolver accepts both local names and rejects confusable foreign IDs', () => {
  const id = seed(db, 1453);
  expect(resolveEntryIds(db, ['own-name:1453', 'own-internal:1453', id]) as any).toEqual([{ stored_id: id }, { stored_id: id }, { stored_id: id }]);
  for (const input of ['foreign:1453', `${OTHER}:1453`]) {
    expect((resolveEntryIds(db, [input])[0] as any).error).toBe('foreign_project');
    expect(fetch(input).error).toContain('Federation unavailable');
  }
});
test('[CHANGE T-A1] malformed and missing local requests produce ordered error rows', () => {
  seed(db, 1);
  const result = getState(db, { entry_ids: ['own-name:1', 'own-name:999', 'own-name:1x', ':1'] });
  expect(result.entries).toHaveLength(4);
  expect(result.entries[1].error).toContain('Entry not found');
  expect(result.entries[2].error).toContain('Malformed');
  expect(result.entries[3].error).toContain('Malformed');
});
test('[PRESERVE T-A1] exact stored legacy ID and UUID forms stay retrievable', () => {
  const id = seed(db, 1); seed(db, 2, { entry_id: 'legacy:2' });
  expect(fetch(id).entry_id).toBe(id); expect(fetch('legacy:2').entry_id).toBe('legacy:2');
});
test('[PRESERVE G5 C-7] zero and unsafe numeric aliases are malformed rather than rounded or routed', () => {
  const id = seed(db, 1);
  for (const request of ['own-name:0', 'own-name:9007199254740992', 'foreign:0']) expect(fetch(request).error).toContain('Malformed entry ID');
  expect(fetch('own-name:9007199254740991').error).toContain('Entry not found');
  expect(fetch('own-name:1').entry_id).toBe(id);
});
test('[PRESERVE G5 C-7] current rows have no replacement-pointer keys', () => {
  const keys = Object.keys(fetch(seed(db, 1)));
  for (const key of ['superseded_by', 'superseded_via', 'current_successor']) expect(keys).not.toContain(key);
});
test('[CHANGE T-A1] retired retrieval returns not-found without exposing the quarantined body', () => {
  seed(db, 1, { type: 'context_consolidated' });
  expect(fetch('own-name:1')).toBeDefined();
  expect(fetch('own-name:1').error).toContain('Entry not found');
  expect(fetch('own-name:1').content).toBeUndefined();
});
test('[PRESERVE T-A1] retired rows remain inspectable only through governed SQL diagnostics', () => {
  const id = seed(db, 1, { type: 'context_consolidated' });
  expect(executeSamsSQL(db, db, { query: 'SELECT type FROM state_entries WHERE entry_id = ?', params: [id] }).rows[0].type).toBe('context_consolidated');
});
test('[CHANGE T-A1] display-form update and supersede succeed and return canonical IDs', async () => {
  const id = seed(db, 1);
  await expect(updateEntry(db, { entry_id: 'own-name:1', version: 1, title: 'Updated' }, null)).resolves.toHaveProperty('entry_id', id);
  let result: any;
  await expect(supersedeEntry(db, { entry_id: 'own-internal:1', new_content: 'New understanding', reason: 'Evidence' }, null)
    .then(value => (result = value))).resolves.toHaveProperty('old_entry_id', id);
  expect(result.old_entry_id).toBe(id);
  expect(JSON.parse(body(db, result.new_entry_id).metadata).supersession_source).toBe(id);
});
test('[CHANGE T-A1] foreign write, rating fallback and split-source refuse before changing any table', async () => {
  seed(db, 1); const before = snapshot(db);
  await expect(updateEntry(db, { entry_id: 'foreign:1', version: 1, title: 'Wrong' }, null)).rejects.toThrow("target_project:'foreign'");
  await expect(supersedeEntry(db, { entry_id: `${OTHER}:1`, new_content: 'Wrong', reason: 'Wrong' }, null)).rejects.toThrow('target_project');
  expect(() => rateRetrieval(db, { entry_id: 'foreign:1', useful_score: 1, retrieval_mode: 'direct_get' })).toThrow('foreign');
  await expect(writeEntry(db, { type: 'observation', content: 'Split', source_entry_id: 'foreign:1' }, null)).rejects.toThrow('foreign');
  expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-A1] merge refuses two aliases resolving to one source', async () => {
  const id = seed(db, 1);
  await expect(mergeEntries(db, { source_entry_ids: [id, 'own-name:1'], content: 'Merged' }, null)).rejects.toThrow('same entry');
});
test('[CHANGE T-A1] routed target accepts its name, refuses third-project prefixes and notifies canonical IDs', async () => {
  const fed = federationFixture(); const remote = fed.project('other', OTHER);
  try {
    const id = seed(remote.db, 1, { entry_id: `${OTHER}:1` });
    // Register the source identity for notification FK fidelity.
    fed.fed.run('INSERT INTO projects(id,name,path) VALUES (?,?,?)', [UUID, 'own-name', 'C:/cp084-fixture']);
    let result: any;
    await expect(updateEntry(db, { entry_id: 'other:1', version: 1, title: 'Remote updated', target_project: 'other' }, null, undefined, fed.fed)
      .then(value => (result = value))).resolves.toHaveProperty('entry_id', id);
    expect(result.entry_id).toBe(id);
    expect((fed.fed.query('SELECT source_entry_id FROM cross_project_notifications').get() as any).source_entry_id).toBe(id);
    await expect(updateEntry(db, { entry_id: 'third:1', version: body(remote.db, id).version, title: 'No', target_project: 'other' }, null, undefined, fed.fed)).rejects.toThrow("not target_project 'other'");
    expect(body(remote.db, id).title).toBe('Remote updated');
  } finally { remote.db.close(); fed.close(); }
});
for (const reverse of [false, true]) test(`[CHANGE T-A1a] ${reverse ? 'reversed' : 'forward'} mixed request logs successful rows with carrier/revision in request order and records no transition (CP-stm-090 A-W2)`, async () => {
  const a = seed(db, 1), b = seed(db, 2, { invalid_at: '2026-01-01', epistemic_status: 'eliminated' });
  const order = reverse ? ['own-name:2', 'own-name:999', 'own-name:1'] : ['own-name:1', 'own-name:999', 'own-name:2'];
  const result = JSON.parse(await tools(db).sams_get_state.execute({ entry_ids: order }, ctx));
  expect(result.entries.map((row: any) => row.entry_id)).toEqual(reverse ? [b, 'own-name:999', a] : [a, 'own-name:999', b]);
  const logs = db.query<any, []>("SELECT state_entry_id, carrier_message_id, observed_revision FROM injection_log WHERE injection_type='mode3_retrieval' ORDER BY id").all();
  expect(logs.map(row => row.state_entry_id)).toEqual(reverse ? [body(db, b).id, body(db, a).id] : [body(db, a).id, body(db, b).id]);
  expect(logs.every(row => row.carrier_message_id === ctx.messageID && row.observed_revision !== null)).toBe(true);
  expect(db.query<any, []>('SELECT COUNT(*) AS n FROM transition_counts').get().n).toBe(0);
});
test('[CHANGE T-A1a] remote error does not suppress local bookkeeping in OpenCode and MCP', async () => {
  const id = seed(db, 1);const fed=federationFixture();const remote=fed.project('other',OTHER);
  try {
    const openCode=JSON.parse(await tools(db,{federationDb:fed.fed}).sams_get_state.execute({ entry_ids: ['other:999', id] }, ctx));
    expect(openCode.entries.filter((row:any)=>row.error)).toHaveLength(1);
    expect(openCode.entries.find((row:any)=>row.error)).toMatchObject({entry_id:'other:999',error:expect.stringContaining('Entry not found')});
    expect(body(db,id).access_count).toBe(0); // CP-stm-090 A-W1: the local row is logged, not counted
    expect(db.query<any, []>("SELECT COUNT(*) AS n FROM injection_log WHERE injection_type='mode3_retrieval'").get().n).toBe(1);
    const mcp = createMCPTools({ db, readDb: db, federationDb:fed.fed, embeddingProvider: null, sessionContext: { session_id: ctx.sessionID } as any });
    const scaffold:any=await mcp.find(tool => tool.name === 'sams_get_state')!.handler({ entry_ids: [id, 'other:999'] });
    expect(scaffold.entries.filter((row:any)=>row.error)).toHaveLength(1);
    expect(scaffold.entries.find((row:any)=>row.error)).toMatchObject({entry_id:'other:999',error:expect.stringContaining('Entry not found')});
    expect(body(db, id).access_count).toBe(0);
    expect(db.query<any, []>("SELECT COUNT(*) AS n FROM injection_log WHERE injection_type='mode3_retrieval'").get().n).toBe(2);
  } finally {remote.db.close();fed.close();}
});
test('[PRESERVE T-A1a] malformed successful-looking row still aborts the full Mode3 preflight', () => {
  const id = seed(db, 1); const before = snapshot(db);
  logMode3Retrievals(db, [{ entry_id: id, content: longContent }, { entry_id: 'own-name:missing', content: 'Bad' }], ctx.sessionID);
  expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-A2] newest active child is shared by retrieval and both structured refusals', async () => {
  const id = seed(db, 1, { invalid_at: '2026-01-01' }); const row = body(db, id).id;
  seed(db, 2, { supersedes_id: row }); const newest = seed(db, 3, { supersedes_id: row });
  seed(db, 4, { supersedes_id: row, type: 'context_consolidated' });
  expect(fetch(id).superseded_by).toBe(newest); expect(fetch(id).superseded_via).toBe('supersede');
  for (const name of ['sams_update', 'sams_supersede']) {
    const args = name === 'sams_update' ? { entry_id: id, version: 1, title: 'No' } : { entry_id: id, new_content: 'No', reason: 'No' };
    const error = JSON.parse(await tools(db)[name].execute(args, ctx));
    expect(error.code).toBe('ENTRY_SUPERSEDED'); expect(error.superseded_by).toBe(newest);
    expect(error.superseded_via).toBe('supersede'); expect(error.error).toContain(`superseded by ${newest}`);
  }
});
test('[CHANGE T-A2] three-step chain, retired end, cycle and absent replacement retain truthful nulls', () => {
  const a = seed(db, 1, { invalid_at: '2026-01-01' });
  const b = seed(db, 2, { invalid_at: '2026-01-01', supersedes_id: body(db, a).id });
  const c = seed(db, 3, { supersedes_id: body(db, b).id });
  expect(fetch(a).current_successor).toBe(c);
  db.run("UPDATE state_entries SET type='context_consolidated' WHERE entry_id=?", [c]);
  expect(fetch(a).superseded_by).toBe(b); expect(fetch(a).current_successor).toBeNull();
  db.run('UPDATE state_entries SET supersedes_id=? WHERE entry_id=?', [body(db, b).id, a]);
  expect(fetch(a).superseded_by).toBe(b); expect(fetch(a).current_successor).toBeNull();
  const lonely = seed(db, 4, { invalid_at: '2026-01-01' });
  expect(fetch(lonely).superseded_by).toBeNull(); expect(fetch(lonely).superseded_via).toBeNull();
});
test('[CHANGE T-A2] lineage without merge_sources is not a merge even at high generation', async () => {
  const source = seed(db, 1, { invalid_at: '2026-01-01' });
  for (const fields of [{}, { merge_generation: 9 }, { metadata: '{"merge_sources":["other:1"]}' }]) {
    const derived = seed(db, 10 + db.query<any, []>('SELECT COUNT(*) AS n FROM state_entries').get().n, fields);
    db.run("INSERT INTO state_lineage(synthesized_state_entry_id,source_state_entry_id,contribution_type) VALUES (?,?,'primary')", [body(db, derived).id, body(db, source).id]);
  }
  expect(fetch(source).superseded_by).toBeNull();
  const error = JSON.parse(await tools(db).sams_update.execute({ entry_id: source, version: 1, title: 'No' }, ctx));
  expect(error.superseded_by).toBeNull(); expect(error.error).toContain('No usable replacement pointer');
});
for (const active of [true, false]) test(`[PRESERVE G5 C-7] a newer retired merge target ${active ? 'cannot mask an active target' : 'cannot become a replacement'}`, () => {
  const source = seed(db, 1, { invalid_at: '2026-01-01' });
  let current: string | null = null;
  if (active) current = seed(db, 2, { metadata: JSON.stringify({ merge_sources: [source] }) });
  const retired = seed(db, 3, { type: 'context_consolidated', metadata: JSON.stringify({ merge_sources: [source] }) });
  for (const target of [current, retired]) if (target !== null) {
    db.run("INSERT INTO state_lineage(synthesized_state_entry_id,source_state_entry_id,contribution_type) VALUES (?,?,'primary')", [body(db, target).id, body(db, source).id]);
  }
  expect(fetch(source)).toMatchObject({ superseded_by: current, superseded_via: active ? 'merge' : null, current_successor: current });
});
test('[CHANGE T-A2] remote merge pointer follows a later supersession and both write refusals agree', async () => {
  const fed = federationFixture(); const remote = fed.project('other', OTHER);
  try {
    const a = seed(remote.db, 1, { entry_id: `${OTHER}:1` }), b = seed(remote.db, 2, { entry_id: `${OTHER}:2` });
    let merged: any;
    await expect(mergeEntries(remote.db, { source_entry_ids: [a, b], content: longContent }, null)
      .then(value => (merged = value))).resolves.toHaveProperty('merge_generation', 1);
    const next = await supersedeEntry(remote.db, { entry_id: merged.new_entry_id, new_content: 'Current understanding', reason: 'Changed' }, null);
    const row = getState(db, { entry_ids: ['other:1'] }, fed.fed).entries[0];
    expect(row.superseded_by).toBe(merged.new_entry_id); expect(row.superseded_via).toBe('merge'); expect(row.current_successor).toBe(next.new_entry_id);
    for (const name of ['sams_update', 'sams_supersede']) {
      const args = name === 'sams_update' ? { entry_id: 'other:1', version: 1, title: 'No', target_project: 'other' }
        : { entry_id: 'other:1', new_content: 'No', reason: 'No', target_project: 'other' };
      const error = JSON.parse(await tools(db, { federationDb: fed.fed })[name].execute(args, ctx));
      expect(error.superseded_by).toBe(merged.new_entry_id); expect(error.superseded_via).toBe('merge'); expect(error.error).toContain('was merged into');
    }
  } finally { remote.db.close(); fed.close(); }
});
