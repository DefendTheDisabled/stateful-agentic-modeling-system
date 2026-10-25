/** CP-stm-084 E3: failures survive routing, fan-out and output annotations. */
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionList, sessionRead, sessionSearch, sessionSearchWithProject, sessionInfo } from '../../src/session/session-access.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { createOpenCodeTestDb, seedOpenCodeData, SESSION_IDS, PROJECT_PATHS, certifyTestSessions } from './session-test-helpers.js';
import { fixture, tools, ctx, meta, UUID, OTHER, federationFixture, provider } from '../fixtures/cp084.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
let db:Database,sessionDb:Database;
// CP-stm-092 P8/C7: embedding health and the broker realm slot are process-global;
// an earlier file in the same run can leave them unavailable, and these tests read them.
beforeEach(()=>{resetEmbeddingHealthForTests();__resetEmbeddingBrokerSlotForTests();});
beforeEach(()=>{db=fixture().db;sessionDb=createOpenCodeTestDb();seedOpenCodeData(sessionDb);});
afterEach(()=>{db.close();sessionDb.close();});
function index(home:Database,id:string) {
  const row=home.query<{id:number},[string,string]>(`INSERT INTO session_message_embeddings(session_id,message_index,chunk_index,role,content_hash,content_preview,embedding_status)
    VALUES (?,0,0,'user',?,'unique_widget content','complete') RETURNING id`).get(SESSION_IDS.S1,id)!;
  home.run('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,?,0,0,?)',[row.id,SESSION_IDS.S1,'unique_widget content']);
  certifyTestSessions(home,[SESSION_IDS.S1]); // CP-stm-094 E: an own session of that database
}
test('[CHANGE T-E3] list/read/info operation failures throw, and OpenCode reports errors', async()=>{
  const bad=new Database(':memory:');
  try {
    expect(()=>sessionList(bad,{})).toThrow();expect(()=>sessionRead(bad,{session_id:'session'})).toThrow();expect(()=>sessionInfo(bad,{session_id:'session'})).toThrow();
    const registered=tools(db,{sessionDb:bad});
    for(const [name,args] of [['session_list',{}],['session_read',{session_id:'session'}],['session_info',{session_id:'session'}]] as const) {
      expect(JSON.parse(await registered[name].execute(args,ctx)).error).toBeDefined();
    }
  } finally {bad.close();}
});
test('[CHANGE T-E3] session_search whole-operation enrichment failure is an error, not no hits', async()=>{
  index(db,'local-index');db.exec('DROP TABLE session_message_embeddings');
  await expect(sessionSearch(sessionDb,db,null,{query:'unique_widget'})).rejects.toThrow();
  const result=JSON.parse(await tools(db,{sessionDb}).session_search.execute({query:'unique_widget'},ctx));expect(result.error).toBeDefined();expect(result).not.toHaveProperty('notice');
});
test('[PRESERVE T-E3] absent session, offsets beyond history and no keyword hits remain legitimate empties', async()=>{
  expect(sessionRead(sessionDb,{session_id:'absent'})).toEqual([]);expect(sessionRead(sessionDb,{session_id:SESSION_IDS.S1,offset:10000})).toEqual([]);
  expect(await sessionSearch(sessionDb,db,null,{query:'not present'})).toEqual([]);expect(sessionInfo(sessionDb,{session_id:'absent'})).toBeNull();
});
test('[CHANGE T-E3] OpenCode session_info converts a missing session to an explicit error',async()=>{
  expect(JSON.parse(await tools(db,{sessionDb}).session_info.execute({session_id:'absent'},ctx))).toEqual({error:'Session not found: absent'});
});
test('[CHANGE T-E3] named missing file and corrupt target raise errors instead of empty arrays', async()=>{
  const fed=federationFixture();const remote=fed.project('other',OTHER);remote.db.close();
  const corrupt=join(fed.root,'corrupt.db');writeFileSync(corrupt,'not a SQLite database');
  try {
    for(const path of [join(fed.root,'missing.db'),corrupt]) {
      await expect(sessionSearchWithProject(sessionDb,db,null,{query:'unique_widget'},
        {scope:'single',projectName:'other',samsProjectUuid:OTHER,samsDbPath:path,opencodeProjectId:null} as any,fed.fed)).rejects.toThrow();
    }
  } finally {fed.close();}
});
test('[CHANGE T-E3] all-project missing/corrupt failures survive JSON, zero-hit notice, stale and semantic annotations and MCP', async()=>{
  const fed=federationFixture(); const remote=fed.project('other',OTHER);remote.db.close();
  fed.fed.run('UPDATE projects SET db_relative=? WHERE id=?',['missing.db',OTHER]);
  const corrupt=join(fed.root,'corrupt.db');writeFileSync(corrupt,'not SQLite');
  fed.fed.run("INSERT INTO projects(id,name,path,db_relative) VALUES ('corrupt','corrupt',?,'corrupt.db')",[fed.root]);
  try {
    const expected=['other','corrupt'];
    const p={...provider(),localUnavailable:{reason:'broker_composition_refused',detail:'realm_composition_conflict'}};
    const extras={sessionDb,federationDb:fed.fed,embeddingProvider:p,sessionPipeline:{status:'v2-suspected',tripped:true,firstSessionChecked:true,indexingSkipLogged:false}};
    const response=JSON.parse(await tools(db,extras).session_search.execute({query:'unique_widget',session_id:SESSION_IDS.S1,project:'all'},ctx));
    expect(response).toHaveProperty('data');expect(response.data).toHaveProperty('partial_failures');
    expect(response.data.results).toEqual([]);expect(response.data.partial_failures.map((row:any)=>row.project)).toEqual(expected);expect(response.data.semantic_unavailable.reason).toBe('broker_composition_refused');expect(response.stale_session_pipeline).toBe(true);
    const mcp=createMCPTools({db,readDb:db,sessionDb,projectPath:'C:/cp084-fixture',embeddingProvider:null,federationDb:fed.fed,sessionPipeline:extras.sessionPipeline as any}).find(tool=>tool.name==='session_search')!;
    const scaffold:any=await mcp.handler({query:'unique_widget',project:'all'});expect(scaffold.data.partial_failures.map((row:any)=>row.project)).toEqual(expected);expect(scaffold.stale_session_pipeline).toBe(true);
  } finally {fed.close();}
});
test('[CHANGE T-E3] no-federation all-project payload explicitly reports the unsearched scope',async()=>{
  const response=await sessionSearchWithProject(sessionDb,db,null,{query:'unique_widget'},{scope:'all'},null);
  expect(response).toEqual({results:[],partial_failures:[{project:'*',error:'Federation unavailable; only this project was searched'}]});
});
test('[CHANGE T-E3] remote enrichment failure is partial but local fan-out failure aborts',async()=>{
  const fed=federationFixture();const remote=fed.project('other',OTHER);index(remote.db,'remote-index');remote.db.exec('DROP TABLE session_message_embeddings');
  try {
    const remoteOnly:any=await sessionSearchWithProject(sessionDb,db,null,{query:'unique_widget'},{scope:'all'},fed.fed);
    expect(remoteOnly.results).toEqual([]);expect(remoteOnly.partial_failures[0].project).toBe('other');
    index(db,'local-index');db.exec('DROP TABLE session_message_embeddings');await expect(sessionSearchWithProject(sessionDb,db,null,{query:'unique_widget'},{scope:'all'},fed.fed)).rejects.toThrow();
  } finally {remote.db.close();fed.close();}
});
test('[CHANGE T-E3] successful fan-out retains local-first order, remote 0.75 multiplier and limit',async()=>{
  const fed=federationFixture();const remote=fed.project('other',OTHER);index(db,'local-index');index(remote.db,'remote-index');
  try {
    const result:any=await sessionSearchWithProject(sessionDb,db,null,{query:'unique_widget'},{scope:'all'},fed.fed);
    expect(result.partial_failures).toEqual([]);expect(result.results).toHaveLength(2);expect(result.results[1].project_name).toBe('other');expect(result.results[1].score).toBeCloseTo(result.results[0].score*0.75,10);
    const limited:any=await sessionSearchWithProject(sessionDb,db,null,{query:'unique_widget',limit:1},{scope:'all'},fed.fed);expect(limited.results).toHaveLength(1);
  } finally {remote.db.close();fed.close();}
});
test('[CHANGE T-E3] FH1 notice names foreign session directory only when scope was current project',async()=>{
  const fed=federationFixture();const local=fed.project('own-name',UUID),remote=fed.project('other',OTHER);
  try {
    // The real OpenCode schema has directory; keep this new fixture portable to the baseline helper.
    if(!sessionDb.query<{name:string},[]>('PRAGMA table_info(session)').all().some(column=>column.name==='directory')) sessionDb.exec('ALTER TABLE session ADD COLUMN directory TEXT');
    sessionDb.run('UPDATE session SET directory=? WHERE id=?',[remote.path,SESSION_IDS.S1]);
    const registered=tools(db,{sessionDb,federationDb:fed.fed,projectPath:local.path});
    const current=JSON.parse(await registered.session_search.execute({query:'unique_widget',session_id:SESSION_IDS.S1},ctx));
    expect(current.notice).toBe(`No indexed content for session ${SESSION_IDS.S1} in this project's index. The session belongs to project other; search with project:'other'.`);
    const all=JSON.parse(await registered.session_search.execute({query:'unique_widget',session_id:SESSION_IDS.S1,project:'all'},ctx));
    expect(all.notice).not.toContain('belongs to project');expect(all.partial_failures).toEqual([]);
  } finally {local.db.close();remote.db.close();fed.close();}
});
