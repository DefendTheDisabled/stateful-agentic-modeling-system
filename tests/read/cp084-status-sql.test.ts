/** CP-stm-084 B1/C1/C2/D1/D2/D3/E2/F4; tests call baseline-present APIs. */
import { test, expect, beforeEach, afterEach, spyOn, setSystemTime } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { z } from 'zod';
import { executeSamsSQL, executeMaintenanceSQL } from '../../src/read/tools.js';
import { getMaintenanceCandidates } from '../../src/lifecycle/maintenance.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { applyWriteToolRestrictions } from '../../src/plugin/config-hook.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { canonicalizeMigrationManifestV1 } from '../../src/write/migration-source.js';
import { openFederationReadonly, openRegisteredReadDb, resolveRegisteredReadProject } from '../../src/core/federation.js';
import { fixture, seed, body, snapshot, tools, ctx, meta, UUID, OTHER, federationFixture, provider, vectorFor } from '../fixtures/cp084.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { refusedEmbeddingProviderPair } from '../../src/write/embedding.js';
import { createRetryableBrokerProviders } from '../../src/embedding/broker/provider.js';
import { linuxStartupDetail } from '../../src/embedding/broker/custody-backend.js';
let db: Database;
// CP-stm-092 P8/C7: embedding health and the broker realm slot are process-global;
// an earlier file in the same run can leave them unavailable, and these tests read them.
beforeEach(() => { resetEmbeddingHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });
beforeEach(() => { db=fixture().db; });
afterEach(() => db.close());

