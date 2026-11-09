import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { EncodedSessionMessage } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { migratedDb, arrange, fakeVector, Q, fake8b, resolverFor, longText } from '../../fixtures/cp108-families.js';
import { ensureSessionFTS } from '../../session/session-test-helpers.js';
import { v2Database, seedSession, seedMessage } from './fixtures/v2-db.js';
import { IndexSource } from '../../../src/host/v2/session-index-source.js';
import { createSessionIndexer, indexProgress, P7_KEY } from '../../../src/host/v2/session-index.js';
import { searchIndexedSessions } from '../../../src/host/v2/session-index-search.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { indexNormalizedSessionMessage } from '../../../src/session/session-embeddings.js';
import { certifySession, directoryKey } from '../../../src/session/session-directory.js';
import { QWEN3_8B_ATTRIBUTION, storeVector } from '../../../src/embedding/vector-space.js';
import { prepareDocumentForSpace } from '../../../src/embedding/text-preparation.js';
import { publicProjection } from '../../../src/host/v2/session-tools.js';
import { createEmbeddingRecoveryRuntime } from '../../../src/lifecycle/embedding-recovery-runtime.js';
import { bindEmbeddingRecovery } from '../../../src/lifecycle/embedding-recovery.js';
import { chunkMessage } from '../../../src/session/session-embeddings.js';
import { ProvenanceMockEmbeddingProvider, GPU_ATTR, unit } from '../../fixtures/cp106-writer-fixture.js';

const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{ for (const close of cleanups.splice(0).reverse()) await close(); });
function fixture() {
  const root=mkdtempSync(join(tmpdir(),'cp107-p7-unit-'));
  writeFileSync(join(root,'OWNER.md'),'Owner: Partner-GPT ses_e3e358164ffeMmCgmUqv6hUhpT\nSynthetic P7 unit fixture; test-owned cleanup after termination.\n');
  const host=v2Database(join(root,'host.db')),db=migratedDb();
  host.exec(`CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,data TEXT);
    CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER);`);
  ensureSessionFTS(db);
  const activation=new Activation(root),project='C:/repository/sub-a';
  const state={db,readDb:db,dbPath:join(root,'sams.db'),projectPath:project,vecAvailable:true,
    embeddingProvider:null,backgroundEmbeddingProvider:null,resolvedConfig:CONFIG_DEFAULTS,
    federation:{current:{state:'disabled'}},federationDb:null,federationReadDb:null} as unknown as SAMSPluginState;
  for(const [k,v] of [['project_name','p7'],['project_uuid','p7'],['backup_change_counter','0']]) db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(k,v);
  const family=arrange(db,'sessions','active');
  cleanups.push(async()=>{ await activation.cleanup(); host.close(); db.close(); rmSync(root,{recursive:true,force:true}); });
  const old=(session:string,position:number,text:string,role:'user'|'assistant'='assistant',vector=true)=>{
    certifySession(db,session,directoryKey(project)!,directoryKey(join(root,'v1.db'))!);
    const out=indexNormalizedSessionMessage({samsDb:db,sessionId:session,messageIndex:position,fullText:text,role,
      embeddingProvider:null,vecAvailable:true,mode:'insert-ignore'});
    for(const id of out.rowIds) {
      db.query("UPDATE session_message_embeddings SET embedding_status='complete' WHERE id=?").run(id);
      if(vector) {
        const content=db.query<{content:string},[number]>('SELECT content FROM session_content_fts WHERE rowid=?').get(id)!.content;
        expect(storeVector(db,{table:'vec_session_messages',rowid:id,sourceText:content,vector:unit(),attribution:GPU_ATTR,
          path:'batch',mode:'gpu',dimensions:768,modelId:'nomic-ai/nomic-embed-text-v1.5'}).stored).toBe(true);
        expect(storeVector(db,{table:family.lead,rowid:id,sourceText:content,
          vector:fakeVector(prepareDocumentForSpace(content,'tq1')),attribution:QWEN3_8B_ATTRIBUTION,path:'batch',mode:'gpu',dimensions:Q.dimensions,modelId:Q.modelId!}).stored).toBe(true);
      }
    }
    return out.rowIds;
  };
  return {root,host,db,state,activation,old,family};
}
const assistant=(text:string)=>({agent:'agent',model:{providerID:'fake',id:'m'},content:[{type:'text',text}]});

