/** CP-stm-084 B1/C1/C2/D1/D2/D3/E2/F4; tests call baseline-present APIs. */
import { test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { z } from 'zod';
import { executeSamsSQL, executeMaintenanceSQL } from '../../src/read/tools.js';
import { getMaintenanceCandidates } from '../../src/lifecycle/maintenance.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { applyWriteToolRestrictions } from '../../src/plugin/config-hook.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { canonicalizeMigrationManifestV1 } from '../../src/write/migration-source.js';
import { fixture, seed, body, snapshot, tools, ctx, meta, UUID, OTHER, federationFixture, provider, vectorFor } from '../fixtures/cp084.js';
let db: Database;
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
  expect(normal.merge_generation).toBe(0); expect(normal.times_derived).toBe(1); expect(body(db,id).access_count).toBe(1);
  const complete=JSON.parse(await registered.sams_get_state.execute({entry_ids:[id],include_scoring:true},ctx)).entries[0];
  for (const field of fields) expect(complete).toHaveProperty(field);
  expect(body(db,id).access_count).toBe(2);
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
  const before=snapshot(db); const report=(await status({embeddingProvider:provider()})).projects[0];
  expect(report.state_entries.by_embedding_status).toEqual({complete:2,failed:1}); expect(report.state_entries.complete_without_vector).toBe(1);
  expect(report.maintenance.sessions_since).toBe(50); expect(report.maintenance.recorded_at).toMatch(/Z$/); expect(report.maintenance.duration_ms).toBe(201);
  expect(report.session_index.session_embedding_cursor).toBe('cursor'); expect(report.session_index.session_reconciliation_cursor).toBe('reconcile');
  expect(report.anomalies.join('\n')).toContain('lack a stored vector'); expect(report.anomalies.join('\n')).toContain('session_indexing_backfill'); expect(report.embedding_service.available).toBe(true);
  expect(snapshot(db)).toBe(before);
});
test('[CHANGE T-C1] status recognizes recorded session-backfill skips and deferrals, not successful or lookalike task markers', async () => {
  meta(db,'session_counter','10'); meta(db,'last_maintenance_session_index','10');
  const markers=[
    'session_indexing_backfill:skipped_v2_suspected',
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
  const refusal={...provider(),localUnavailable:{reason:'broker_composition_refused',detail:'realm_composition_conflict'}};
  const report=(await status({embeddingProvider:refusal})).projects[0];
  expect(report.embedding_service).toEqual({available:false,reason:'broker_composition_refused'}); expect(report.anomalies.join('\n')).toContain('Local embedding service unavailable');
});
test('[CHANGE T-C1] named projects isolate missing/ambiguous/inactive/identity faults and count notifications without consuming them', async () => {
  const fed=federationFixture(); const a=fed.project('other',OTHER), b=fed.project('duplicate', '33333333-3333-4333-8333-333333333333');
  const readFed=new Database(join(fed.root,'.sams','federation.db'),{readonly:true});
  try {
    fed.fed.run("INSERT INTO projects(id,name,path,active) VALUES ('duplicate-id','duplicate','C:/missing',1),('inactive','inactive','C:/inactive',0)");
    fed.fed.run("INSERT INTO cross_project_notifications(from_project_id,to_project_id,notification_type,content) VALUES (?,?,'info','not consumed')",[b.db.query<any, []>("SELECT value FROM project_meta WHERE key='project_uuid'").get().value,OTHER]);
    meta(a.db,'project_uuid','mismatched');
    const before=snapshot(fed.fed), remoteBefore=snapshot(a.db);
    const result=await status({federationDb:fed.fed,federationReadDb:readFed},['other','unknown','duplicate','inactive']);
    expect(result.projects[0].anomalies.join('\n')).toContain('identity mismatch');
    expect(result.projects[1].error).toContain('not found'); expect(result.projects[2].error).toContain('Ambiguous'); expect(result.projects[3].error).toContain('inactive');
    meta(a.db,'project_uuid',OTHER);
    const correct=(await status({federationDb:fed.fed,federationReadDb:readFed},['other'])).projects[0];
    expect(correct.notifications.unread).toBe(1); expect(correct.notifications.oldest_unread_at).toMatch(/Z$/);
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
  const fed=federationFixture();const read=new Database(join(fed.root,'.sams','federation.db'),{readonly:true});read.exec('PRAGMA query_only=ON');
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
  const fk=JSON.parse(await registered.sams_sql.execute({query:"INSERT INTO session_agents(session_id,agent_id) VALUES ('absent','agent')",mode:'write',write_tables:['session_agents']},ctx));
  expect(fk.code).toBe('SQL_ERROR');expect(fk.error).toContain("session_id is absent from this project's sessions table");expect(fk.error).toContain('separately authorized maintenance');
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
      if(site==='ordinary-write') input={mode:'write',query:'INSERT INTO session_agents(session_id,agent_id) VALUES (?,NULL)',params:[ctx.sessionID],write_tables:['session_agents']};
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