test('[CHANGE T-B1] every registered tool refuses undeclared keys before any session/bookkeeping/audit/counter effect', async () => {
  seed(db,1); const before=snapshot(db), registered=tools(db);
  for (const [name,tool] of Object.entries(registered)) {
    const response=JSON.parse(await tool.execute({ unknown_field:'mistake' },ctx));
    expect(response.code).toBe('UNKNOWN_PARAMETER'); expect(response.error).toContain(`Unknown parameter(s) for ${name}: unknown_field.`);
    for (const key of Object.keys(tool.args)) expect(response.error).toContain(key);
    expect(snapshot(db)).toBe(before);
  }
});
test('[CHANGE T-B1] supersede hints and dynamically composed final registered arguments', async () => {
  const registered=tools(db);
  const refused=JSON.parse(await registered.sams_supersede.execute({content:'wrong',replacement_content:'wrong'},ctx));
  expect(refused.hints).toEqual({content:'new_content',replacement_content:'new_content'});
  (registered.sams_search.args as any).composed_fixture=z.string().optional();
  const result=JSON.parse(await registered.sams_search.execute({composed_fixture:'declared'},ctx));
  expect(result.code).not.toBe('UNKNOWN_PARAMETER'); expect(result.results).toEqual([]);
});
test('[CHANGE T-E2] default omits all sixteen scoring counters after bookkeeping; opt-in restores them', async () => {
  const id=seed(db,1); const registered=tools(db);
  const fields=['storage_strength','retrieval_strength','last_accessed_at','access_count','avg_access_spacing_days','access_utility_sum','last_useful_accessed_at','avg_useful_spacing_days','negative_feedback_count','created_session_index','last_useful_accessed_session_index','avg_session_gap','content_hash','twu','twem','last_twu_session_index'];
  const normal=JSON.parse(await registered.sams_get_state.execute({entry_ids:[id]},ctx)).entries[0];
  for (const field of fields) expect(normal).not.toHaveProperty(field);
  expect(normal.merge_generation).toBe(0); expect(normal.times_derived).toBe(1); expect(body(db,id).access_count).toBe(0); // CP-stm-090 A-W1
  expect(JSON.parse(await registered.sams_get_state.execute({entry_ids:[id]},ctx))).not.toHaveProperty('legacy_counters');
  const complete=JSON.parse(await registered.sams_get_state.execute({entry_ids:[id],include_scoring:true},ctx)).entries[0];
  for (const field of fields) expect(complete).toHaveProperty(field);
  expect(body(db,id).access_count).toBe(0);
  expect(JSON.parse(await registered.sams_get_state.execute({entry_ids:[id],include_scoring:true},ctx)).legacy_counters).toContain('no longer updates them automatically');
});
async function status(extras: Record<string,any>={},projects?:string[]) {
  const tool=tools(db,extras).sams_status; expect(tool).toBeDefined();
  return JSON.parse(await tool.execute(projects?{projects}:{},ctx));
}
test('[CHANGE T-C1] status counts physical vector holes, maintenance/cursors/failures and is entirely read-only', async () => {
  const id=seed(db,1,{embedding_status:'complete'}); seed(db,2,{embedding_status:'complete'}); vectorFor(db,id); seed(db,3,{embedding_status:'failed'});
  meta(db,'session_counter','100'); meta(db,'last_maintenance_session_index','50');
  meta(db,'last_maintenance_result',JSON.stringify({tasks_run:['task'],tasks_skipped:['session_indexing_backfill'],budget_exceeded:true,duration_ms:201}));
  meta(db,'session_embedding_cursor','cursor'); meta(db,'session_reconciliation_cursor','reconcile');
  db.run("INSERT INTO session_message_embeddings(session_id,message_index,chunk_index,role,content_hash,embedding_status) VALUES ('cp084-session',1,0,'user','failed-message','failed'),('cp084-session',2,0,'assistant','complete-message','complete')");
  const before=snapshot(db); const report=(await status({embeddingProvider:provider()})).projects[0];
  expect(report.state_entries.by_embedding_status).toEqual({complete:2,failed:1}); expect(report.state_entries.complete_without_vector).toBe(1);
  expect(report.maintenance.sessions_since).toBe(50); expect(report.maintenance.recorded_at).toMatch(/Z$/); expect(report.maintenance.duration_ms).toBe(201);
  expect(report.session_index.session_embedding_cursor).toBe('cursor');
  // CP-stm-086 B4: the retired reconciliation cursor stays stored (inert) but is no longer reported.
  expect('session_reconciliation_cursor' in report.session_index).toBe(false);
  expect(report.anomalies.join('\n')).toContain('lack a stored vector'); expect(report.anomalies.join('\n')).toContain('session_indexing_backfill'); expect(report.embedding_service.available).toBe(true);
  expect(report.anomalies).toContain('50 sessions since last recorded maintenance');
  expect(report.anomalies).toContain('1 current state-entry embeddings failed');
  expect(report.anomalies).toContain('1 session-message embeddings failed');
  expect(report.anomalies).toContain('Last maintenance run exceeded its budget');
  expect(report.session_index.by_embedding_status).toEqual({ complete: 1, failed: 1 });
  expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-C1] status recognizes recorded session-backfill skips and deferrals, not successful or lookalike task markers', async () => {
  meta(db,'session_counter','10'); meta(db,'last_maintenance_session_index','10');
  const markers=[
    'session_indexing_backfill:skipped_v2_suspected',
    'session_indexing_backfill:skipped_no_session_scope',
    'session_indexing_backfill:skipped_no_project_id',
    'session_indexing_backfill:deferred_state_queue',
    'session_indexing_backfill:skipped_no_session_db',
  ];
  const cases=[
    ...markers.flatMap(marker=>[
      {tasks_run:[marker],tasks_skipped:[],expected:marker},
      {tasks_run:[],tasks_skipped:[marker],expected:marker},
    ]),
    {tasks_run:[],tasks_skipped:['session_indexing_backfill'],expected:'Last maintenance run skipped session_indexing_backfill'},
    {tasks_run:['session_indexing_backfill:10p/8f/4e/repair:2r/3s/2f'],tasks_skipped:[],expected:null},
    {tasks_run:['embedding_backfill:skipped_v2_suspected','session_indexing_backfill:deferred_state_queue_done','session_indexing_backfill'],tasks_skipped:['session_orphan_cleanup'],expected:null},
  ];
  for (const row of cases) {
    meta(db,'last_maintenance_result',JSON.stringify({tasks_run:row.tasks_run,tasks_skipped:row.tasks_skipped,budget_exceeded:false,duration_ms:1}));
    const before=snapshot(db),report=(await status()).projects[0];
    expect(report.maintenance.tasks_run).toEqual(row.tasks_run); expect(report.maintenance.tasks_skipped).toEqual(row.tasks_skipped);
    const anomalies=report.anomalies.filter((item:string)=>item.includes('session_indexing_backfill'));
    if (row.expected===null) expect(anomalies).toEqual([]);
    else {expect(anomalies).toHaveLength(1);expect(anomalies[0]).toContain(row.expected);}
    expect(snapshot(db)).toBe(before);
  }
});
test('[CHANGE T-C1] unreadable vectors are unknown, null provider unknown, and local refusal overrides healthy realm', async () => {
  db.exec('DROP TABLE vec_state_entries');
  const missing=(await status()).projects[0]; expect(missing.state_entries.complete_without_vector).toBe('unknown'); expect(missing.embedding_service).toBe('unknown'); expect(missing.anomalies.join('\n')).toContain('Vector table unreadable');
  expect(missing.maintenance).toBe('no record');
  expect(missing.anomalies).toContain('No maintenance record (absence does not establish that maintenance never ran)');
  const refusal={...provider(),localUnavailable:{reason:'broker_composition_refused',detail:'realm_composition_conflict'}};
  const report=(await status({embeddingProvider:refusal})).projects[0];
  expect(report.embedding_service).toEqual({available:false,reason:'broker_composition_refused',mode:'gpu',mode_source:'default',gpu:{state:'not_started'}}); expect(report.anomalies.join('\n')).toContain('Local embedding service unavailable');
});
test('[CHANGE CP-stm-092 P7/G7] a refused provider reports broker_cannot_start with its own cause before any embed; another provider sees only the realm fact', async () => {
  // Known at construction: the realm is still healthy, and status already reports the refusal.
  const cold=refusedEmbeddingProviderPair('model_artifacts_absent').foreground;
  const before=(await status({embeddingProvider:cold})).projects[0];
  expect(before.embedding_service).toEqual({available:false,reason:'broker_cannot_start',detail:'model_artifacts_absent',source:'this_provider',mode:'gpu',mode_source:'default',gpu:{state:'not_started'}});
  expect(before.anomalies).toContain('Local embedding service unavailable: broker_cannot_start');
  // Two refused providers in one process, different causes: each reports its own, also after one
  // of them has entered the realm condition.
  const a=refusedEmbeddingProviderPair('unsupported_platform').foreground, b=refusedEmbeddingProviderPair('untabled_provider').foreground;
  expect(await a.embedQuery('enter the realm condition')).toBeNull();
  expect((await status({embeddingProvider:a})).projects[0].embedding_service).toEqual({available:false,reason:'broker_cannot_start',detail:'unsupported_platform',source:'this_provider',mode:'gpu',mode_source:'default',gpu:{state:'not_started'}});
  expect((await status({embeddingProvider:b})).projects[0].embedding_service).toEqual({available:false,reason:'broker_cannot_start',detail:'untabled_provider',source:'this_provider',mode:'gpu',mode_source:'default',gpu:{state:'not_started'}});
  // A healthy provider in a realm holding another provider's refusal: the realm fact, and no cause.
  const healthy=(await status({embeddingProvider:provider()})).projects[0].embedding_service;
  expect(healthy).toMatchObject({available:false,reason:'broker_cannot_start',source:'realm',detail_unknown:'entered by another provider in this process'});
  expect(healthy).not.toHaveProperty('detail'); expect(typeof healthy.since).toBe('string');
  // The outer guards are unchanged: no provider is still 'unknown'.
  expect((await status()).projects[0].embedding_service).toBe('unknown');
});
test('[CP-stm-093 3872] status keeps failed pre-slot qualification and later slot conflict project-local', async () => {
  const detail=linuxStartupDetail('linux_runtime_directory_unavailable',true), notices:string[]=[];
  let attempts=0;
  const pair=createRetryableBrokerProviders({modelId:'test',dimensions:768,initialDetail:detail,
    onLocalNotice:kind=>{notices.push(kind);}, compose:()=>++attempts===1?{kind:'retry',detail}:{kind:'conflict'}});
  const before=(await status({embeddingProvider:pair.foreground})).projects[0].embedding_service;
  expect(before).toMatchObject({available:false,reason:'broker_unavailable',source:'this_provider',startup_detail:detail,setup_action:detail.setup_action});
  expect(await pair.foreground.embedQuery('first failed qualification')).toBeNull();
  expect((await status({embeddingProvider:provider()})).projects[0].embedding_service).toEqual({available:true,mode:'gpu',mode_source:'default',gpu:{state:'not_started'}});
  expect(await pair.background.embedQuery('later qualified but incompatible slot')).toBeNull();
  const after=(await status({embeddingProvider:pair.foreground})).projects[0].embedding_service;
  expect(after).toEqual({available:false,reason:'broker_composition_refused',mode:'gpu',mode_source:'default',gpu:{state:'not_started'}});
  expect((await status({embeddingProvider:provider()})).projects[0].embedding_service).toEqual({available:true,mode:'gpu',mode_source:'default',gpu:{state:'not_started'}});
  expect(notices).toEqual(['unavailable']);
});
test('[CHANGE T-C1] named projects isolate missing/ambiguous/inactive/identity faults and count notifications without consuming them', async () => {
  const fed=federationFixture(); const a=fed.project('other',OTHER), b=fed.project('duplicate', '33333333-3333-4333-8333-333333333333');
  const readFed=new Database(join(fed.root,'.sams','federation.db'),{readonly:true});
  try {
    fed.fed.run("INSERT INTO projects(id,name,path,active) VALUES ('duplicate-id','duplicate','C:/missing',1),('inactive','inactive','C:/inactive',0)");
    fed.fed.run("INSERT INTO cross_project_notifications(from_project_id,to_project_id,notification_type,content,created_at) VALUES (?,?,'info','not consumed','2026-02-02 00:00:00')",[b.db.query<any, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get().value,OTHER]);
    fed.fed.run("INSERT INTO cross_project_notifications(from_project_id,to_project_id,notification_type,content,read,created_at,read_at) VALUES (?,?,'info','already read',1,'2026-01-01 00:00:00','2026-01-02 00:00:00')",[b.db.query<any, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get().value,OTHER]);
    meta(a.db,'project_uuid','mismatched');
    const before=snapshot(fed.fed), remoteBefore=snapshot(a.db);
    const result=await status({federationDb:fed.fed,federationReadDb:readFed},['other','unknown','duplicate','inactive']);
    expect(result.projects[0].anomalies.join('\n')).toContain('identity mismatch');
    expect(result.projects[1].error).toContain('not found'); expect(result.projects[2].error).toContain('Ambiguous'); expect(result.projects[3].error).toContain('inactive');
    meta(a.db,'project_uuid',OTHER);
    const correct=(await status({federationDb:fed.fed,federationReadDb:readFed},['other'])).projects[0];
    expect(correct.notifications.unread).toBe(1); expect(correct.notifications.oldest_unread_at).toBe('2026-02-02T00:00:00.000Z');
    expect(correct).not.toHaveProperty('embedding_service'); expect(snapshot(fed.fed)).toBe(before);
    meta(a.db,'project_uuid','mismatched'); // Restore only fixture setup to compare read-only effects.
    expect(snapshot(a.db)).toBe(remoteBefore);
  } finally {readFed.close();a.db.close();b.db.close();fed.close();}
});
test('[CHANGE T-C1] sams_status is registered and effective for a non-manager; sams_sql remains denied', async () => {
  const cfg:any={permission:{'*':'allow'},agent:{associate:{},'state-manager':{}}}; applyWriteToolRestrictions(cfg);
  const registered=tools(db); expect(registered.sams_status).toBeDefined();
  const permissions={...cfg.permission,...cfg.agent.associate.permission};
  expect(permissions.sams_status??permissions['*']).toBe('allow'); expect(permissions.sams_sql).toBe('deny');
  expect(JSON.parse(await registered.sams_status.execute({}, {...ctx,agent:'associate'})).projects).toHaveLength(1);
});