test('P7 SQL reader equals F10 positions; parts override inline, notices consume positions but never index',()=>{
  const f=fixture(); seedSession(f.host,'s');
  const rows=[
    {id:'u',type:'user',text:'  USER  '},
    {id:'notice',type:'synthetic',text:'NOTICE_SECRET',metadata:{stored_notice:{producer:'isc',key:'notice',kind:'context'}}},
    {id:'admin',type:'idle'},
    {id:'a',type:'assistant',...assistant('INLINE_OLD')},
    {id:'summary',type:'compaction',status:'completed',summary:'SUMMARY',reason:'manual'},
    {id:'native',type:'compaction',status:'completed',summary:'NOT_LOCAL',native:{messages:[]}},
    {id:'copy',type:'user',text:'COPY_SECRET',metadata:{acf:{copyOf:''}}},
    {id:'not-copy',type:'user',text:'ORIGINAL',metadata:{acf:{copyOf:0}}},
    {id:'refused',type:'assistant',...assistant('REFUSED_SECRET'),finish:'content-filter'},
    {id:'synthetic',type:'synthetic',text:'GENERIC_SYNTHETIC'},
  ].map((r,i)=>({...r,time:{created:(i+1)*1000}})) as EncodedSessionMessage[];
  rows.forEach((r,i)=>seedMessage(f.host,'s',i+1,r.type,r,r.id));
  for(const [ordinal,type,text] of [[2,'text','SECOND'],[0,'text','FIRST'],[1,'reasoning','REASONING_SECRET'],[3,'tool','TOOL_SECRET']] as const)
    f.host.query('INSERT INTO session_part VALUES (?,?,?,?,?)').run('a','s',ordinal,type,JSON.stringify({type,text}));
  const actual=new IndexSource(f.host).page('s',-1,0);
  const hydrated=rows.map(r=>r.id==='a'?{...r,content:[{type:'text',text:'FIRST'},{type:'text',text:'SECOND'}]}:r) as EncodedSessionMessage[];
  expect(actual.map(r=>r.position)).toEqual(publicProjection(hydrated).map((_,i)=>i));
  expect(actual.map(r=>r.text)).toEqual(['USER','','FIRST\nSECOND','SUMMARY','ORIGINAL','','GENERIC_SYNTHETIC']);
  expect(JSON.stringify(actual)).not.toMatch(/NOTICE_SECRET|INLINE_OLD|REASONING_SECRET|TOOL_SECRET|COPY_SECRET|REFUSED_SECRET|NOT_LOCAL/);
  f.host.exec('ALTER TABLE session_part RENAME COLUMN ordinal TO wrong');
  expect(()=>new IndexSource(f.host)).toThrow('session_part');
});

test('P7 imported user scope excludes generated file/subtask prose without deleting authored lookalikes',()=>{
  const f=fixture(); seedSession(f.host,'s');
  f.host.exec(`CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT);`);
  f.host.query('INSERT INTO message VALUES (?,?,?,?)').run('u','s',1000,JSON.stringify({role:'user'}));
  const authored='[Local file reference: authored lookalike]';
  for(const [id,data] of [['1',{type:'text',text:authored}],['2',{type:'file',url:'file:///absent'}],
    ['3',{type:'text',text:'ORIGINAL_SYNTH',synthetic:true}],['4',{type:'subtask',prompt:'NOT_TEXT'}],
    ['5',{type:'text',text:'IGNORED_SECRET',ignored:true}]] as const)
    f.host.query('INSERT INTO part VALUES (?,?,?,?)').run(id,'u','s',JSON.stringify(data));
  seedMessage(f.host,'s',1,'user',{text:authored+'\n\nGENERATED_FILE_REFERENCE'},'u');
  seedMessage(f.host,'s',2,'synthetic',{text:'ORIGINAL_SYNTH\n\nThe following tool was executed by the user',metadata:{v1_subtasks:{version:1,parts:[{}]}}},'u_1');
  f.host.query("UPDATE session_message SET time_created=1000 WHERE id='u_1'").run();
  expect(new IndexSource(f.host).page('s',-1,0).map(r=>r.text)).toEqual([authored,'ORIGINAL_SYNTH']);
});