test('[PRESERVE G5 S-5] status distinguishes overdue boundaries, missing records and budget outcomes', async () => {
  const noRecord = 'No maintenance record (absence does not establish that maintenance never ran)';
  const cases = [
    { last: '61', result: true, budget: false, since: 39, missing: false },
    { last: '60', result: true, budget: false, since: 40, missing: false },
    { last: '59', result: true, budget: false, since: 41, missing: false },
    { last: '100', result: true, budget: true, since: 0, missing: false },
    { last: '100', result: true, budget: false, since: 0, missing: false },
    { last: '100', result: false, budget: false, since: null, missing: true },
    { last: undefined, result: true, budget: false, since: null, missing: true },
    { last: undefined, result: false, budget: false, since: null, missing: true },
  ];
  for (const row of cases) {
    db.run("DELETE FROM project_meta WHERE key IN ('last_maintenance_session_index','last_maintenance_result')");
    meta(db, 'session_counter', '100');
    if (row.last !== undefined) meta(db, 'last_maintenance_session_index', row.last);
    if (row.result) meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: row.budget, duration_ms: 1 }));
    const before = snapshot(db), report = (await status()).projects[0];
    expect(report.anomalies.filter((text: string) => text.includes('sessions since last recorded maintenance')))
      .toEqual(row.since !== null && row.since >= 40 ? [`${row.since} sessions since last recorded maintenance`] : []);
    expect(report.anomalies.includes(noRecord)).toBe(row.missing);
    expect(report.anomalies.includes('Last maintenance run exceeded its budget')).toBe(row.budget);
    if (row.missing) expect(report.maintenance).toBe('no record');
    expect(snapshot(db)).toBe(before);
  }
});

test('[PRESERVE G5 S-5] invalidated or retired failed states and nonfailed session rows do not invent failure anomalies', async () => {
  seed(db, 1, { embedding_status: 'failed', invalid_at: '2026-01-01' });
  seed(db, 2, { embedding_status: 'failed', type: 'context_consolidated' });
  seed(db, 3, { embedding_status: 'pending' });
  db.run("INSERT INTO session_message_embeddings(session_id,message_index,chunk_index,role,content_hash,embedding_status) VALUES ('cp084-session',1,0,'user','pending-message','pending'),('cp084-session',2,0,'assistant','complete-message','complete')");
  const before = snapshot(db), report = (await status()).projects[0];
  expect(report.state_entries.by_embedding_status).toEqual({ pending: 1 });
  expect(report.session_index.by_embedding_status).toEqual({ complete: 1, pending: 1 });
  expect(report.anomalies.filter((text: string) => text.includes('embeddings failed'))).toEqual([]);
  expect(snapshot(db)).toBe(before);
});

test('[PRESERVE G5 S-5] named status closes the real transient handle without leaving a live statement', async () => {
  const fed = federationFixture(), remote = fed.project('other', OTHER);
  remote.db.close(); Bun.gc(true);
  const rename = () => { renameSync(remote.dbPath, `${remote.dbPath}.moved`); renameSync(`${remote.dbPath}.moved`, remote.dbPath); };
  if (process.platform === 'win32') expect(rename).not.toThrow();
  const realClose = Database.prototype.close, closed: string[] = [], refused: string[] = [];
  const probe = spyOn(Database.prototype, 'close').mockImplementation(function (this: Database) {
    closed.push(this.filename);
    try { return realClose.call(this, true); }
    catch (error) { refused.push(`${this.filename}: ${String(error)}`); throw error; }
  } as any);
  try {
    const result = await status({ federationDb: fed.fed }, ['other']);
    expect(result.projects[0].error).toBeUndefined();
    expect(closed.filter(path => path === remote.dbPath)).toHaveLength(1);
    expect(refused).toEqual([]);
    if (process.platform === 'win32') expect(rename).not.toThrow(); // No GC after status.
  } finally { probe.mockRestore(); remote.db.close(); fed.close(); Bun.gc(true); }
});

/**
 * CP-stm-102 C-7 / §7.4: a registered remote project holding carried ratings for three heads at a fixed call time
 * (2026-10-14T12:00Z, ratings 3 active days old): OTHER:2 has no renewal (listed), OTHER:4 is renewed by an indexed
 * session mention, OTHER:6 by a later entry naming it. Inserts use db.run so no statement object outlives the fixture.
 */
function carryRemote(fed: ReturnType<typeof federationFixture>) {
  const remote = fed.project('other', OTHER);
  const day = (k: number) => new Date(Date.UTC(2026, 9, 14 - k)).toISOString().slice(0, 10);
  const add = (n: number, options: { created: string; supersedes?: number; retired?: boolean; content?: string }): number => Number(remote.db.run(
    `INSERT INTO state_entries(entry_id, type, title, content, compact_summary, metadata, actor_type, created_at, modified_at,
       supersedes_id, invalid_at, epistemic_status, injection_priority)
     VALUES (?, 'observation', ?, ?, 'A summary', '{"compact_summary_source":"agent_generated"}', 'agent', ?, ?, ?, ?, ?, 'SEARCH_AVAILABLE')`,
    [`${OTHER}:${n}`, `Carry fixture ${n}`, options.content ?? `Body ${n}`, options.created, options.created, options.supersedes ?? null,
      options.retired ? '2026-10-02 00:00:00' : null, options.retired ? 'superseded' : 'asserted']).lastInsertRowid);
  const pair = (n: number): number => { // a retired predecessor rated 3 days ago, and its current successor n + 1
    const predecessor = add(n, { created: `${day(6)} 00:00:00`, retired: true });
    remote.db.run(`INSERT INTO retrieval_feedback(state_entry_id, session_id, retrieval_mode, useful_score, created_at, feedback_actor_type)
      VALUES (?, 's', 'context', 0.8, ?, 'agent')`, [predecessor, `${day(3)} 09:00:00`]);
    return add(n + 1, { created: `${day(3)} 12:00:00`, supersedes: predecessor });
  };
  for (let k = 5; k >= 0; k--) remote.db.run('INSERT INTO sessions(id, started_at) VALUES (?, ?)', [`s-${day(k)}`, `${day(k)} 10:00:00`]);
  pair(1);
  pair(3);
  remote.db.run(`INSERT INTO session_message_embeddings(id, session_id, message_index, chunk_index, role, content_hash, embedding_status, created_at)
    VALUES (1, 'ses', 1, 0, 'user', 'h', 'complete', ?)`, [`${day(1)} 13:00:00`]);
  remote.db.run("INSERT INTO session_content_fts(rowid, session_id, message_id, chunk_index, content) VALUES (1, 'ses', 1, 0, 'we revisited other:4 today')");
  pair(5);
  add(7, { created: `${day(1)} 13:00:00`, content: 'Follow-up on other:6.' });
  return remote;
}
/** The existing real-handle probe: close once, never with a live statement (close(true) refuses), and the file stays renamable without GC. */
async function namedStatusWithCloseProbe(fed: ReturnType<typeof federationFixture>, remote: { db: Database; dbPath: string }) {
  remote.db.close(); Bun.gc(true);
  const rename = () => { renameSync(remote.dbPath, `${remote.dbPath}.moved`); renameSync(`${remote.dbPath}.moved`, remote.dbPath); };
  if (process.platform === 'win32') expect(rename).not.toThrow();
  const realClose = Database.prototype.close, closed: string[] = [], refused: string[] = [];
  const probe = spyOn(Database.prototype, 'close').mockImplementation(function (this: Database) {
    closed.push(this.filename);
    try { return realClose.call(this, true); }
    catch (error) { refused.push(`${this.filename}: ${String(error)}`); throw error; }
  } as any);
  try {
    const result = await status({ federationDb: fed.fed }, ['other']);
    return { result, closed, refused, renamable: () => { if (process.platform === 'win32') expect(rename).not.toThrow(); } };
  } finally { probe.mockRestore(); }
}
test('[CP-102 C-7] named status over carried-rating, citation and mention data lists the unrenewed head and still closes the real transient handle', async () => {
  setSystemTime(new Date('2026-10-14T12:00:00.000Z'));
  const fed = federationFixture(), remote = carryRemote(fed);
  try {
    const { result, closed, refused, renamable } = await namedStatusWithCloseProbe(fed, remote);
    expect(result.projects[0].error).toBeUndefined();
    const carried = result.projects[0].curation.carried_unrenewed;
    expect(carried.error).toBeUndefined();
    expect(carried.count).toBe(1);
    expect(carried.items.map((item: { entry_id: string }) => item.entry_id)).toEqual([`${OTHER}:2`]);
    expect(closed.filter(path => path === remote.dbPath)).toHaveLength(1);
    expect(refused).toEqual([]);
    renamable(); // No GC after status.
  } finally { remote.db.close(); fed.close(); Bun.gc(true); setSystemTime(); }
});
test('[CP-102 C-7] a failing carried_unrenewed class reports its own error, the other classes still report, and the handle still closes cleanly', async () => {
  setSystemTime(new Date('2026-10-14T12:00:00.000Z'));
  const fed = federationFixture(), remote = carryRemote(fed);
  remote.db.run('DROP TABLE retrieval_feedback');
  try {
    const { result, closed, refused, renamable } = await namedStatusWithCloseProbe(fed, remote);
    expect(result.projects[0].error).toBeUndefined();
    const curation = result.projects[0].curation;
    expect(typeof curation.carried_unrenewed.error).toBe('string');
    expect(curation.carried_unrenewed).not.toHaveProperty('count');
    for (const name of ['awaiting_summary', 'oversized', 'identical_content', 'fragment_cluster', 'high_merge_generation']) {
      expect(curation[name].error).toBeUndefined();
      expect(curation[name].count).toBe(0);
    }
    expect(closed.filter(path => path === remote.dbPath)).toHaveLength(1);
    expect(refused).toEqual([]);
    renamable(); // No GC after status.
  } finally { remote.db.close(); fed.close(); Bun.gc(true); setSystemTime(); }
});