test('P7 rowid permutation retains exact 8B vector/provenance; retires unreadable rows; idempotent keyword/read coordinates',async()=>{
  const f=fixture(); seedSession(f.host,'s');
  const user=f.old('s',0,'USER','user')[0],reply=f.old('s',1,'ANSWER')[0],refused=f.old('s',2,'REFUSED_SECRET')[0];
  const provenance=f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,reply);
  const vector=f.db.query<{vector:Uint8Array},[number]>(`SELECT ${f.family.vectorColumn} vector FROM ${f.family.lead} WHERE rowid=?`).get(reply)!.vector;
  seedMessage(f.host,'s',1,'user',{text:'USER'},'u');
  seedMessage(f.host,'s',2,'synthetic',{text:'NEW_SYNTH'},'synth');
  seedMessage(f.host,'s',3,'assistant',assistant('ANSWER'),'a');
  seedMessage(f.host,'s',4,'assistant',{...assistant('REFUSED_SECRET'),finish:'content-filter'},'refused');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host,{slice:{budgetMs:0}});
  expect(runner.start('startup')).toBe('background_started'); await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',reused_8b:2,delta_8b:1,retired_chunks:1,no_readable_text_match:1});
  expect(f.db.query('SELECT message_index FROM session_message_embeddings WHERE id=?').get(reply)).toEqual({message_index:2});
  expect(f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,reply)).toEqual(provenance);
  expect(f.db.query<{vector:Uint8Array},[number]>(`SELECT ${f.family.vectorColumn} vector FROM ${f.family.lead} WHERE rowid=?`).get(reply)!.vector).toEqual(vector);
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(refused)).toBeNull();
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(user)).not.toBeNull();
  const hits=await searchIndexedSessions(f.state,f.host,{query:'ANSWER'});
  expect(hits.results).toHaveLength(1); expect(hits.results[0].message_index).toBe(2);
  const before=f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all();
  const initial=indexProgress(f.db)!.initial;
  runner.start('on_demand'); await runner.whenIdle();
  expect(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all()).toEqual(before);
  expect(indexProgress(f.db)!.initial).toEqual(initial);
  expect(f.db.query('PRAGMA quick_check').get()).toEqual({quick_check:'ok'});
});

test('P7 exact prepared-input evidence discriminates whitespace/hash lookalikes and stale/missing vectors',async()=>{
  for(const fault of ['whitespace','fingerprint','physical'] as const) {
    const f=fixture(); seedSession(f.host,'s'); const id=f.old('s',0,'WORD\nWORD2','user')[0];
    if(fault==='fingerprint') f.db.query('UPDATE vector_provenance SET input_sha256=? WHERE vec_table=? AND vec_rowid=?').run('not-current',f.family.lead,id);
    if(fault==='physical') f.db.query(`DELETE FROM ${f.family.lead} WHERE rowid=?`).run(id);
    seedMessage(f.host,'s',1,'user',{text:fault==='whitespace'?'WORD\n\nWORD2':'WORD\nWORD2'},'u');
    const runner=createSessionIndexer(f.state,f.activation,()=>f.host); runner.start('startup'); await runner.whenIdle();
    expect(indexProgress(f.db)).toMatchObject({state:'reconciled',reused_8b:0,delta_8b:1});
    expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(id)).toBeNull();
    expect(f.db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,id)).toBeNull();
  }
});