test('[PRESERVE G5 S-5] registered read selectors exclude inactive UUIDs and names even when their databases exist', () => {
  const fed = federationFixture();
  const dormant = fed.project('dormant', '33333333-3333-4333-8333-333333333333');
  const old = fed.project('twin-old', '44444444-4444-4444-8444-444444444444');
  const current = fed.project('twin-new', '55555555-5555-4555-8555-555555555555');
  try {
    fed.fed.run('UPDATE projects SET active=0 WHERE id IN (?,?)', ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']);
    fed.fed.run("UPDATE projects SET name='twin' WHERE id IN (?,?)", ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555']);
    expect(() => resolveRegisteredReadProject(fed.fed, '33333333-3333-4333-8333-333333333333')).toThrow('Registered project is inactive: 33333333-3333-4333-8333-333333333333');
    expect(() => resolveRegisteredReadProject(fed.fed, 'dormant')).toThrow('Registered project not found: dormant');
    expect(resolveRegisteredReadProject(fed.fed, 'twin').id).toBe('55555555-5555-4555-8555-555555555555');
    fed.fed.run('INSERT INTO projects(id,name,path) VALUES (?,?,?)', ['66666666-6666-4666-8666-666666666666', 'ghost', join(fed.root, 'ghost-dir')]);
    expect(() => resolveRegisteredReadProject(fed.fed, 'ghost')).toThrow('Project database not found: ghost');
  } finally { dormant.db.close(); old.db.close(); current.db.close(); fed.close(); }
});

test('[PRESERVE G5 S-5] production federation and project read helpers remain natively read-only after query_only OFF', () => {
  const fed = federationFixture(), remote = fed.project('other', OTHER);
  const handles = [openFederationReadonly(fed.root), openRegisteredReadDb(resolveRegisteredReadProject(fed.fed, 'other'))];
  try {
    for (const [index, read] of handles.entries()) {
      expect(read.query('PRAGMA query_only').get()).toEqual({ query_only: 1 });
      read.exec('PRAGMA query_only=OFF');
      expect(read.query('PRAGMA query_only').get()).toEqual({ query_only: 0 });
      expect(() => read.exec(index === 0 ? "INSERT INTO project_groups(name) VALUES ('forbidden')" : "UPDATE project_meta SET value='forbidden' WHERE key='project_name'")).toThrow(/readonly/i);
    }
    expect(fed.fed.query('SELECT name FROM project_groups').all()).toEqual([]);
    expect(remote.db.query("SELECT value FROM project_meta WHERE key='project_name'").get()).toEqual({ value: 'other' });
  } finally { for (const read of handles) read.close(); remote.db.close(); fed.close(); }
});

test('[CHANGE T-F4] full pending counts exceed 50 while status lists ten and the held block lists fifty from one eligibility', async () => {
  for(let n=1;n<=61;n++) seed(db,n,{estimated_tokens:100+n,metadata:'{"compact_summary_source":"extractive"}'});
  seed(db,80,{estimated_tokens:1000,metadata:'{"compact_summary_source":"extractive"}',invalid_at:'2026-01-01'});
  seed(db,81,{estimated_tokens:1000,metadata:'{"compact_summary_source":"extractive"}',type:'context_consolidated'});
  const before=snapshot(db), candidates:any=await getMaintenanceCandidates(db);
  expect(candidates).toHaveProperty('awaiting_summary');
  expect(candidates.awaiting_summary.count).toBe(61); expect(candidates.awaiting_summary.items).toHaveLength(10);
  const text=new SystemInstructionHandler(db,CONFIG_DEFAULTS).getInstructions('state-manager',true,'pending-fixture')!;
  expect((text.match(/\| 11111111-1111-4111-8111-111111111111:/g)??[])).toHaveLength(50);
  expect(text).toContain("Otherwise write its summary as your Summaries instructions describe, and set it with `sams_update`'s `compact_summary` parameter.");
  expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-F4] structural classes have uncapped counts, five-member previews and current active member quarantine at any age', async () => {
  for(let n=1;n<=12;n++) seed(db,n,{estimated_tokens:2100+n,merge_generation:3+n});
  for(let n=20;n<27;n++) seed(db,n,{estimated_tokens:100,subject_type:'concept',subject_id:'small',content_hash:'duplicate'});
  for(let n=30;n<36;n++) seed(db,n,{estimated_tokens:100,subject_type:'concept',subject_id:'retired-only',type:'context_consolidated',content_hash:'retired-duplicate',merge_generation:10});
  seed(db,40,{estimated_tokens:8000,merge_generation:99,invalid_at:'2026-01-01',content_hash:'duplicate',subject_type:'concept',subject_id:'small'});
  seed(db,41,{estimated_tokens:100,content_hash:'duplicate',injection_priority:'ARCHIVE'});
  const before=snapshot(db), c:any=await getMaintenanceCandidates(db);
  expect(c).toHaveProperty('oversized');
  expect(c.oversized.count).toBe(12);expect(c.oversized.items).toHaveLength(10);expect(c.high_merge_generation.count).toBe(12);
  expect(c.identical_content.count).toBe(1); expect(c.identical_content.items[0].member_count).toBe(7);expect(c.identical_content.items[0].entry_ids).toHaveLength(5);
  expect(c.fragment_cluster.count).toBe(1);expect(c.fragment_cluster.items[0].member_count).toBe(7);expect(c.fragment_cluster.items[0].entry_ids).toHaveLength(5);
  expect(c).not.toHaveProperty('stale_entry');expect(c).not.toHaveProperty('promotion');expect(c).not.toHaveProperty('demotion');expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-F4] failing class query reports its own error while other classes still report', async () => {
  seed(db,1,{estimated_tokens:3000});const original=db.query.bind(db);
  const query=spyOn(db,'query').mockImplementation(((sql:string,...args:any[])=>{
    if(sql.includes('json_extract(metadata')) throw new Error('fixture pending query failed');return (original as any)(sql,...args);
  }) as any);
  try { const c:any=await getMaintenanceCandidates(db);expect(c.awaiting_summary).toEqual({error:'fixture pending query failed'});expect(c).toHaveProperty('oversized');expect(c.oversized.count).toBe(1);expect(c.identical_content).toEqual({count:0,items:[]}); }
  finally {query.mockRestore();}
});

test('[PRESERVE G5 S-5] curation includes generation three but excludes exactly two thousand tokens', async () => {
  const gen2 = seed(db, 1, { estimated_tokens: 100, merge_generation: 2 });
  const gen3 = seed(db, 2, { estimated_tokens: 100, merge_generation: 3 });
  const gen4 = seed(db, 3, { estimated_tokens: 100, merge_generation: 4 });
  const boundary = seed(db, 4, { estimated_tokens: 2000 });
  const oversized = seed(db, 5, { estimated_tokens: 2001 });
  const before = snapshot(db), report: any = await getMaintenanceCandidates(db);
  expect(report.high_merge_generation.count).toBe(2);
  expect(report.high_merge_generation.items.map((row: any) => row.entry_id)).toEqual([gen4, gen3]);
  expect(report.oversized.count).toBe(1);
  expect(report.oversized.items.map((row: any) => row.entry_id)).toEqual([oversized]);
  expect(report.high_merge_generation.items.map((row: any) => row.entry_id)).not.toContain(gen2);
  expect(report.oversized.items.map((row: any) => row.entry_id)).not.toContain(boundary);
  expect(snapshot(db)).toBe(before);
});

test('[CHANGE T-H3] ahead counts each current active entry once across three coordinates and reports future maintenance', async () => {
  meta(db, 'session_counter', '100'); meta(db, 'last_maintenance_session_index', '101');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: false }));
  seed(db, 1, { created_session_index: 101 });
  seed(db, 2, { last_useful_accessed_session_index: 101 });
  seed(db, 3, { last_twu_session_index: 101 });
  seed(db, 4, { created_session_index: 102, last_useful_accessed_session_index: 103, last_twu_session_index: 104 });
  seed(db, 5, { created_session_index: 200, invalid_at: '2026-01-01' });
  seed(db, 6, { last_twu_session_index: 200, type: 'context_consolidated' });
  seed(db, 7, { created_session_index: 100, last_useful_accessed_session_index: 100, last_twu_session_index: 100 });
  const before = snapshot(db), report = (await status()).projects[0];
  expect(report.state_entries.session_numbers_ahead).toBe(4);
  expect(report.anomalies).toContain("4 current entries carry a session number above this project's session count (100)");
  expect(report.anomalies).toContain("The last maintenance record (session 101) is ahead of this project's session count (100)");
  expect(report.maintenance.current_session_index).toBe(100); expect(report.maintenance.sessions_since).toBe(-1);
  expect(snapshot(db)).toBe(before);
});
for (const counter of [undefined, '100.5', 'not-a-number', '-1', '']) {
  test(`[CHANGE T-H3] unknown counter ${counter === undefined ? 'missing' : JSON.stringify(counter)} is not zero NaN or fractional`, async () => {
    if (counter === undefined) db.run("DELETE FROM project_meta WHERE key='session_counter'");
    else meta(db, 'session_counter', counter);
    meta(db, 'last_maintenance_session_index', '110');
    meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: false }));
    seed(db, 1, { created_session_index: 200 });
    const before = snapshot(db), report = (await status()).projects[0];
    expect(report.state_entries.session_numbers_ahead).toBe('unknown');
    expect(report.maintenance.current_session_index).toBeNull(); expect(report.maintenance.sessions_since).toBeNull();
    expect(report.anomalies.filter((text: string) => text.includes("project's session count"))).toEqual([]);
    expect(snapshot(db)).toBe(before);
  });
}
test('[CHANGE T-H3] zero counter counts one but excludes equal zero and quarantined entries', async () => {
  meta(db, 'session_counter', '0'); meta(db, 'last_maintenance_session_index', '0');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: false }));
  seed(db, 1, { created_session_index: 1 }); seed(db, 2, { created_session_index: 0 });
  seed(db, 3, { last_twu_session_index: 1, invalid_at: '2026-01-01' });
  seed(db, 4, { last_useful_accessed_session_index: 1, type: 'context_consolidated' });
  const before = snapshot(db), report = (await status()).projects[0];
  expect(report.state_entries.session_numbers_ahead).toBe(1); expect(report.maintenance.current_session_index).toBe(0);
  expect(report.maintenance.sessions_since).toBe(0);
  expect(report.anomalies).toContain("1 current entries carry a session number above this project's session count (0)");
  expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-H3] unreadable session-coordinate count stays unknown with the actual error', async () => {
  meta(db, 'session_counter', '100'); seed(db, 1, { created_session_index: 101 });
  const before = snapshot(db), original = db.query.bind(db);
  const query = spyOn(db, 'query').mockImplementation(((sql: string, ...args: any[]) => {
    if (sql.includes('created_session_index > ?')) throw new Error('fixture session-coordinate query failed');
    return (original as any)(sql, ...args);
  }) as any);
  try {
    const report = (await status()).projects[0];
    expect(report.state_entries.session_numbers_ahead).toBe('unknown');
    expect(report.state_entries.session_numbers_error).toBe('fixture session-coordinate query failed');
    expect(report.anomalies).toContain('Session-number count unreadable: fixture session-coordinate query failed');
    expect(snapshot(db)).toBe(before);
  } finally { query.mockRestore(); }
});
test('[CHANGE T-H3] each report reads the validated counter once for counts and maintenance', async () => {
  meta(db, 'session_counter', '100'); meta(db, 'last_maintenance_session_index', '90');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: false }));
  seed(db, 1, { created_session_index: 101 });
  const original = db.query.bind(db); let reads = 0;
  const query = spyOn(db, 'query').mockImplementation(((sql: string, ...args: any[]) => {
    if (sql === "SELECT value FROM project_meta WHERE key = 'session_counter'") reads++;
    return (original as any)(sql, ...args);
  }) as any);
  try {
    const report = (await status()).projects[0];
    expect(reads).toBe(1); expect(report.state_entries.session_numbers_ahead).toBe(1);
    expect(report.maintenance.current_session_index).toBe(100); expect(report.maintenance.sessions_since).toBe(10);
  } finally { query.mockRestore(); }
});
test('[PRESERVE T-H3] equal below unknown row coordinates and quarantined residue raise no ahead anomaly', async () => {
  meta(db, 'session_counter', '100'); meta(db, 'last_maintenance_session_index', '100');
  meta(db, 'last_maintenance_result', JSON.stringify({ tasks_run: [], tasks_skipped: [], budget_exceeded: false }));
  seed(db, 1, { created_session_index: 100, last_useful_accessed_session_index: 90, last_twu_session_index: 100 });
  seed(db, 2, { created_session_index: null, last_useful_accessed_session_index: null, last_twu_session_index: null });
  seed(db, 3, { created_session_index: 101, invalid_at: '2026-01-01' });
  seed(db, 4, { created_session_index: 101, type: 'context_consolidated' });
  const before = snapshot(db), report = (await status()).projects[0];
  expect(report.anomalies.filter((text: string) => text.includes("project's session count"))).toEqual([]);
  expect(report.maintenance.sessions_since).toBe(0); expect(snapshot(db)).toBe(before);
});

// These literals intentionally do not import the new constant: baseline gates are behavioral.
const designedSections = ['project-identity', 'project-status', 'standing-decisions'];
test('[CHANGE T-F4-long] exact three long-by-design sections are count-only while ordinary NULL and near names stay oversized', async () => {
  for (const [n, section] of designedSections.entries()) seed(db, n + 1, { section, estimated_tokens: 2001 });
  const ordinarySections = [null, 'working-model/backbone', 'Project-status', 'project-status/extra', 'project-status ',
    'project-identity-extra', 'rules-in-force', 'project-map'];
  const ordinary = ordinarySections.map((section, n) => seed(db, n + 10, { section, estimated_tokens: 2001 }));
  for (const [n, section] of designedSections.entries()) {
    seed(db, n + 30, { section, estimated_tokens: 2000 });
    seed(db, n + 40, { section, estimated_tokens: 9000, invalid_at: '2026-01-01' });
    seed(db, n + 50, { section, estimated_tokens: 9000, type: 'context_consolidated' });
  }
  const before = snapshot(db), report: any = await getMaintenanceCandidates(db);
  expect(report.oversized.count).toBe(8); expect(report.oversized.items.map((row: any) => row.entry_id).sort()).toEqual(ordinary.sort());
  expect(report.long_by_design).toBe(3); expect(JSON.stringify(report.long_by_design)).toBe('3');
  expect((await status()).projects[0].curation.long_by_design).toBe(3); expect(snapshot(db)).toBe(before);
});
test('[CHANGE R-1] standing-decisions near-miss names remain ordinary oversized candidates', async () => {
  seed(db, 1, { section: 'standing-decisions', estimated_tokens: 2001 });
  const nearMisses = ['Standing-decisions', 'standing-decisions/extra', 'standing-decisions ',
    'standing-decision', 'standing-decisions-extra'];
  const ordinary = nearMisses.map((section, n) => seed(db, n + 10, { section, estimated_tokens: 2001 }));
  const before = snapshot(db), report: any = await getMaintenanceCandidates(db);
  expect(report.oversized.count).toBe(nearMisses.length);
  expect(report.oversized.items.map((row: any) => row.entry_id).sort()).toEqual(ordinary.sort());
  expect(report.long_by_design).toBe(1); expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-F4-long] long-by-design query failure reports error without listing any entry or hiding ordinary candidates', async () => {
  seed(db, 1, { section: 'project-status', estimated_tokens: 3000 });
  const ordinary = seed(db, 2, { section: null, estimated_tokens: 3000 }), before = snapshot(db), original = db.query.bind(db);
  const query = spyOn(db, 'query').mockImplementation(((sql: string, ...args: any[]) => {
    if (sql.includes('AND section IN (')) throw new Error('fixture long-by-design query failed');
    return (original as any)(sql, ...args);
  }) as any);
  try {
    const report: any = await getMaintenanceCandidates(db);
    expect(report.long_by_design).toEqual({ error: 'fixture long-by-design query failed' });
    expect(report.oversized.count).toBe(1); expect(report.oversized.items[0].entry_id).toBe(ordinary);
    expect(report.identical_content).toEqual({ count: 0, items: [] }); expect(snapshot(db)).toBe(before);
  } finally { query.mockRestore(); }
});
test('[PRESERVE T-F4-long] designed sections remain eligible for all non-length curation classes', async () => {
  for (const [n, section] of designedSections.entries()) seed(db, n + 1, { section, estimated_tokens: 2100,
    merge_generation: 3, metadata: '{"compact_summary_source":"extractive"}', content_hash: n < 2 ? 'same-curated-content' : null });
  for (let n = 10; n < 15; n++) seed(db, n, { section: 'standing-decisions', estimated_tokens: 100, subject_type: 'concept', subject_id: 'curated-fragments' });
  const before = snapshot(db), report: any = await getMaintenanceCandidates(db);
  expect(report.awaiting_summary.count).toBe(3); expect(report.high_merge_generation.count).toBe(3);
  expect(report.identical_content.count).toBe(1); expect(report.identical_content.items[0].member_count).toBe(2);
  expect(report.fragment_cluster.count).toBe(1); expect(report.fragment_cluster.items[0].member_count).toBe(5);
  expect(snapshot(db)).toBe(before);
});