test('P7 interruption resumes from retained text without rowid loss or publishing temporary coordinates',async()=>{
  const f=fixture(); seedSession(f.host,'s'); const old=f.old('s',0,'ONE');
  old.push(...f.old('s',1,'TWO'));
  seedMessage(f.host,'s',1,'synthetic',{text:'INSERTED'},'inserted');
  seedMessage(f.host,'s',2,'assistant',assistant('ONE'),'one'); seedMessage(f.host,'s',3,'assistant',assistant('TWO'),'two');
  let interrupted=false;
  const first=createSessionIndexer(f.state,f.activation,()=>f.host,{slice:{budgetMs:0},onSlice:()=>{
    if(!interrupted) {interrupted=true;void f.activation.cleanup();}
  }});
  first.start('startup'); await first.whenIdle(); await f.activation.cleanup();
  expect(interrupted).toBe(true); expect(indexProgress(f.db)?.state).not.toBe('reconciled');
  await expect(searchIndexedSessions(f.state,f.host,{query:'ONE'})).rejects.toThrow('not yet reconciled on v2');
  const next=new Activation(f.root+'#resume'); cleanups.push(next.cleanup);
  const resumed=createSessionIndexer(f.state,next,()=>f.host,{slice:{budgetMs:0}}); resumed.start('startup'); await resumed.whenIdle();
  expect(indexProgress(f.db)?.state).toBe('reconciled');
  expect(f.db.query<{id:number},[]>('SELECT id FROM session_message_embeddings WHERE id IN ('+old.join(',')+') ORDER BY id').all().map(r=>r.id)).toEqual(old);
  expect(f.db.query<{n:number},[]>('SELECT count(*) n FROM session_message_embeddings WHERE message_index<0').get()!.n).toBe(0);
});

test('P7 partial-chunk reuse feeds only the changed/missing remainder through the normal fake 8B drain',async()=>{
  const f=fixture(); seedSession(f.host,'s');
  const original=longText('reuse',10_000),changed=original.replace('paragraph 12:','paragraph TWELVE:');
  const old=f.old('s',0,original),desired=chunkMessage(changed);
  expect(chunkMessage(original).filter(text=>desired.includes(text)).length).toBeGreaterThan(0);
  const provider=fake8b(),nomic=new ProvenanceMockEmbeddingProvider(); f.state.backgroundEmbeddingProvider=nomic;
  seedMessage(f.host,'s',1,'assistant',assistant(changed),'a');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);
  const runtime=createEmbeddingRecoveryRuntime({db:f.db,dbPath:f.state.dbPath,owner:f.activation.owner,provider:nomic,vecAvailable:true,
    signal:f.activation.abort.signal,watcher:()=>null,sessionRunner:runner,spaceResolver:resolverFor(provider),
    runOwned:(kind,work)=>f.activation.run(kind,work),schedule:f.activation.schedule.bind(f.activation)});
  const unbind=bindEmbeddingRecovery(f.db,runtime); f.activation.own('fake-recovery',()=>{runtime.dispose();unbind();});
  runner.start('startup'); await runner.whenIdle();
  await runtime.resume('startup'); await runtime.whenIdle();
  expect(indexProgress(f.db)!.state).toBe('reconciled'); const p=indexProgress(f.db)!.initial!;
  expect(p.reused_8b).toBeGreaterThan(0); expect(p.delta_8b).toBeGreaterThan(0);
  expect(p.reused_8b+p.delta_8b).toBe(desired.length);
  expect(provider.calls.flat().length).toBe(p.delta_8b);
  expect(f.db.query<{n:number},[]>(`SELECT count(*) n FROM ${f.family.lead}`).get()!.n).toBe(desired.length);
  expect(f.db.query<{n:number},[]>('SELECT count(*) n FROM session_message_embeddings WHERE id IN ('+old.join(',')+')').get()!.n).toBe(p.reused_8b);
});

test('P7 first-run readiness gate precedes ranking, never empty success; restore/late native session catches up',async()=>{
  const f=fixture(); seedSession(f.host,'s'); f.old('s',0,'OLD');
  seedMessage(f.host,'s',1,'user',{text:'NEW'},'u');
  await expect(searchIndexedSessions(f.state,f.host,{query:'OLD'})).rejects.toThrow('not yet reconciled on v2');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host); runner.start('startup'); await runner.whenIdle();
  seedSession(f.host,'s_later'); seedMessage(f.host,'s_later',10,'assistant',assistant('LIVE_NEW'),'live');
  runner.start('on_demand'); await runner.whenIdle();
  expect((await searchIndexedSessions(f.state,f.host,{query:'LIVE_NEW'})).results[0]).toMatchObject({session_id:'s_later',message_index:0});
  f.db.exec('DELETE FROM session_content_fts; DELETE FROM session_message_embeddings');
  runner.start('on_demand'); await runner.whenIdle();
  expect((await searchIndexedSessions(f.state,f.host,{query:'LIVE_NEW'})).results).toHaveLength(1);
});