test('[CHANGE T-C2-registry] omitted selector preserves local report and exposes the unavailable registry reason', async () => {
  seed(db, 1); const before = snapshot(db);
  let reason = '';
  try { resolveRegisteredReadProject(null, UUID); } catch (error) { reason = (error as Error).message; }
  expect(reason.length).toBeGreaterThan(0);
  const report = (await status()).projects[0];
  expect(report.identity.registry_match).toBe('unavailable'); expect(report.state_entries.by_embedding_status).toEqual({ pending: 1 });
  expect(report.anomalies).toContain(`Project registry observation unavailable: ${reason}`); expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-C2-registry] omitted-selector registry query fault is nonfatal and retains its reason', async () => {
  const fed = federationFixture(), own = fed.project('own-name', UUID), original = fed.fed.query.bind(fed.fed);
  const before = snapshot(db), federationBefore = snapshot(fed.fed);
  const query = spyOn(fed.fed, 'query').mockImplementation(((sql: string, ...args: any[]) => {
    if (sql.includes('FROM projects')) throw new Error('fixture registry query failed');
    return (original as any)(sql, ...args);
  }) as any);
  try {
    const report = (await status({ federationDb: fed.fed })).projects[0];
    expect(report.identity.registry_match).toBe('unavailable');
    expect(report.anomalies).toContain('Project registry observation unavailable: fixture registry query failed');
    expect(snapshot(db)).toBe(before); expect(snapshot(fed.fed)).toBe(federationBefore);
  } finally { query.mockRestore(); own.db.close(); fed.close(); }
});
test('[PRESERVE T-C2-registry] explicit unavailable and inactive selectors do not fall back to the local report', async () => {
  const without = (await status({}, [UUID])).projects[0];
  expect(without.error).toBeDefined(); expect(without).not.toHaveProperty('identity');
  const fed = federationFixture(), own = fed.project('own-name', UUID);
  try {
    fed.fed.run('UPDATE projects SET active=0 WHERE id=?', [UUID]);
    const before = snapshot(db), federationBefore = snapshot(fed.fed);
    const refused = (await status({ federationDb: fed.fed }, [UUID])).projects[0];
    expect(refused.error).toBe(`Validation error on field 'project': Registered project is inactive: ${UUID}`); expect(refused).not.toHaveProperty('identity');
    expect(snapshot(db)).toBe(before); expect(snapshot(fed.fed)).toBe(federationBefore);
  } finally { own.db.close(); fed.close(); }
});
test('[PRESERVE T-C2-registry] active explicit registration reports a match without unavailable-registry anomaly', async () => {
  const fed = federationFixture(), own = fed.project('own-name', UUID);
  try {
    const report = (await status({ federationDb: fed.fed }, [UUID])).projects[0];
    expect(report.identity.registry_match.uuid).toBe(true);
    expect(report.anomalies.filter((text: string) => text.includes('registry observation unavailable'))).toEqual([]);
  } finally { own.db.close(); fed.close(); }
});

test('[CHANGE T-C2] cross-project SQL reads physical vectors and closes transient handles on success and execution failure', () => {
  const fed=federationFixture();const remote=fed.project('other',OTHER);const id=seed(remote.db,1,{entry_id:`${OTHER}:1`});vectorFor(remote.db,id);
  const closes=spyOn(Database.prototype,'close');
  try {
    const result=executeSamsSQL(db,db,{project:'other',query:'SELECT se.entry_id, EXISTS(SELECT 1 FROM vec_state_entries v WHERE v.rowid=se.id) AS vector_exists FROM state_entries se WHERE se.entry_id = ?',params:[id]},undefined,fed.fed);
    expect(result.rows).toEqual([{entry_id:id,vector_exists:1}]);expect(closes).toHaveBeenCalledTimes(1);
    expect(()=>executeSamsSQL(db,db,{project:'other',query:'SELECT missing_column FROM state_entries'},undefined,fed.fed)).toThrow('SQL error:');expect(closes).toHaveBeenCalledTimes(2);
  } finally {closes.mockRestore();remote.db.close();fed.close();}
});
test('[CHANGE T-C2] project selector refuses write and maintenance before validation, ask, DML, audit or counters', async () => {
  seed(db,1); const before=snapshot(db);let asks=0;
  const input:any={project:'other',query:"UPDATE project_meta SET value='new' WHERE key='current_phase'",write_tables:['project_meta'],reason:'correction'};
  expect(()=>executeSamsSQL(db,db,{...input,mode:'write'})).toThrow('project');
  expect(()=>executeMaintenanceSQL(db,input)).toThrow('project');
  const response=JSON.parse(await tools(db).sams_sql.execute({...input,mode:'maintenance'}, {...ctx,async ask(){asks++;}}));
  expect(response.code).toBe('VALIDATION');expect(asks).toBe(0);expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-C2] project selector is sampled once and a mismatched identity closes before SQL', () => {
  const fed=federationFixture();const remote=fed.project('other',OTHER);seed(remote.db,1,{entry_id:`${OTHER}:1`});
  try {
    let reads=0;const input:any={query:'SELECT entry_id FROM state_entries',get project(){reads++;return reads===1?'other':'wrong';}};
    const result=executeSamsSQL(db,db,input,undefined,fed.fed);expect(result.rows).toHaveLength(1);expect(result.rows[0].entry_id).toBe(`${OTHER}:1`);expect(reads).toBe(1);
    meta(remote.db,'project_uuid','wrong');expect(()=>executeSamsSQL(db,db,{project:'other',query:'SELECT 1'},undefined,fed.fed)).toThrow('identity mismatch');
  } finally {remote.db.close();fed.close();}
});
test('[CHANGE T-D1] federation reads cannot mutate after query_only OFF and cannot change writable FK pragmas', () => {
  const fed=federationFixture();const read=openFederationReadonly(fed.root);
  try {
    const run=(query:string)=>executeSamsSQL(db,db,{target:'federation',query},undefined,fed.fed,read);
    expect(()=>run('PRAGMA user_version = 7')).toThrow('SQL error:');run('PRAGMA query_only = OFF');expect(()=>run('PRAGMA user_version = 7')).toThrow('SQL error:');
    run('PRAGMA foreign_keys = OFF');expect((fed.fed.query('PRAGMA foreign_keys').get() as any).foreign_keys).toBe(1);
    expect(run('PRAGMA table_info(projects)').row_count).toBeGreaterThan(0);
    expect(()=>executeSamsSQL(db,db,{target:'federation',query:'SELECT 1'},undefined,fed.fed,null)).toThrow('Read-only federation');
    expect(executeSamsSQL(db,db,{target:'federation',mode:'write',write_tables:['project_groups'],query:"INSERT INTO project_groups(name) VALUES ('group')"},undefined,fed.fed,null).row_count).toBe(1);
    expect((db.query<any, []>('SELECT side_effects FROM tool_write_log').get()).side_effects).toBe('target:federation');
  } finally {read.close();fed.close();}
});
test('[CHANGE T-D2] SQL execution and confusable policy refusals have different typed envelopes', async () => {
  const registered=tools(db);
  expect(JSON.parse(await registered.sams_sql.execute({query:'SELECT nonexistent FROM state_entries'},ctx)).code).toBe('SQL_ERROR');
  const refused=JSON.parse(await registered.sams_sql.execute({query:'DELETE FROM state_entries'},ctx));expect(refused.code).toBe('SQL_REFUSED');expect(refused.violation).toBeDefined();
  // CP-stm-126: session_agents left ordinary write mode, and with it this table's foreign-key diagnostic. A write-mode
  // execution failure (a CHECK on an allowed enrichment column) stays SQL_ERROR; the confusable session_agents write is a refusal.
  db.exec("INSERT INTO delegation_events (delegation_id, session_id, caller_agent_id, outcome_status) VALUES ('cp126-check', 's', 'principal', 'completed')");
  const check=JSON.parse(await registered.sams_sql.execute({query:'UPDATE delegation_events SET quality_score = 2 WHERE delegation_id = ?',params:['cp126-check'],mode:'write',write_tables:['delegation_events']},ctx));
  expect(check.code).toBe('SQL_ERROR');expect(check.error).toContain('CHECK');
  const assessment=JSON.parse(await registered.sams_sql.execute({query:"INSERT INTO session_agents(session_id,agent_id) VALUES ('absent','agent')",mode:'write',write_tables:['session_agents']},ctx));
  expect(assessment.code).toBe('SQL_REFUSED');expect(assessment.error).toContain('sams_assessment');
});
for(const rollback of [false,true]) test(`[CHANGE T-D3] maintenance ${rollback?'row-cap rollback':'commit'} retains director beside gate/status/before-image and executing attribution`, async () => {
  seed(db,1);seed(db,2);const registered=tools(db);
  const result=JSON.parse(await registered.sams_sql.execute({mode:'maintenance',query:rollback?'UPDATE state_entries SET confidence = ? WHERE confidence = ?':'UPDATE state_entries SET confidence = ? WHERE entry_id = ?',params:rollback?[0.5,0.87]:[0.5,`${UUID}:1`],write_tables:['state_entries'],max_rows:1,reason:'Supported correction',on_behalf_of_session_id:'director-session',on_behalf_of_actor_type:'principal',on_behalf_of_actor_id:'Principal-Opus'},ctx));
  const row=db.query<any, []>('SELECT * FROM tool_write_log').get(),effects=JSON.parse(row.side_effects);
  expect(effects.director).toEqual({session_id:'director-session',actor_type:'principal',actor_id:'Principal-Opus'});
  expect(effects.gate).toBe('sams_sql:maintenance');expect(effects.status).toBe(rollback?'rolled_back':'committed');expect(effects.before_image.rows.length).toBe(1);
  expect(row.actor_id).toBe('state-manager');expect(row.session_id).toBe(ctx.sessionID);expect(body(db,`${UUID}:1`).confidence).toBe(rollback?0.87:0.5);
  if(rollback)expect(result.code).toBe('SQL_REFUSED');else expect(result.row_count).toBe(1);
});

for (const site of ['maintenance','manifest','project-meta','validation-finding','federation-read','federation-write','project-read','ordinary-write']) {
  test(`[CHANGE T-D2] ${site} execution catch returns SQL_ERROR while preserving transaction/audit semantics`,async()=>{
    const id=seed(db,1); const fed=federationFixture(); const read=new Database(join(fed.root,'.sams','federation.db'),{readonly:true});
    let input:any;
    try {
      if (site==='maintenance') input={mode:'maintenance',query:'UPDATE sessions SET summary = ? WHERE id = ?',params:['new',ctx.sessionID],write_tables:['sessions'],reason:'correction'};
      if (site==='manifest') {
        meta(db,'migration_status','not_started');
        const canonical=canonicalizeMigrationManifestV1({version:1,migration_run_id:UUID,started_at:'2026-01-01T00:00:00Z',source_kind:'markdown_state_files',segmentation_contract:'state-migration-h1-h3-v1',source_files:[{file_path:'project-state.md',sha256:'a'.repeat(64),expected_segments:1}]}).canonical_json;
        input={mode:'write',query:'INSERT INTO project_meta (key, value) VALUES (?, ?)',params:['migration_manifest',canonical],write_tables:['project_meta'],reason:'declaration'};
      }
      if(site==='project-meta'){meta(db,'current_phase','old');input={mode:'write',query:"UPDATE project_meta SET value='new' WHERE key='current_phase'",write_tables:['project_meta']};}
      if(site==='validation-finding') input={mode:'write',query:'INSERT INTO validation_findings_api (finding_id, entry_id, session_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?, ?)',params:['fixture',id,ctx.sessionID,'factual_error','low','open'],write_tables:['validation_findings_api']};
      if(site==='federation-read') input={target:'federation',query:'SELECT missing_column FROM projects'};
      if(site==='federation-write') input={target:'federation',mode:'write',query:"INSERT INTO project_groups(name) VALUES (NULL)",write_tables:['project_groups']};
      if(site==='project-read') input={query:'SELECT missing_column FROM state_entries'};
      if(site==='ordinary-write') { // CP-stm-126: session_agents is no longer an ordinary write table; a CHECK on an allowed enrichment column fails instead
        db.exec("INSERT INTO delegation_events (delegation_id, session_id, caller_agent_id, outcome_status) VALUES ('cp126-check', 's', 'principal', 'completed')");
        input={mode:'write',query:'UPDATE delegation_events SET quality_score = 2 WHERE delegation_id = ?',params:['cp126-check'],write_tables:['delegation_events']};
      }
      if(['maintenance','manifest','project-meta','validation-finding'].includes(site)) db.exec("CREATE TRIGGER cp084_abort_audit BEFORE INSERT ON tool_write_log BEGIN SELECT RAISE(ABORT,'fixture audit fault'); END");
      const before=snapshot(db);
      const fixedSessionManager={getOrCreateSession(){return {context:{session_id:ctx.sessionID,agent_name:ctx.agent,session_index:25}};}};
      const response=JSON.parse(await tools(db,{federationDb:fed.fed,federationReadDb:read,sessionManager:fixedSessionManager}).sams_sql.execute(input,ctx));
      expect(response.code).toBe('SQL_ERROR');expect(response.error).toContain('SQL error:');
      expect(snapshot(db)).toBe(before);
    }finally{read.close();fed.close();}
  });
}
test('[CHANGE T-D2] unexpected SQL operational failure is not mislabeled as a SQL refusal',async()=>{
  const fixedSessionManager={getOrCreateSession(){return {context:{session_id:ctx.sessionID,agent_name:ctx.agent,session_index:25}};}};
  const registered=tools(db,{sessionManager:fixedSessionManager});const prepare=db.prepare.bind(db);let executionFaults=0;
  const query=spyOn(db,'prepare').mockImplementation(((sql:string,...args:any[])=>{
    if(sql==='SELECT 1'){executionFaults++;throw new Error('unexpected application fault');}
    return (prepare as any)(sql,...args);
  }) as any);
  try{await expect(registered.sams_sql.execute({query:'SELECT 1'},ctx)).rejects.toThrow('unexpected application fault');expect(executionFaults).toBe(1);}
  finally{query.mockRestore();}
});
