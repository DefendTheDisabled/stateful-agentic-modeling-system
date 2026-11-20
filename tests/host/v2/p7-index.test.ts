import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { EncodedSessionMessage } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { migratedDb, arrange, fakeVector, Q, fake8b, resolverFor, longText } from '../../fixtures/cp108-families.js';
import { ensureSessionFTS } from '../../session/session-test-helpers.js';
import { v2Database, seedSession, seedMessage } from './fixtures/v2-db.js';
import { IndexSource } from '../../../src/host/v2/session-index-source.js';
import { createSessionIndexer, indexProgress, indexStatus } from '../../../src/host/v2/session-index.js';
import { P7_KEY } from '../../../src/session/session-index-progress.js';
import { searchIndexedSessions } from '../../../src/host/v2/session-index-search.js';
import { sessionSearchDetailed } from '../../../src/session/session-access.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { indexNormalizedSessionMessage } from '../../../src/session/session-embeddings.js';
import { certifySession, directoryKey, retagSessionSource } from '../../../src/session/session-directory.js';
import { QWEN3_8B_ATTRIBUTION, canStoreInto, storeVector } from '../../../src/embedding/vector-space.js';
import { prepareDocumentForSpace } from '../../../src/embedding/text-preparation.js';
import { publicProjection } from '../../../src/host/v2/session-tools.js';
import { createEmbeddingRecoveryRuntime } from '../../../src/lifecycle/embedding-recovery-runtime.js';
import { bindEmbeddingRecovery } from '../../../src/lifecycle/embedding-recovery.js';
import { chunkMessage } from '../../../src/session/session-embeddings.js';
import { ProvenanceMockEmbeddingProvider, GPU_ATTR, unit } from '../../fixtures/cp106-writer-fixture.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { reconcileVectorConsumers } from '../../../src/lifecycle/space-switch.js';
import type { Context } from '@sams/opencode-v2';

const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{ for (const close of cleanups.splice(0).reverse()) await close(); });
function fixture() {
  const root=mkdtempSync(join(tmpdir(),'cp107-p7-unit-'));
  writeFileSync(join(root,'OWNER.md'),'Owner: Partner-GPT ses_e3e358164ffeMmCgmUqv6hUhpT\nSynthetic P7 unit fixture; test-owned cleanup after termination.\n');
  const host=v2Database(join(root,'host.db')),db=migratedDb();
  host.exec(`CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE _acf_message_update(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER);
    CREATE TABLE _acf_session_history(session_id TEXT PRIMARY KEY,generation TEXT,removed_seq INTEGER);`);
  ensureSessionFTS(db);
  const activation=new Activation(root),project='C:/repository/sub-a';
  const state={db,readDb:db,dbPath:join(root,'sams.db'),projectPath:project,vecAvailable:true,
    embeddingProvider:null,backgroundEmbeddingProvider:null,resolvedConfig:CONFIG_DEFAULTS,
    federation:{current:{state:'disabled'}},federationDb:null,federationReadDb:null} as unknown as SAMSPluginState;
  for(const [k,v] of [['project_name','p7'],['project_uuid','p7'],['backup_change_counter','0']]) db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(k,v);
  const family=arrange(db,'sessions','active');
  cleanups.push(async()=>{
    await activation.cleanup(); host.close(); db.close();
    // The existing supervisor removes its owned temp tree after the worker exits.
    // Do not race per-fixture rmdir against Windows SQLite file release after close().
  });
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
const assistant=(text:string)=>({agent:'agent',model:{providerID:'fake',id:'m'},content:[{type:'text',text}],time:{created:1000,completed:1001}});

for(const retained of [true,false])test('P7 overlap chunks survive whole-message repair: '+(retained?'moved current vectors':'new session'),async()=>{
  const f=fixture(),text='Here is the code:\n\n'+'x'.repeat(3000)+'\n\nDone.',expected=chunkMessage(text);
  expect(expected.some(c=>chunkMessage(c).length>1)).toBe(true); // Confirms this is the non-idempotent shape, not the old uniform-paragraph fixture.
  seedSession(f.host,'s');seedMessage(f.host,'s',1,'assistant',assistant(text),'a');
  const ids=retained?f.old('s',4,text):[];f.state.backgroundEmbeddingProvider=new ProvenanceMockEmbeddingProvider();
  const query = f.db.query.bind(f.db); let metadataInserts = 0;
  f.db.query = ((sql: string) => {
    if (/^\s*INSERT(?:\s+OR\s+IGNORE)?\s+INTO\s+session_message_embeddings\b/i.test(sql)) metadataInserts++;
    return query(sql);
  }) as typeof f.db.query;
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  f.db.query = query as typeof f.db.query;
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',excluded:{}});
  const rows=f.db.query<{id:number;message_index:number;chunk_index:number;content:string},[]>('SELECT e.id,e.message_index,e.chunk_index,f.content FROM session_message_embeddings e JOIN session_content_fts f ON f.rowid=e.id ORDER BY e.chunk_index').all();
  expect(rows.map(r=>r.content)).toEqual(expected);expect(rows.every(r=>r.message_index===0)).toBe(true);
  if(retained) { expect(rows.map(r=>r.id)).toEqual(ids); expect(metadataInserts).toBe(0); }
  else {
    expect(metadataInserts).toBeGreaterThan(0); // Same instrumentation sees the genuinely unmatched whole-message sink.
    expect(f.db.query<{n:number},[]>("SELECT count(*) n FROM session_message_embeddings WHERE embedding_status='pending'").get()!.n).toBe(expected.length);
  }
});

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
    f.host.query('INSERT INTO session_part(message_id,session_id,ordinal,type,data,time_created,time_updated) VALUES (?,?,?,?,?,0,0)').run('a','s',ordinal,type,JSON.stringify({type,text}));
  const actual=new IndexSource(f.host).page('s',-1,0);
  const hydrated=rows.map(r=>r.id==='a'?{...r,content:[{type:'text',text:'FIRST'},{type:'text',text:'SECOND'}]}:r) as EncodedSessionMessage[];
  expect(actual.map(r=>r.position)).toEqual(publicProjection(hydrated).map((_,i)=>i));
  expect(actual.map(r=>r.text)).toEqual(['USER','','FIRST\nSECOND','SUMMARY','ORIGINAL','','GENERIC_SYNTHETIC']);
  expect(JSON.stringify(actual)).not.toMatch(/NOTICE_SECRET|INLINE_OLD|REASONING_SECRET|TOOL_SECRET|COPY_SECRET|REFUSED_SECRET|NOT_LOCAL/);
  f.host.exec('ALTER TABLE session_part RENAME COLUMN ordinal TO wrong');
  expect(()=>new IndexSource(f.host)).toThrow('session_part');
});

test('P7 imported template stripping is whole-paragraph, guarded and v2-only',()=>{
  const f=fixture(); seedSession(f.host,'s');
  const templates = [
    '[Local file reference: file:///captured (text/plain). Historical Read output is retained in this conversation.]',
    '[Attachment unavailable after migration: absent.txt (text/plain)]',
    '[Local file reference: file:///current.txt. Current-file copy read at migration; it may differ from the original file.]',
  ], literal = 'The following tool was executed by the user';
  const nearMatch = '[Local file reference: not-a-file-url. Authored sentence.]';
  const authored = ['FIRST\nline', '[Local file reference: authored lookalike]', nearMatch, 'LAST'].join('\n\n');
  const imported = {acf:{importedV1:true}};
  seedMessage(f.host,'s',1,'user',{text:[...templates,'FIRST\nline',templates[0],'[Local file reference: authored lookalike]',nearMatch,'LAST'].join('\n\n'),metadata:imported},'u');
  seedMessage(f.host,'s',2,'synthetic',{text:'ORIGINAL_SYNTH\n\n'+literal,metadata:{...imported,v1_subtasks:{version:1,parts:[{}]}}},'u_1');
  seedMessage(f.host,'s',3,'synthetic',{text:literal,metadata:imported},'literal');
  seedMessage(f.host,'s',4,'user',{text:templates.join('\n\n')},'native');
  const multiline = '[Local file reference: file:///current.txt. Description first\n\nDescription last]';
  seedMessage(f.host,'s',5,'user',{text:multiline+'\n\nAFTER',metadata:imported},'multiline');
  seedMessage(f.host,'s',6,'synthetic',{text:templates[0]+'\n\nIGNORED_ONLY_RECEIPT',metadata:{acf:{importedV1:true,userOnly:true}}},'receipt');
  seedMessage(f.host,'s',7,'user',{text:'Prefix '+templates[1]+'\n\n'+templates[2]+' suffix',metadata:imported},'not-whole');
  expect(new IndexSource(f.host).page('s',-1,0).map(r=>r.text)).toEqual([
    authored,'ORIGINAL_SYNTH',literal,templates.join('\n\n'),multiline+'\n\nAFTER',
    templates[0]+'\n\nIGNORED_ONLY_RECEIPT','Prefix '+templates[1]+'\n\n'+templates[2]+' suffix',
  ]);
  // Exact authored-template collisions are the documented limit, not a new provenance mechanism.
  seedMessage(f.host,'s',8,'user',{text:templates[0],metadata:imported},'collision');
  expect(new IndexSource(f.host).page('s',7)[0].text).toBe('');
  seedMessage(f.host,'s',9,'assistant',{...assistant(templates[0]),metadata:imported},'imported-assistant');
  seedMessage(f.host,'s',10,'compaction',{status:'completed',summary:templates[0],reason:'manual',metadata:imported},'imported-compaction');
  const singleLineBreak='[Local file reference: file:///current.txt. Description first\nDescription last]';
  seedMessage(f.host,'s',11,'user',{text:singleLineBreak,metadata:imported},'single-line-break');
  seedMessage(f.host,'s',12,'user',{text:'AUTHORED\n\n\n'+templates[0],metadata:imported},'newline-prefix');
  // Core retains the raw file: URL, which can itself contain spaces, parentheses or '. '.
  seedMessage(f.host,'s',13,'user',{text:'[Local file reference: file:///captured (text/plain). Current-copy description.]',metadata:imported},'url-parentheses');
  expect(new IndexSource(f.host).page('s',8).map(r=>r.text)).toEqual([
    templates[0],templates[0],singleLineBreak,'AUTHORED\n\n\n'+templates[0],'',
  ]);
});

test('P7 imported templates are retained on the other Core row type',()=>{
  const f=fixture();seedSession(f.host,'s');
  const files=[
    '[Local file reference: captured.txt (text/plain). Historical Read output is retained in this conversation.]',
    '[Attachment unavailable after migration: absent.txt (text/plain)]',
    '[Local file reference: file:///current.txt. Current-file copy read at migration; it may differ from the original file.]',
  ].join('\n\n'),literal='The following tool was executed by the user';
  const metadata={acf:{importedV1:true},v1_subtasks:{version:1,parts:[{}]}};
  seedMessage(f.host,'s',1,'synthetic',{text:files,metadata},'synthetic-file-lookalikes');
  seedMessage(f.host,'s',2,'user',{text:literal,metadata},'user-subtask-lookalike');
  seedMessage(f.host,'s',3,'user',{text:files,metadata},'generated-files');
  seedMessage(f.host,'s',4,'synthetic',{text:literal,metadata},'generated-subtask');
  expect(new IndexSource(f.host).page('s',-1).map(r=>r.text)).toEqual([files,literal,'','']);
});

test('P7 copied imported sessions index without legacy origin rows, including their native continuation', async () => {
  const f = fixture(), generated = '[Attachment unavailable after migration: SCOPE_GENERATED_SENTINEL (text/plain)]';
  for (const id of ['direct', 'fork', 'native']) seedSession(f.host, id);
  const imported = { acf: { importedV1: true } };
  seedMessage(f.host, 'direct', 1, 'user', { text: 'DIRECT_AUTHORED\n\n' + generated, metadata: imported }, 'original-user');
  // Core preserves importedV1/body but remaps IDs on raw fork/transfer.
  seedMessage(f.host, 'fork', 1, 'user', { text: 'DIRECT_AUTHORED\n\n' + generated, metadata: imported }, 'copied-user');
  seedMessage(f.host, 'fork', 2, 'synthetic', { text: 'COPIED_SUBTASK_PROSE', metadata: imported }, 'copied-synthetic');
  seedMessage(f.host, 'fork', 3, 'user', { text: 'COLLATERAL_NATIVE_TEXT' }, 'fork-new-user');
  seedMessage(f.host, 'native', 1, 'user', { text: generated }, 'authored-lookalike');
  const retained = f.old('fork', 0, 'RETAINED_ORIGINAL_TEXT', 'user')[0];
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle();
  const progress = indexProgress(f.db)!;
  expect(progress).toMatchObject({ state: 'reconciled', excluded: {} });
  expect(f.db.query('SELECT content FROM session_content_fts WHERE rowid=?').get(retained)).toBeNull();
  expect((await searchIndexedSessions(f.state, f.host, { query: 'DIRECT_AUTHORED' })).results.map(r => r.session_id).sort()).toEqual(['direct','fork']);
  expect((await searchIndexedSessions(f.state, f.host, { query: 'SCOPE_GENERATED_SENTINEL' })).results.map(r => r.session_id)).toEqual(['native']);
  expect((await searchIndexedSessions(f.state, f.host, { query: 'COLLATERAL_NATIVE_TEXT',session_id:'fork' })).results).toHaveLength(1);
  expect((await searchIndexedSessions(f.state, f.host, { query: 'COPIED_SUBTASK_PROSE',session_id:'fork' })).results).toHaveLength(1);
});

test('P7 marked imported text needs no legacy parts; copyOf stays outside F10 and native marker lookalikes remain', async () => {
  const f = fixture(), text = '[Local file reference: AUTHORED_LOOKALIKE]';
  for (const id of ['missing', 'native']) seedSession(f.host, id);
  seedMessage(f.host, 'missing', 1, 'user', { text: 'UNPROVEN_IMPORTED_TEXT', metadata: { acf: { importedV1: true } } }, 'missing-original');
  seedMessage(f.host, 'native', 1, 'user', { text: 'PRIVATE_COPY', metadata: { acf: { importedV1: true, copyOf: 'missing-original' } } }, 'handover-copy');
  seedMessage(f.host, 'native', 2, 'user', { text, metadata: { acf: { importedV1: 'true' } } }, 'native-string-marker');
  seedMessage(f.host, 'native', 3, 'synthetic', { text: 'NOTICE_SECRET', metadata: { acf: { importedV1: true }, stored_notice: { producer: 'isc', key: 'notice' } } }, 'notice');
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {} });
  expect(new IndexSource(f.host).page('native', -1, 0).map(r => ({ position: r.position, text: r.text })))
    .toEqual([{ position: 0, text }, { position: 1, text: '' }]);
  expect((await searchIndexedSessions(f.state, f.host, { query: 'AUTHORED_LOOKALIKE' })).results[0]).toMatchObject({ session_id: 'native', message_index: 0 });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'UNPROVEN_IMPORTED_TEXT' })).results).toHaveLength(1);
  expect(f.host.query<{ n: number }, []>("SELECT count(*) n FROM session_message WHERE json_type(data,'$.metadata.acf.copyOf') IS NOT 'text'").get()!.n).toBe(3);
  expect(f.host.query<{ n: number }, []>("SELECT count(*) n FROM session_message WHERE session_id='missing'").get()!.n).toBe(1);
  expect(indexStatus(f.db)!.withheld_sessions).toBe(0);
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
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',retired_chunks:1,no_readable_text_match:1});
  expect(f.db.query('SELECT message_index FROM session_message_embeddings WHERE id=?').get(reply)).toEqual({message_index:2});
  expect(f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,reply)).toEqual(provenance);
  expect(f.db.query<{vector:Uint8Array},[number]>(`SELECT ${f.family.vectorColumn} vector FROM ${f.family.lead} WHERE rowid=?`).get(reply)!.vector).toEqual(vector);
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(refused)).toBeNull();
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(user)).not.toBeNull();
  const hits=await searchIndexedSessions(f.state,f.host,{query:'ANSWER'});
  expect(hits.results).toHaveLength(1); expect(hits.results[0].message_index).toBe(2);
  const before=f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all();
  const progress=indexProgress(f.db);
  runner.start('on_demand'); await runner.whenIdle();
  expect(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all()).toEqual(before);
  expect(indexProgress(f.db)).toEqual(progress);
  expect(f.db.query('PRAGMA quick_check').get()).toEqual({quick_check:'ok'});
});

test('P7 exact text distinguishes hash lookalikes; coordinate moves leave pre-existing currency to its owner',async()=>{
  for(const fault of ['whitespace','fingerprint','physical'] as const) {
    const f=fixture(); seedSession(f.host,'s'); const id=f.old('s',0,'WORD\nWORD2','user')[0];
    if(fault==='fingerprint') f.db.query('UPDATE vector_provenance SET input_sha256=? WHERE vec_table=? AND vec_rowid=?').run('not-current',f.family.lead,id);
    if(fault==='physical') f.db.query(`DELETE FROM ${f.family.lead} WHERE rowid=?`).run(id);
    const provenance=f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,id);
    seedMessage(f.host,'s',1,'user',{text:fault==='whitespace'?'WORD\n\nWORD2':'WORD\nWORD2'},'u');
    const runner=createSessionIndexer(f.state,f.activation,()=>f.host); runner.start('startup'); await runner.whenIdle();
    expect(indexProgress(f.db)).toMatchObject({state:'reconciled'});
    expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(id)===null).toBe(fault==='whitespace');
    expect(f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,id)).toEqual(fault==='whitespace'?null:provenance);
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

test('P7 live S14 deltas leave other sessions and unchanged rows alone; incomplete text is not embedded',async()=>{
  const f=fixture(); seedSession(f.host,'s'); seedSession(f.host,'other');
  seedMessage(f.host,'s',1,'user',{text:'QUESTION'},'u'); seedMessage(f.host,'s',2,'assistant',assistant('ANSWER'),'a');
  seedMessage(f.host,'other',1,'user',{text:'UNRELATED'},'o');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',2),('other',1); INSERT INTO _acf_session_history VALUES ('s','life',-1),('other','other-life',-1)");
  const ids=[...f.old('s',0,'QUESTION','user'),...f.old('s',1,'ANSWER'),...f.old('other',0,'UNRELATED','user')];
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host); runner.start('startup'); await runner.whenIdle();
  const rows=f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all(),epoch=indexProgress(f.db)!.epoch;
  const original=IndexSource.prototype.page,reads:string[]=[];
  IndexSource.prototype.page=function(id,...args) { reads.push(id);return original.call(this,id,...args); };
  try {
    seedMessage(f.host,'s',3,'user',{text:'LATE_USER'},'late'); f.host.exec("UPDATE event_sequence SET seq=3 WHERE aggregate_id='s'");
    runner.changed('s'); await runner.whenIdle();
    expect(reads).not.toContain('other');
    expect(f.db.query('SELECT * FROM session_message_embeddings WHERE id IN ('+ids.join(',')+') ORDER BY id').all()).toEqual(rows);
    expect(indexProgress(f.db)).toMatchObject({state:'reconciled',epoch,excluded:{}});
    seedMessage(f.host,'s',4,'assistant',{...assistant('INCOMPLETE'),time:{created:4000}},'stream');
    f.host.exec("UPDATE event_sequence SET seq=4 WHERE aggregate_id='s'"); runner.changed('s'); await runner.whenIdle();
    expect((await searchIndexedSessions(f.state,f.host,{query:'INCOMPLETE'})).results).toHaveLength(0);
    f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({...assistant('FINISHED'),time:{created:4000,completed:5000}}),'stream');
    f.host.exec("UPDATE event_sequence SET seq=5 WHERE aggregate_id='s'; INSERT INTO _acf_message_update VALUES ('stream','s',5)");
    runner.changed('s'); await runner.whenIdle();
    expect((await searchIndexedSessions(f.state,f.host,{query:'FINISHED'})).results[0].message_index).toBe(3);
    expect(indexProgress(f.db)!.epoch).toBe(epoch);
    for(let n=6;n<10;n++) { f.host.query("UPDATE event_sequence SET seq=? WHERE aggregate_id='s'").run(n); runner.changed('s'); await runner.whenIdle(); }
    expect(f.db.query('SELECT * FROM session_message_embeddings WHERE id IN ('+ids.join(',')+') ORDER BY id').all()).toEqual(rows);
    expect(indexProgress(f.db)!.epoch).toBe(epoch);
  } finally { IndexSource.prototype.page=original; }
});

test('P7 tail compaction keeps correct rows in place while unrelated tool updates continue',async()=>{
  const f=fixture();seedSession(f.host,'s');
  seedMessage(f.host,'s',1,'user',{text:'PREFIX_USER'},'u');seedMessage(f.host,'s',2,'assistant',assistant('PREFIX_ASSISTANT'),'a');
  const ids=[...f.old('s',0,'PREFIX_USER','user'),...f.old('s',1,'PREFIX_ASSISTANT')];
  f.host.exec("INSERT INTO event_sequence VALUES ('s',10);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  let armed=false,updated=false;
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host,{onSlice:()=>{if(armed&&!updated){updated=true;
    f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({...assistant('PREFIX_ASSISTANT'),content:[{type:'text',text:'PREFIX_ASSISTANT'},{type:'tool',state:{output:'UNRELATED_UPDATE'}}]}),'a');
    f.host.exec("INSERT OR REPLACE INTO _acf_message_update VALUES ('a','s',21);UPDATE event_sequence SET seq=21 WHERE aggregate_id='s'");runner.changed('s');}}});
  runner.start('startup');await runner.whenIdle();const epoch=indexProgress(f.db)!.epoch;
  let fullReads=0;const page=IndexSource.prototype.page;
  IndexSource.prototype.page=function(this:IndexSource,...args:Parameters<typeof page>){if(args[1]===-1)fullReads++;return page.apply(this,args);};
  cleanups.push(async()=>{IndexSource.prototype.page=page;});
  const before=f.db.query('SELECT * FROM session_message_embeddings WHERE id IN ('+ids.join(',')+') ORDER BY id').all();
  const moved:number[]=[],query=f.db.query.bind(f.db);
  f.db.query=((sql:string)=>{const statement=query(sql);if(sql.startsWith('UPDATE session_message_embeddings SET message_index'))return new Proxy(statement,{get(t,p){if(p==='run')return(...args:any[])=>{moved.push(args.at(-1));return (t.run as any)(...args);};const v=Reflect.get(t,p);return typeof v==='function'?v.bind(t):v;}});return statement;}) as typeof f.db.query;
  seedMessage(f.host,'s',20,'compaction',{status:'completed',summary:'TAIL_SUMMARY',reason:'manual'},'c');
  f.host.exec("INSERT INTO _acf_message_update VALUES ('c','s',20);UPDATE event_sequence SET seq=20 WHERE aggregate_id='s'");
  armed=true;runner.changed('s');await runner.whenIdle();f.db.query=query as typeof f.db.query;
  expect(updated).toBe(true);expect(fullReads).toBe(0);IndexSource.prototype.page=page;
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',epoch,excluded:{}});
  expect(moved.some(id=>ids.includes(id))).toBe(false);
  expect(f.db.query('SELECT * FROM session_message_embeddings WHERE id IN ('+ids.join(',')+') ORDER BY id').all()).toEqual(before);
  expect((await searchIndexedSessions(f.state,f.host,{query:'TAIL_SUMMARY'})).results[0]).toMatchObject({message_index:2});
  seedMessage(f.host,'s',30,'system',{text:'ADMIN'},'sys');f.host.exec("INSERT INTO _acf_message_update VALUES ('sys','s',31);UPDATE event_sequence SET seq=31 WHERE aggregate_id='s'");
  runner.changed('s');await runner.whenIdle();expect(indexProgress(f.db)!.epoch).toBe(epoch);
});

test('P7 a completed compaction before the public boundary still re-derives shifted coordinates',async()=>{
  const f=fixture();seedSession(f.host,'s');
  seedMessage(f.host,'s',1,'user',{text:'MID_PREFIX'},'u');
  seedMessage(f.host,'s',2,'compaction',{status:'pending',reason:'manual'},'c');
  seedMessage(f.host,'s',3,'user',{text:'MID_FOLLOWING'},'later');
  f.old('s',0,'MID_PREFIX','user');const kept=f.old('s',1,'MID_FOLLOWING','user')[0];
  f.host.exec("INSERT INTO event_sequence VALUES ('s',10);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  let fullReads=0;const page=IndexSource.prototype.page;
  IndexSource.prototype.page=function(this:IndexSource,...args:Parameters<typeof page>){if(args[1]===-1)fullReads++;return page.apply(this,args);};
  cleanups.push(async()=>{IndexSource.prototype.page=page;});
  f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({status:'completed',summary:'MID_SUMMARY',reason:'manual'}),'c');
  f.host.exec("INSERT INTO _acf_message_update VALUES ('c','s',11);UPDATE event_sequence SET seq=11 WHERE aggregate_id='s'");
  runner.changed('s');await runner.whenIdle();
  expect(fullReads).toBe(1);expect(indexProgress(f.db)!.excluded).toEqual({});
  expect(f.db.query('SELECT message_index FROM session_message_embeddings WHERE id=?').get(kept)).toEqual({message_index:2});
  expect((await searchIndexedSessions(f.state,f.host,{query:'MID_SUMMARY'})).results[0]).toMatchObject({message_index:1});
  expect((await searchIndexedSessions(f.state,f.host,{query:'MID_FOLLOWING'})).results[0]).toMatchObject({message_index:2});
});

test('P7 append reads only past its scalar public boundary, never the old oversized inline payload',async()=>{
  const f=fixture();seedSession(f.host,'s');seedMessage(f.host,'s',1,'assistant',{...assistant('OLD'),content:[{type:'text',text:'OLD'},{type:'tool',state:{output:'x'.repeat(200_000)}}]},'old');f.old('s',0,'OLD');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',50);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  const query=f.host.query.bind(f.host);let pageCalls=0;
  f.host.query=((sql:string)=>{const statement=query(sql);if(sql.includes('group_concat')&&sql.includes('FROM session_message m WHERE'))return new Proxy(statement,{get(t,p){if(p==='all')return(...args:any[])=>{
    pageCalls++;if(args[1]<1)throw new Error('older payload would be read');return(t.all as any)(...args);};const v=Reflect.get(t,p);return typeof v==='function'?v.bind(t):v;}});return statement;}) as typeof f.host.query;
  expect(()=>new IndexSource(f.host).page('s',-1,0)).toThrow('older payload would be read');pageCalls=0;
  seedMessage(f.host,'s',100,'user',{text:'APPEND_ONLY'},'new');f.host.exec("UPDATE event_sequence SET seq=100 WHERE aggregate_id='s'");
  runner.changed('s');await runner.whenIdle();f.host.query=query as typeof f.host.query;
  expect(pageCalls).toBeGreaterThan(0);expect(indexProgress(f.db)!.excluded).toEqual({});
  expect((await searchIndexedSessions(f.state,f.host,{query:'APPEND_ONLY'})).results[0]).toMatchObject({message_index:1});
});

test('P7 a raced second append retries as delta after partial progress, not a whole-session rewrite',async()=>{
  const f=fixture();seedSession(f.host,'s');seedMessage(f.host,'s',1,'user',{text:'BASE'},'u1');f.old('s',0,'BASE','user');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',1);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  let armed=false,raced=false;
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host,{onSlice:()=>{if(armed&&!raced){raced=true;
    f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({text:'AFTER_RACE'}),'u3');
    f.host.exec("INSERT INTO _acf_message_update VALUES ('u3','s',4);UPDATE event_sequence SET seq=4 WHERE aggregate_id='s'");runner.changed('s');}}});
  runner.start('startup');await runner.whenIdle();const epoch=indexProgress(f.db)!.epoch;
  seedMessage(f.host,'s',2,'user',{text:'FIRST'},'u2');seedMessage(f.host,'s',3,'user',{text:'BEFORE_RACE'},'u3');
  f.host.exec("UPDATE event_sequence SET seq=3 WHERE aggregate_id='s'");armed=true;runner.changed('s');await runner.whenIdle();
  expect(raced).toBe(true);expect(indexProgress(f.db)).toMatchObject({epoch,excluded:{}});
  expect((await searchIndexedSessions(f.state,f.host,{query:'AFTER_RACE'})).results[0]).toMatchObject({message_index:2});
  expect((await searchIndexedSessions(f.state,f.host,{query:'BEFORE_RACE'})).results).toHaveLength(0);
});

test('P7 incomplete import withholds in background without retiring history; completion resumes automatically',async()=>{
  const f=fixture(),id=f.old('s',0,'RETAINED')[0];
  f.host.exec(`INSERT INTO kv VALUES ('migration.v1-v2','{"phase":"sessions"}');`);
  const prov=f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,id);
  let entered!:()=>void,release!:()=>void,held=false;
  const waiting=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
  cleanups.push(async()=>release());
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host,{slice:{sleep:async()=>{
    if(!held && indexProgress(f.db)?.error==='v1 history import is not complete') {held=true;entered();await gate;} else await Bun.sleep(0);
  }}}); runner.start('startup'); await waiting;
  expect(indexProgress(f.db)).toMatchObject({state:'unavailable',error:expect.stringContaining('import is not complete')});
  expect(f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,id)).toEqual(prov);
  expect([...f.activation.timers]).toHaveLength(0); // Server owns post-subscription startup; waiting adds no retry timer.
  seedSession(f.host,'s'); seedMessage(f.host,'s',1,'assistant',assistant('RETAINED'),'a');
  f.host.exec(`UPDATE kv SET value='{"phase":"completed"}' WHERE key='migration.v1-v2'`);
  release(); await runner.whenIdle();
  expect(indexProgress(f.db)!.state).toBe('reconciled');
  expect(f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,id)).toEqual(prov);
});

test('P7 import gate uses only kv: absent and completed are ready; other states are not',()=>{
  const f=fixture(),source=new IndexSource(f.host);
  f.host.exec(`INSERT INTO kv VALUES ('other.key','{"phase":"completed"}')`);
  expect(source.importReady()).toBe(true);
  for(const value of ['{"phase":"completed"}','{"phase":"sessions"}','{"phase":"failed"}','{}','null','not json']) {
    f.host.query('INSERT OR REPLACE INTO kv VALUES (?,?)').run('migration.v1-v2',value);
    const completed=value==='{"phase":"completed"}';
    expect(source.importReady()).toBe(completed);
  }
  f.host.exec('ALTER TABLE kv RENAME COLUMN value TO wrong');
  expect(()=>source.importReady()).toThrow('session import state unavailable: kv');
});

test('P7 a move alone preserves certified prefix reads, refuses foreign writes and re-evaluates known foreign changes', async () => {
  const f = fixture();
  for (const s of ['safe', 'moved']) {
    seedSession(f.host, s); seedMessage(f.host, s, 1, 'user', { text: 'SHARED_TOKEN' }, s + '-u');
    f.old(s, 0, 'SHARED_TOKEN', 'user');
    f.host.query('INSERT INTO event_sequence VALUES (?,10)').run(s);
    f.host.query('INSERT INTO _acf_session_history VALUES (?,?,?)').run(s, 'life', -1);
  }
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle();
  const before = f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all();
  const provenance = f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all();
  const epoch = indexProgress(f.db)!.epoch, indexed: string[] = [];
  const context = { location: { directory: f.state.projectPath }, event: { subscribe: async function* () {} } } as unknown as Context;
  const events = registerEvents(context, f.activation, {
    history: { markStale() { throw new Error('foreign history effect'); }, noteRefresh() {} }, manager: {} as any,
    created() { throw new Error('foreign create effect'); }, async refresh() { throw new Error('foreign refresh effect'); },
    knownSession: id => id === 'moved', index: id => { indexed.push(id); runner.changed(id); },
  });
  const foreign = (type: string, sessionID = 'moved') => events.handle({ type,
    data: { sessionID, ...(type === 'session.moved' ? { location: { directory: 'C:/unrelated' } } : {}) },
    location: { directory: 'C:/unrelated' } });
  f.host.query('UPDATE session_v2 SET directory=? WHERE id=?').run('C:/unrelated', 'moved');
  await foreign('session.moved'); await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', epoch, excluded: {} });
  expect((await searchIndexedSessions(f.state, f.host, { session_id: 'moved', query: 'SHARED_TOKEN' })).results[0]).toMatchObject({ message_index: 0 });
  seedMessage(f.host, 'moved', 11, 'user', { text: 'FOREIGN_APPEND' }, 'moved-later');
  f.host.exec("UPDATE event_sequence SET seq=11 WHERE aggregate_id='moved'");
  await foreign('session.inbox.delivered'); await foreign('session.inbox.delivered', 'unknown'); await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ epoch, excluded: {} });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'FOREIGN_APPEND' })).results).toHaveLength(0);
  expect(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all()).toEqual(before);
  expect(f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all()).toEqual(provenance);
  f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({ text: 'FOREIGN_EDIT' }), 'moved-u');
  f.host.exec("INSERT INTO _acf_message_update VALUES ('moved-u','moved',12);UPDATE event_sequence SET seq=12 WHERE aggregate_id='moved'");
  await foreign('session.text.ended'); await runner.whenIdle(); await events.done;
  expect(indexed).toEqual(['moved', 'moved', 'moved']);
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: { moved: 'contradictory' } });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'SHARED_TOKEN', limit: 1 })).results.map(r => r.session_id)).toEqual(['safe']);
  await expect(searchIndexedSessions(f.state, f.host, { session_id: 'moved', query: 'SHARED_TOKEN' })).rejects.toThrow('session moved withheld: contradictory');
  expect(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all()).toEqual(before);
  f.host.query('UPDATE session_v2 SET directory=? WHERE id=?').run(f.state.projectPath, 'moved');
  runner.changed('moved'); await runner.whenIdle();
  expect(indexProgress(f.db)!.excluded).toEqual({});
  expect((await searchIndexedSessions(f.state, f.host, { query: 'FOREIGN_EDIT' })).results).toHaveLength(1);
  expect((await searchIndexedSessions(f.state, f.host, { query: 'FOREIGN_APPEND' })).results).toHaveLength(1);
  f.host.query('UPDATE session_v2 SET directory=? WHERE id=?').run('C:/unrelated', 'moved');
  await foreign('session.moved'); await runner.whenIdle();
  f.host.exec("DELETE FROM session_message WHERE session_id='moved';DELETE FROM session_v2 WHERE id='moved'");
  await foreign('session.deleted'); await runner.whenIdle();
  expect(f.db.query("SELECT count(*) n FROM session_message_embeddings WHERE session_id='moved'").get()).toEqual({ n: 0 });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'FOREIGN_EDIT' })).results).toHaveLength(0);
});

for (const unsafe of ['staged', 'removed', 'copy']) test('P7 a moved session cannot republish an unsafe old prefix: ' + unsafe, async () => {
  const f = fixture(); seedSession(f.host, 's');
  for (const [i, text] of ['UNSAFE_PREFIX', 'KEPT_SUFFIX'].entries()) {
    seedMessage(f.host, 's', i + 1, 'user', { text }, 'u' + i); f.old('s', i, text, 'user');
  }
  f.host.exec("INSERT INTO event_sequence VALUES ('s',10);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle();
  if (unsafe === 'staged') {
    const progress = indexProgress(f.db)!;
    progress.excluded!.s = 'coordinate reconciliation in progress'; progress.epoch = crypto.randomUUID();
    f.db.query('UPDATE project_meta SET value=? WHERE key=?').run(JSON.stringify(progress), P7_KEY);
    f.db.exec('UPDATE session_message_embeddings SET message_index=-id');
  } else if (unsafe === 'removed') {
    f.host.exec("DELETE FROM session_message WHERE id='u0';UPDATE _acf_session_history SET removed_seq=11 WHERE session_id='s';UPDATE event_sequence SET seq=11 WHERE aggregate_id='s'");
  } else {
    f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({ text: 'UNSAFE_PREFIX', metadata: { acf: { copyOf: '' } } }), 'u0');
    f.host.exec("INSERT INTO _acf_message_update VALUES ('u0','s',11);UPDATE event_sequence SET seq=11 WHERE aggregate_id='s'");
  }
  const retained = f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all();
  f.host.query('UPDATE session_v2 SET directory=? WHERE id=?').run('C:/unrelated', 's');
  runner.changed('s'); await runner.whenIdle();
  expect(indexProgress(f.db)!.excluded!.s).toBeDefined();
  await expect(searchIndexedSessions(f.state, f.host, { session_id: 's', query: 'UNSAFE_PREFIX' })).rejects.toThrow('withheld');
  expect(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all()).toEqual(retained);
});

test('P7 coordinate-only repair does not run its own vector-currency audit',async()=>{
  const f=fixture();seedSession(f.host,'s');seedMessage(f.host,'s',1,'assistant',assistant('PRESERVE'),'a');const id=f.old('s',4,'PRESERVE')[0];
  const provenance=f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all(),query=f.db.query.bind(f.db);
  f.db.query=((sql:string)=>{if(sql.includes(f.family.lead+'_rowids'))throw new Error('confusable unavailable shadow table');return query(sql);}) as typeof f.db.query;
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',excluded:{}});
  expect(f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all()).toEqual(provenance);
  expect(f.db.query('SELECT message_index FROM session_message_embeddings WHERE id=?').get(id)).toEqual({message_index:0});
  expect((await searchIndexedSessions(f.state,f.host,{session_id:'s',query:'PRESERVE'})).results).toHaveLength(1);
  f.db.query=query as typeof f.db.query;
});

test('P7 first full pass publishes good sessions and withholds a failed session with its reason',async()=>{
  const f=fixture();for(const id of ['a','b']){seedSession(f.host,id);seedMessage(f.host,id,1,'assistant',assistant('FIRST_'+id),id+'-a');f.old(id,4,'FIRST_'+id);}
  const before=f.db.query('SELECT e.id,e.message_index,f.content FROM session_message_embeddings e JOIN session_content_fts f ON f.rowid=e.id WHERE e.session_id=?').all('b');
  f.host.query('UPDATE session_message SET type=?,data=? WHERE id=?').run('user',JSON.stringify({text:42}),'b-a');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',excluded:{b:'Error: session text unavailable: b-a'}});
  expect((await searchIndexedSessions(f.state,f.host,{query:'FIRST_a'})).results).toHaveLength(1);
  await expect(searchIndexedSessions(f.state,f.host,{session_id:'b',query:'FIRST_b'})).rejects.toThrow('withheld');
  expect(indexStatus(f.db)).toMatchObject({withheld_sessions:1,withheld_reasons:{'Error: session text unavailable: b-a':1}});
  expect(f.db.query('SELECT e.id,e.message_index,f.content FROM session_message_embeddings e JOIN session_content_fts f ON f.rowid=e.id WHERE e.session_id=?').all('b')).toEqual(before);
  f.host.query('UPDATE session_message SET type=?,data=? WHERE id=?').run('assistant',JSON.stringify(assistant('FIRST_b')),'b-a');
  runner.changed('b');await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',excluded:{}});
  expect((await searchIndexedSessions(f.state,f.host,{query:'FIRST_a'})).results).toHaveLength(1);
});

test('P7 pending drain releases after one batch so live indexing can proceed with pending work left',async()=>{
  const f=fixture();seedSession(f.host,'s');
  for(let i=0;i<130;i++){seedMessage(f.host,'s',i+1,'assistant',assistant('PENDING_'+i),'a'+i);f.old('s',i,'PENDING_'+i,'assistant',false);}
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  const provider=new ProvenanceMockEmbeddingProvider(),original=provider.embedDocumentBatchAttributed.bind(provider);
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
  provider.embedDocumentBatchAttributed=async texts=>{entered();await gate;return original(texts);};f.state.backgroundEmbeddingProvider=provider;
  f.db.exec("UPDATE session_message_embeddings SET embedding_status='pending'");
  const pending=runner.resumePending();await started;
  seedSession(f.host,'live');seedMessage(f.host,'live',1,'user',{text:'LIVE_DURING_DRAIN'},'live-u');runner.changed('live');release();
  expect(await pending).toBe(128);
  const deadline=Date.now()+5000;while(!f.db.query('SELECT 1 FROM session_message_embeddings WHERE session_id=?').get('live')&&Date.now()<deadline)await Bun.sleep(5);
  await runner.whenIdle();expect((await searchIndexedSessions(f.state,f.host,{query:'LIVE_DURING_DRAIN'})).results).toHaveLength(1);
  expect(f.db.query<{n:number},[]>('SELECT count(*) n FROM session_message_embeddings WHERE embedding_status=\'pending\'').get()!.n).toBeGreaterThan(0);
});

test('CP-107 S1: pending-only native drain does not read candidate rows from a purged nomic family', async () => {
  const f = fixture();
  const [id] = f.old('pending', 0, 'NOMIC_PENDING');
  expect(id).toBeDefined();
  const nomicId = f.db.query<{ space_id: string }, []>("SELECT space_id FROM vector_table_spaces WHERE vec_table='vec_session_messages'").get()!.space_id;
  reconcileVectorConsumers(f.db, { backstopFederation: { kind: 'none' }, selection: { gpuSpace: Q.spaceId, retiredSpaces: [nomicId] },
    mode: 'gpu', canServe: () => true, vecLoaded: true });
  const provider = new ProvenanceMockEmbeddingProvider(); f.state.backgroundEmbeddingProvider = provider;
  expect(canStoreInto(f.db, 'vec_session_messages', provider.embeddingMode ?? 'gpu').allowed).toBe(false);
  f.db.query("UPDATE session_message_embeddings SET embedding_status='pending' WHERE id=?").run(id!);
  expect(f.db.query("SELECT id FROM session_message_embeddings WHERE embedding_status='pending' AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL) ORDER BY id LIMIT 128").all()).toEqual([{ id }]);
  const query = spyOn(f.db, 'query'), embed = spyOn(provider, 'embedDocumentBatchAttributed');
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  try {
    expect(await runner.resumePending()).toBe(0);
    expect(query.mock.calls.some(([sql]) => /SELECT id FROM session_message_embeddings WHERE embedding_status='pending'/.test(sql))).toBe(false);
    expect(embed).not.toHaveBeenCalled();
  } finally { query.mockRestore(); embed.mockRestore(); }
  expect(f.db.query('SELECT embedding_status FROM session_message_embeddings WHERE id=?').get(id!)).toEqual({ embedding_status: 'pending' });
});

test('P7 excluded-session eligibility reaches vec0 before k, not after unsafe hits fill the page',async()=>{
  const f=fixture(),bad=['bad0','bad1','bad2','bad3'];
  for(const id of [...bad,'safe']) {seedSession(f.host,id);seedMessage(f.host,id,1,'assistant',assistant('BODY_'+id),id+'-a');f.old(id,0,'BODY_'+id);}
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  const query=new Float32Array(Q.dimensions);query[0]=1;
  for(const r of f.db.query<{id:number;session_id:string;content:string},[]>('SELECT e.id,e.session_id,f.content FROM session_message_embeddings e JOIN session_content_fts f ON f.rowid=e.id').all()) {
    const vector=query.slice();if(r.session_id==='safe') {vector[0]=0.8;vector[1]=0.6;}
    expect(storeVector(f.db,{table:f.family.lead,rowid:r.id,sourceText:r.content,vector,attribution:QWEN3_8B_ATTRIBUTION,
      path:'batch',mode:'gpu',dimensions:Q.dimensions,modelId:Q.modelId!,replace:true}).stored).toBe(true);
  }
  const provider=fake8b();let queries=0;provider.embedQueryAttributed=async()=>{queries++;return {vector:query,
    binding:QWEN3_8B_ATTRIBUTION.binding,attribution:QWEN3_8B_ATTRIBUTION};};
  for(const allOwnVariant of ['filter','boundary'] as const) {
    const run=(excludedSessionIds?:string[])=>sessionSearchDetailed(f.host,f.db,new ProvenanceMockEmbeddingProvider(),
      {query:'VECTOR_QUERY',limit:1},CONFIG_DEFAULTS,{allOwnVariant,spaceResolver:resolverFor(provider),excludedSessionIds});
    const control=await run();expect(control.meaning_skipped).toBeUndefined();expect(control.results[0]!.session_id).toMatch(/^bad/);
    expect((await run(bad)).results.map(r=>r.session_id)).toEqual(['safe']);
  }
  expect(queries).toBe(4);
});

test('P7 different-address fallback is witnessed; clearing the marker also invalidates same-path cursor caches',async()=>{
  const f=fixture();seedSession(f.host,'s');seedMessage(f.host,'s',1,'user',{text:'NATIVE_TEXT'},'u');f.old('s',0,'NATIVE_TEXT','user');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  const overwrite=()=>indexNormalizedSessionMessage({samsDb:f.db,sessionId:'s',messageIndex:0,role:'user',fullText:'FALLBACK_TEXT',
    embeddingProvider:null,vecAvailable:true,mode:'replace-if-changed'});
  overwrite();retagSessionSource(f.db,'s',directoryKey(join(f.root,'v1.db'))!);
  expect((await searchIndexedSessions(f.state,f.host,{query:'FALLBACK_TEXT'})).results).toHaveLength(0);
  expect(indexProgress(f.db)!.excluded!.s).toContain('source is not this v2 store');
  runner.start('startup');await runner.whenIdle();
  expect((await searchIndexedSessions(f.state,f.host,{query:'NATIVE_TEXT'})).results).toHaveLength(1);
  overwrite(); // Same-address writers have no source-address witness: the governed fallback runbook clears P7_KEY.
  f.db.query('DELETE FROM project_meta WHERE key=?').run(P7_KEY);
  await expect(searchIndexedSessions(f.state,f.host,{query:'FALLBACK_TEXT'})).rejects.toThrow('not yet reconciled');
  runner.start('startup');await runner.whenIdle();
  expect((await searchIndexedSessions(f.state,f.host,{query:'NATIVE_TEXT'})).results).toHaveLength(1);
  expect((await searchIndexedSessions(f.state,f.host,{query:'FALLBACK_TEXT'})).results).toHaveLength(0);
});

test('P7 row-less scope noise is not an exclusion; retained holds are disclosed without a stats freeze',async()=>{
  const f=fixture();
  for(const id of ['safe','moved']) {seedSession(f.host,id);seedMessage(f.host,id,1,'assistant',assistant('SCOPE_'+id),id+'-a');f.old(id,0,'SCOPE_'+id);}
  seedSession(f.host,'noise');certifySession(f.db,'noise',directoryKey(f.state.projectPath)!,directoryKey(join(f.root,'v1.db'))!);
  f.host.query('UPDATE session_v2 SET directory=? WHERE id IN (?,?)').run('C:/not-this-project','moved','noise');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',excluded:{moved:'contradictory'}});
  expect(indexStatus(f.db)).toMatchObject({coordinate_coverage:'withheld_sessions',withheld_sessions:1});
  expect(indexStatus(f.db)).not.toHaveProperty('pending_sessions');
  expect(indexProgress(f.db)).not.toHaveProperty('initial');
  expect(f.db.query('SELECT count(*) n FROM session_message_embeddings WHERE session_id=?').get('moved')).toEqual({n:1});
});

test('P7 duplicate chunks use rowid order without a private currency policy; normal drain fills a missing vector',async()=>{
  for(const scenario of ['stale-first','missing-first','both-valid','both-stale'] as const) {
    const f=fixture();seedSession(f.host,'s');seedMessage(f.host,'s',1,'assistant',assistant('DUPLICATE'),'a');
    const a=f.old('s',4,'DUPLICATE')[0],b=f.old('s',5,'DUPLICATE')[0];
    if(scenario==='stale-first'||scenario==='both-stale')f.db.query('UPDATE vector_provenance SET input_sha256=? WHERE vec_table=? AND vec_rowid=?').run('bad',f.family.lead,a);
    if(scenario==='both-stale')f.db.query('UPDATE vector_provenance SET input_sha256=? WHERE vec_table=? AND vec_rowid=?').run('bad',f.family.lead,b);
    if(scenario==='missing-first') {
      f.db.query(`DELETE FROM ${f.family.lead} WHERE rowid=?`).run(a);
      f.db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(f.family.lead,a);
    }
    const expected=a;
    const provenance=f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,expected);
    const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
    expect(f.db.query('SELECT id FROM session_message_embeddings WHERE session_id=?').all('s')).toEqual([{id:expected}]);
    expect(f.db.query('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(f.family.lead,expected)).toEqual(provenance);
    if(scenario!=='missing-first')continue;
    const provider=fake8b(),nomic=new ProvenanceMockEmbeddingProvider();
    const runtime=createEmbeddingRecoveryRuntime({db:f.db,dbPath:f.state.dbPath,owner:f.activation.owner,provider:nomic,vecAvailable:true,
      signal:f.activation.abort.signal,watcher:()=>null,sessionRunner:runner,spaceResolver:resolverFor(provider),
      runOwned:(kind,work)=>f.activation.run(kind,work),schedule:f.activation.schedule.bind(f.activation)});
    const unbind=bindEmbeddingRecovery(f.db,runtime);f.activation.own('duplicate-recovery',()=>{runtime.dispose();unbind();});
    await runtime.resume('startup');await runtime.whenIdle();expect(provider.calls.flat().length).toBe(1);
  }
});

test('P7 absent history from an unestablished store is withheld, not deleted, even after a completed import',async()=>{
  const f=fixture(),id=f.old('unseen',0,'OTHER_STORE_HISTORY')[0];
  const before=f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all();
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  expect(indexProgress(f.db)?.excluded?.unseen).toContain('absence is not established');
  expect(f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all()).toEqual(before);
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(id)).not.toBeNull();
  // Store-wide completion does not prove this certified history was imported.
  f.host.exec(`INSERT INTO kv VALUES ('migration.v1-v2','{"phase":"completed"}');`);
  await f.activation.cleanup();
  const next=new Activation(f.root+'-reopened');cleanups.push(()=>next.cleanup());
  const backupBefore = Number(f.db.query<{value:string},[]>('SELECT value FROM project_meta WHERE key=\'backup_change_counter\'').get()!.value);
  const reopened=createSessionIndexer(f.state,next,()=>f.host);reopened.start('startup');await reopened.whenIdle();
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(id)).not.toBeNull();
  expect(indexProgress(f.db)).toMatchObject({absent_session_chunks:0,excluded:{unseen:'absence is not established in the producing/imported store'}});
  expect(f.db.query('SELECT 1 FROM session_index_directories WHERE session_id=?').get('unseen')).not.toBeNull();
  expect(f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all()).toEqual(before);
  expect(Number(f.db.query<{value:string},[]>('SELECT value FROM project_meta WHERE key=\'backup_change_counter\'').get()!.value)).toBe(backupBefore);
});

for(const certificate of ['missing-certificate','withheld-directory'] as const)
test('P7 completed import cannot retire absent history without an own source certificate: '+certificate,async()=>{
  const f=fixture(),id=f.old('unseen',0,'UNCERTIFIED_HISTORY')[0];
  f.host.exec(`INSERT INTO kv VALUES ('migration.v1-v2','{"phase":"completed"}');`);
  f.db.exec(certificate==='missing-certificate'?'DELETE FROM session_index_directories':'UPDATE session_index_directories SET directory_key=NULL');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.changed('unseen');await runner.whenIdle();
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(id)).not.toBeNull();
  expect(indexProgress(f.db)?.excluded?.unseen).toContain('absence is not established');
});

test('P7 fallback reset with a completed import preserves certified pre-native absent history',async()=>{
  const f=fixture();seedSession(f.host,'s');
  seedMessage(f.host,'s',1,'user',{text:'NATIVE_BEFORE_RESTORE'},'u');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  await f.activation.cleanup();
  f.old('fallback',0,'V1_FALLBACK_HISTORY');
  f.host.exec(`INSERT INTO kv VALUES ('migration.v1-v2','{"phase":"completed"}');`);
  f.host.exec("DELETE FROM session_message;DELETE FROM session_v2");
  f.db.exec("DELETE FROM project_meta WHERE key='session_v2_index' OR key GLOB 'session_v2_cursor:*'");
  const rows=f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all();
  const catalog=f.db.query('SELECT * FROM session_index_directories ORDER BY session_id').all();
  const provenance=f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all();
  const next=new Activation(f.root+'-fallback-reset');cleanups.push(()=>next.cleanup());
  const reopened=createSessionIndexer(f.state,next,()=>f.host);reopened.start('startup');await reopened.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',absent_session_chunks:0,excluded:{
    s:'absence is not established in the producing/imported store',fallback:'absence is not established in the producing/imported store'}});
  expect(f.db.query('SELECT * FROM session_message_embeddings ORDER BY id').all()).toEqual(rows);
  expect(f.db.query('SELECT * FROM session_index_directories ORDER BY session_id').all()).toEqual(catalog);
  expect(f.db.query('SELECT * FROM vector_provenance ORDER BY pid').all()).toEqual(provenance);
});

test('P7 derivation change does not reset the generation or re-read already indexed imported rows',async()=>{
  const f=fixture(),text='AUTHORED\n\n[Attachment unavailable after migration: old.txt (text/plain)]';
  seedSession(f.host,'s');seedMessage(f.host,'s',1,'user',{text,metadata:{acf:{importedV1:true}}},'u');
  const page=IndexSource.prototype.page;
  IndexSource.prototype.page=function(...args){return page.apply(this,args).map(r=>({...r,text}));};
  try{
    const runner=createSessionIndexer(f.state,f.activation,()=>f.host);runner.start('startup');await runner.whenIdle();
  }finally{IndexSource.prototype.page=page;}
  const before=indexProgress(f.db),cursor=f.db.query('SELECT value FROM project_meta WHERE key=?').get('session_v2_cursor:s');
  await f.activation.cleanup();const next=new Activation(f.root+'-warm');cleanups.push(()=>next.cleanup());
  let reads=0;IndexSource.prototype.page=function(...args){reads++;return page.apply(this,args);};
  try{
    const runner=createSessionIndexer(f.state,next,()=>f.host);runner.start('startup');await runner.whenIdle();
    expect(reads).toBe(0);expect(indexProgress(f.db)).toEqual(before);
    expect(f.db.query('SELECT value FROM project_meta WHERE key=?').get('session_v2_cursor:s')).toEqual(cursor);
    expect(f.db.query('SELECT content FROM session_content_fts').all()).toEqual([{content:text}]);
  }finally{IndexSource.prototype.page=page;}
});

test('P7 partial-chunk reuse feeds only the changed/missing remainder through the normal fake 8B drain',async()=>{
  const f=fixture(); seedSession(f.host,'s');
  const original=longText('reuse',10_000),changed=original.replace('paragraph 12:','paragraph TWELVE:');
  const old=f.old('s',0,original),desired=chunkMessage(changed.trim());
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
  expect(indexProgress(f.db)!.state).toBe('reconciled');
  const reused=desired.filter(text=>chunkMessage(original).includes(text)).length,delta=desired.length-reused;
  expect(reused).toBeGreaterThan(0);expect(delta).toBeGreaterThan(0);
  expect(provider.calls.flat().length).toBe(delta);
  expect(f.db.query<{n:number},[]>(`SELECT count(*) n FROM ${f.family.lead}`).get()!.n).toBe(desired.length);
  expect(f.db.query<{n:number},[]>('SELECT count(*) n FROM session_message_embeddings WHERE id IN ('+old.join(',')+')').get()!.n).toBe(reused);
});

test('P7 first-run readiness gate precedes ranking, never empty success; restore/late native session catches up',async()=>{
  const f=fixture(); seedSession(f.host,'s'); f.old('s',0,'OLD');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',50); INSERT INTO _acf_session_history VALUES ('s','restore-life',-1)");
  seedMessage(f.host,'s',1,'user',{text:'NEW'},'u');
  await expect(searchIndexedSessions(f.state,f.host,{query:'OLD'})).rejects.toThrow('not yet reconciled on v2');
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host); runner.start('startup'); await runner.whenIdle();
  seedSession(f.host,'s_later'); seedMessage(f.host,'s_later',10,'assistant',assistant('LIVE_NEW'),'live');
  f.host.exec("INSERT INTO event_sequence VALUES ('s_later',70); INSERT INTO _acf_session_history VALUES ('s_later','later-life',-1)");
  runner.start('on_demand'); await runner.whenIdle();
  expect((await searchIndexedSessions(f.state,f.host,{query:'LIVE_NEW'})).results[0]).toMatchObject({session_id:'s_later',message_index:0});
  f.db.exec('DELETE FROM session_content_fts; DELETE FROM session_message_embeddings');
  runner.start('on_demand'); await runner.whenIdle();
  expect((await searchIndexedSessions(f.state,f.host,{query:'LIVE_NEW'})).results).toHaveLength(1);
});

test('P7 captures the watermark before reading: a late earlier-row update is found on the next pass', async () => {
  const f = fixture();
  seedSession(f.host, 's');
  seedMessage(f.host, 's', 1, 'user', { text: 'BEFORE_CAPTURED_UPDATE' }, 'u');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',1); INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  const saved: number[] = [], query = f.db.query.bind(f.db);
  f.db.query = ((sql: string) => {
    const statement = query(sql);
    if (!sql.includes('INSERT INTO project_meta')) return statement;
    return new Proxy(statement, { get(t, p) {
      if (p === 'run') return (...args: any[]) => {
        if (args[0] === 'session_v2_cursor:s') {
          const c = JSON.parse(args[1]);
          if (c.signature) saved.push(c.revision.event);
        }
        return (t.run as any)(...args);
      };
      const v = Reflect.get(t, p); return typeof v === 'function' ? v.bind(t) : v;
    } });
  }) as typeof f.db.query;
  let changed = false;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host, { onSlice: () => {
    if (changed) return;
    changed = true;
    f.host.query('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify({ text: 'AFTER_CAPTURED_UPDATE' }), 'u');
    f.host.exec("INSERT INTO _acf_message_update VALUES ('u','s',2); UPDATE event_sequence SET seq=2 WHERE aggregate_id='s'");
    runner.changed('s'); // Same notification as Core's committed public event; SQL remains the source.
  } });
  runner.start('startup'); await runner.whenIdle(); f.db.query = query as typeof f.db.query;
  expect(changed).toBe(true);
  expect(saved[0]).toBe(1); // Advancing this to the end revision (2) loses the earlier-row update.
  expect((await searchIndexedSessions(f.state, f.host, { query: 'AFTER_CAPTURED_UPDATE' })).results).toHaveLength(1);
  expect((await searchIndexedSessions(f.state, f.host, { query: 'BEFORE_CAPTURED_UPDATE' })).results).toHaveLength(0);
});

test('P7 public handover event is an indexing trigger; token updates remain noise', async () => {
  const f = fixture(), indexed: string[] = [];
  const context = {
    location: { directory: f.state.projectPath },
    event: { subscribe: async function* () {} },
  } as unknown as Context;
  const events = registerEvents(context, f.activation, {
    history: { markStale() {}, noteRefresh() {} }, manager: {} as any,
    created() {}, async refresh() {}, index: id => indexed.push(id),
  });
  for (const type of ['session.context.handover', 'session.text.delta'])
    await events.handle({ type, data: { sessionID: 's' }, location: { directory: f.state.projectPath } });
  await events.done;
  expect(indexed).toEqual(['s']);
});

test('P7 checks one reset at session end and keeps it withheld through the queued full pass', async () => {
  const f = fixture(); seedSession(f.host, 's');
  for (const [i, text] of ['REMOVED_PREFIX', 'KEEP_SUFFIX'].entries())
    seedMessage(f.host, 's', i + 1, 'user', { text }, 'u' + i);
  f.host.exec("INSERT INTO event_sequence VALUES ('s',2); INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  let armed = false, changed = false, sawWithheld = false;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host, { onSlice: () => {
    if (!armed || changed) return;
    changed = true;
    f.host.query('UPDATE session_message SET data=? WHERE id=?').run(
      JSON.stringify({ text: 'REMOVED_PREFIX', metadata: { acf: { copyOf: 'prior' } } }), 'u0');
    f.host.exec("INSERT INTO _acf_message_update VALUES ('u0','s',4); UPDATE event_sequence SET seq=4 WHERE aggregate_id='s'");
    runner.changed('s');
  } });
  runner.start('startup'); await runner.whenIdle();
  const page = IndexSource.prototype.page;
  IndexSource.prototype.page = function (...args) {
    if (armed && args[1] === -1)
      sawWithheld ||= indexProgress(f.db)?.excluded?.s === 'native projection reset; retry';
    return page.apply(this, args);
  };
  try {
    seedMessage(f.host, 's', 3, 'user', { text: 'LATE_TAIL' }, 'u2');
    f.host.exec("UPDATE event_sequence SET seq=3 WHERE aggregate_id='s'");
    armed = true; runner.changed('s'); await runner.whenIdle();
  } finally { IndexSource.prototype.page = page; }
  expect(changed).toBe(true); expect(sawWithheld).toBe(true);
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {} });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'KEEP_SUFFIX' })).results[0]).toMatchObject({ message_index: 0 });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'LATE_TAIL' })).results[0]).toMatchObject({ message_index: 1 });
});

test('P7 absence retirement rechecks custody after each yield; a newer producer wins', async () => {
  const f = fixture(); seedSession(f.host, 's');
  for (let i = 0; i < 3; i++) {
    seedMessage(f.host, 's', i + 1, 'assistant', assistant('ORIGINAL_' + i), 'a' + i);
    f.old('s', i, 'ORIGINAL_' + i);
  }
  let armed = false, replaced = false;
  const replacementSource = directoryKey(join(f.root, 'other-store.db'))!;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host, { slice: { budgetMs: 0, sleep: async () => {
    if (armed && !replaced && indexProgress(f.db)?.absent_session_chunks === 1) {
      replaced = true;
      indexNormalizedSessionMessage({ samsDb: f.db, sessionId: 's', messageIndex: 10, role: 'user',
        fullText: 'NEWER_PRODUCER', embeddingProvider: null, vecAvailable: true, mode: 'insert-ignore' });
      retagSessionSource(f.db, 's', replacementSource);
    }
    await Bun.sleep(0);
  } } });
  runner.start('startup'); await runner.whenIdle();
  f.host.exec("DELETE FROM session_message WHERE session_id='s'; DELETE FROM session_v2 WHERE id='s'");
  armed = true; runner.changed('s'); await runner.whenIdle();
  expect(replaced).toBe(true);
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', absent_session_chunks: 1,
    excluded: { s: expect.stringContaining('custody changed') } });
  expect(f.db.query('SELECT source_key FROM session_index_directories WHERE session_id=?').get('s')).toEqual({ source_key: replacementSource });
  expect(f.db.query('SELECT content FROM session_content_fts WHERE content=?').all('NEWER_PRODUCER')).toHaveLength(1);
  expect(f.db.query('SELECT count(*) n FROM session_message_embeddings WHERE session_id=?').get('s')).toEqual({ n: 3 });
  runner.changed('s');await runner.whenIdle();
  expect(indexProgress(f.db)?.excluded?.s).toBe('absence is not established in the producing/imported store');
  expect(f.db.query('SELECT count(*) n FROM session_message_embeddings WHERE session_id=?').get('s')).toEqual({ n: 3 });
});

test('P7 retirement counts represent committed removals, not a rolled-back transaction', async () => {
  const f = fixture(); seedSession(f.host, 's');
  seedMessage(f.host, 's', 1, 'assistant', assistant('KEEP'), 'a');
  f.old('s', 4, 'KEEP'); const retired = f.old('s', 5, 'DROP')[0];
  const exec = f.db.exec.bind(f.db); let injected = false;
  f.db.exec = ((sql: string) => {
    if (!injected && sql === 'COMMIT' && indexProgress(f.db)?.retired_chunks === 1) {
      injected = true; throw new Error('synthetic precommit failure');
    }
    return exec(sql);
  }) as typeof f.db.exec;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle(); f.db.exec = exec as typeof f.db.exec;
  expect(injected).toBe(true);
  expect(f.db.query('SELECT 1 FROM session_message_embeddings WHERE id=?').get(retired)).not.toBeNull();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', retired_chunks: 0, no_readable_text_match: 0,
    excluded: { s: expect.stringContaining('synthetic precommit failure') } });
  runner.start('startup'); await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', retired_chunks: 1, no_readable_text_match: 1, excluded: {} });
});

test('P7 a failed withholding publication retains both reasons until a later write succeeds', async () => {
  const f = fixture();
  for (const id of ['a', 'b', 'good']) {
    seedSession(f.host, id); f.old(id, 4, 'RETAINED_' + id);
    seedMessage(f.host, id, 1, id === 'good' ? 'assistant' : 'user',
      id === 'good' ? assistant('GOOD') : { text: 42 }, id + '-message');
  }
  const query = f.db.query.bind(f.db); let injected = false;
  f.db.query = ((sql: string) => {
    const statement = query(sql);
    if (!sql.includes('INSERT INTO project_meta')) return statement;
    return new Proxy(statement, { get(t, p) {
      if (p === 'run') return (...args: any[]) => {
        if (!injected && args[0] === P7_KEY) {
          const value = JSON.parse(args[1]);
          if (value.excluded?.a && !value.excluded?.b) {
            injected = true; throw new Error('synthetic publication failure');
          }
        }
        return (t.run as any)(...args);
      };
      const value = Reflect.get(t, p); return typeof value === 'function' ? value.bind(t) : value;
    } });
  }) as typeof f.db.query;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle(); f.db.query = query as typeof f.db.query;
  expect(injected).toBe(true);
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {
    a: 'Error: session text unavailable: a-message', b: 'Error: session text unavailable: b-message',
  } });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'GOOD' })).results).toHaveLength(1);
});

for (const [oldPosition, append] of [[0, false], [4, false], [0, true]] as const)
test('P7 new admission nudges a warm drain for complete rows missing 8B at ' + oldPosition + (append ? ' plus a new row' : ''), async () => {
  const f = fixture(); seedSession(f.host, 's');
  seedMessage(f.host, 's', 1, 'assistant', assistant('MISSING_ACTIVE_VECTOR'), 'a');
  if (append) seedMessage(f.host, 's', 2, 'assistant', assistant('ALSO_NEW_TEXT'), 'b');
  const id = f.old('s', oldPosition, 'MISSING_ACTIVE_VECTOR')[0];
  f.db.query(`DELETE FROM ${f.family.lead} WHERE rowid=?`).run(id);
  f.db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(f.family.lead, id);
  f.db.query('UPDATE session_index_directories SET directory_key=NULL WHERE session_id=?').run('s');
  const provider = fake8b(), nomic = new ProvenanceMockEmbeddingProvider();
  f.state.backgroundEmbeddingProvider = nomic;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  const nudges: Promise<unknown>[] = [];
  const runtime = createEmbeddingRecoveryRuntime({ db: f.db, dbPath: f.state.dbPath, owner: f.activation.owner,
    provider: nomic, vecAvailable: true, signal: f.activation.abort.signal, watcher: () => null,
    sessionRunner: runner, spaceResolver: resolverFor(provider),
    runOwned: (kind, work) => f.activation.run(kind, work), schedule: f.activation.schedule.bind(f.activation) });
  // Observe work discovery, not the existing scheduler: deliver its post-commit callback deterministically.
  runtime.nudge = () => { nudges.push(runtime.resume('nudge')); };
  const unbind = bindEmbeddingRecovery(f.db, runtime);
  f.activation.own('warm-admission-recovery', () => { runtime.dispose(); unbind(); });
  await runtime.resume('startup'); await runtime.whenIdle(); // Full zero count while the old rows are not yet admitted own.
  expect(provider.calls.flat()).toHaveLength(0);
  runner.start('startup'); await runner.whenIdle();
  await Promise.all(nudges); await runtime.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {} });
  expect(f.db.query('SELECT id,message_index FROM session_message_embeddings WHERE session_id=? AND message_index=0').all('s'))
    .toEqual([{ id, message_index: 0 }]);
  expect(nudges.length).toBeGreaterThan(0);
  const nudged = provider.calls.flat().length;
  await runtime.resume('maintenance'); await runtime.whenIdle(); // Positive control: the same existing drain can fill it.
  expect(provider.calls.flat()).toHaveLength(append ? 2 : 1); // Never blanket refill an already-current vector.
  expect(nudged).toBe(append ? 2 : 1); // An extra explicit full resume must not be what made the new admission visible.
});

test('P7 same-activation retry hands off retained vector work after an earlier sink already committed new custody', async () => {
  const f = fixture(); seedSession(f.host, 's');
  for (const [i, text] of ['RETRY_MISSING_ACTIVE', 'RETRY_SECOND_RETAINED', 'RETRY_NEW_TEXT'].entries())
    seedMessage(f.host, 's', i + 1, 'assistant', assistant(text), 'a' + i);
  const missing = f.old('s', 0, 'RETRY_MISSING_ACTIVE')[0];
  const second = f.old('s', 1, 'RETRY_SECOND_RETAINED')[0];
  f.db.query(`DELETE FROM ${f.family.lead} WHERE rowid=?`).run(missing);
  f.db.query('DELETE FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').run(f.family.lead, missing);
  f.db.query('UPDATE session_index_directories SET directory_key=NULL WHERE session_id=?').run('s');
  const provider = fake8b(), nomic = new ProvenanceMockEmbeddingProvider();
  f.state.backgroundEmbeddingProvider = nomic;
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  const nudges: Promise<unknown>[] = [];
  const runtime = createEmbeddingRecoveryRuntime({ db: f.db, dbPath: f.state.dbPath, owner: f.activation.owner,
    provider: nomic, vecAvailable: true, signal: f.activation.abort.signal, watcher: () => null,
    sessionRunner: runner, spaceResolver: resolverFor(provider),
    runOwned: (kind, work) => f.activation.run(kind, work), schedule: f.activation.schedule.bind(f.activation) });
  runtime.nudge = () => { nudges.push(runtime.resume('nudge')); };
  const unbind = bindEmbeddingRecovery(f.db, runtime);
  f.activation.own('retry-admission-recovery', () => { runtime.dispose(); unbind(); });
  await runtime.resume('startup'); await runtime.whenIdle();
  expect(provider.calls.flat()).toHaveLength(0); // Tracker is warm while these rows are still non-own.
  expect(f.db.query('SELECT count(*) n FROM ' + f.family.lead).get()).toEqual({ n: 0 });
  // The actual post-warm state has no active vectors: two retained rows plus the later new text are owed.
  const query = f.db.query.bind(f.db); let injected = false;
  f.db.query = ((sql: string) => {
    const statement = query(sql);
    if (!sql.includes('INSERT INTO project_meta')) return statement;
    return new Proxy(statement, { get(t, p) {
      if (p === 'run') return (...args: any[]) => {
        if (!injected && args[0] === 'session_v2_cursor:s' && JSON.parse(args[1]).signature) {
          injected = true; throw new Error('synthetic final cursor failure after text custody');
        }
        return (t.run as any)(...args);
      };
      const value = Reflect.get(t, p); return typeof value === 'function' ? value.bind(t) : value;
    } });
  }) as typeof f.db.query;
  runner.start('startup'); await runner.whenIdle();
  f.db.query = query as typeof f.db.query;
  await Promise.all(nudges); await runtime.whenIdle();
  expect(injected).toBe(true);
  expect(f.db.query<{ directory_key: string | null }, []>("SELECT directory_key FROM session_index_directories WHERE session_id='s'").get()!.directory_key).not.toBeNull();
  expect(f.db.query("SELECT 1 FROM session_content_fts WHERE content='RETRY_NEW_TEXT'").get()).not.toBeNull();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: { s: expect.stringContaining('synthetic final cursor failure') } });
  runner.start('startup'); await runner.whenIdle(); // SAME runner/activation, now already certified by the first sink.
  await Promise.all(nudges); await runtime.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {} });
  expect(f.db.query('SELECT id,message_index FROM session_message_embeddings WHERE id IN (?,?) ORDER BY id').all(missing, second))
    .toEqual([{ id: missing, message_index: 0 }, { id: second, message_index: 1 }]);
  const nudged = provider.calls.flat().length;
  await runtime.resume('maintenance'); await runtime.whenIdle(); // Same drain can fill anything discovery missed.
  expect(provider.calls.flat()).toHaveLength(3);
  expect(new Set(provider.calls.flat())).toEqual(new Set(['RETRY_MISSING_ACTIVE', 'RETRY_SECOND_RETAINED', 'RETRY_NEW_TEXT']));
  expect(nudged).toBe(3); // Maintenance must add nothing; retry itself hands work to the existing nudge path.
});

for(const absent of [true,false])test('P7 retirement reuses S5 row caps and yields after each deletion commit: '+(absent?'absent session':'reconciliation'),async()=>{
  const f=fixture();seedSession(f.host,'s');
  for(let i=0;i<200;i++){
    const text='RETIRE_BOUND_'+i;seedMessage(f.host,'s',i+1,'assistant',assistant(text),'a'+i);f.old('s',i,text);
  }
  f.host.exec("INSERT INTO event_sequence VALUES ('s',250);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  let armed=false,before=0,seen=0;
  const batches:number[]=[],yielded:number[]=[],exec=f.db.exec.bind(f.db);
  const count=()=>f.db.query<{n:number},[]>('SELECT count(*) n FROM session_message_embeddings').get()!.n;
  f.db.exec=((sql:string)=>{
    if(armed&&sql==='BEGIN IMMEDIATE')before=count();
    const out=exec(sql);
    if(armed&&sql==='COMMIT'){const removed=before-count();if(removed>0)batches.push(removed);}
    return out;
  }) as typeof f.db.exec;
  cleanups.push(async()=>{f.db.exec=exec as typeof f.db.exec;});
  const runner=createSessionIndexer(f.state,f.activation,()=>f.host,{slice:{budgetMs:1_000_000_000,sleep:async()=>{
    if(armed&&seen<batches.length){seen=batches.length;yielded.push(seen);}
    await Bun.sleep(0);
  }}});
  runner.start('startup');await runner.whenIdle();expect(count()).toBe(200);
  if(absent)f.host.exec("DELETE FROM session_message WHERE session_id='s';DELETE FROM session_v2 WHERE id='s'");
  else{
    f.host.exec("DELETE FROM session_message WHERE session_id='s';UPDATE _acf_session_history SET removed_seq=251 WHERE session_id='s';UPDATE event_sequence SET seq=251 WHERE aggregate_id='s'");
    seedMessage(f.host,'s',251,'user',{text:'RETIRE_SURVIVOR'},'new');
  }
  armed=true;runner.changed('s');await runner.whenIdle();armed=false;
  expect(indexProgress(f.db)).toMatchObject({state:'reconciled',excluded:{}});
  expect(batches.reduce((sum,n)=>sum+n,0)).toBe(200);
  expect(Math.max(...batches)).toBeLessThanOrEqual(16);
  expect(yielded).toEqual(batches.map((_,i)=>i+1));
  expect(count()).toBe(absent?0:1);
  expect(indexProgress(f.db)![absent?'absent_session_chunks':'retired_chunks']).toBe(200);
  if(absent){
    expect(f.db.query('SELECT value FROM project_meta WHERE key=?').get('session_v2_cursor:s')).toBeNull();
    seedSession(f.host,'s');seedMessage(f.host,'s',300,'user',{text:'RECREATED_AFTER_ABSENCE'},'recreated');
    f.host.exec("UPDATE _acf_session_history SET generation='recreated' WHERE session_id='s';UPDATE event_sequence SET seq=300 WHERE aggregate_id='s'");
    runner.changed('s');await runner.whenIdle();
    expect((await searchIndexedSessions(f.state,f.host,{query:'RECREATED_AFTER_ABSENCE'})).results[0]).toMatchObject({message_index:0});
  }
});

test('P7 a normal live delta drains without rewriting unchanged home progress', async () => {
  const f = fixture(); seedSession(f.host, 's');
  seedMessage(f.host, 's', 1, 'user', { text: 'LIVE_BASE' }, 'u'); f.old('s', 0, 'LIVE_BASE', 'user');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',10);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  const runner = createSessionIndexer(f.state, f.activation, () => f.host);
  runner.start('startup'); await runner.whenIdle();
  const query = f.db.query.bind(f.db); let homeWrites = 0, cursorWrites = 0;
  f.db.query = ((sql: string) => {
    const statement = query(sql);
    if (!sql.includes('INSERT INTO project_meta')) return statement;
    return new Proxy(statement, { get(t, p) {
      if (p === 'run') return (...args: any[]) => {
        if (args[0] === P7_KEY) homeWrites++;
        if (args[0] === 'session_v2_cursor:s') cursorWrites++;
        return (t.run as any)(...args);
      };
      const value = Reflect.get(t, p); return typeof value === 'function' ? value.bind(t) : value;
    } });
  }) as typeof f.db.query;
  cleanups.push(async () => { f.db.query = query as typeof f.db.query; });
  seedMessage(f.host, 's', 11, 'user', { text: 'LIVE_APPEND' }, 'later');
  f.host.exec("UPDATE event_sequence SET seq=11 WHERE aggregate_id='s'");
  runner.changed('s'); await runner.whenIdle();
  expect(homeWrites).toBe(0); expect(cursorWrites).toBeGreaterThan(0);
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {} });
  expect((await searchIndexedSessions(f.state, f.host, { query: 'LIVE_APPEND' })).results[0]).toMatchObject({ message_index: 1 });
});

for (const interrupted of ['reconcile-retirement', 'reset-before-adoption']) test('P7 interrupted imported retirement retains its producing-store era: ' + interrupted, async () => {
  const f = fixture();
  f.host.exec(`INSERT INTO kv VALUES ('migration.v1-v2','{"phase":"completed"}');`);
  seedSession(f.host, 's'); seedMessage(f.host, 's', 1, 'assistant', assistant('RETAINED_EXACT'), 'a');
  f.old('s', 0, 'RETAINED_EXACT'); // Exact stable row: no sink takes custody before retirement.
  if (interrupted !== 'reset-before-adoption')
    for (let i = 0; i < 33; i++) f.old('s', i + 1, 'INTERRUPTED_RETIRE_' + i);
  let aborted = false;
  const page = IndexSource.prototype.page;
  if (interrupted === 'reset-before-adoption') {
    f.host.exec("INSERT INTO event_sequence VALUES ('s',1);INSERT INTO _acf_session_history VALUES ('s','life',-1)");
    let reset = false;
    IndexSource.prototype.page = function (...args) {
      const out = page.apply(this, args);
      if (args[0] === 's' && args[1] === -1) {
        if (!reset) {
          reset = true;
          f.host.query('UPDATE session_message SET data=? WHERE id=?').run(
            JSON.stringify({ ...assistant('RETAINED_EXACT'), metadata: { acf: { copyOf: 'prior' } } }), 'a');
          f.host.exec("INSERT INTO _acf_message_update VALUES ('a','s',2);UPDATE event_sequence SET seq=2 WHERE aggregate_id='s'");
        } else { aborted = true; f.activation.abort.abort(); }
      }
      return out;
    };
    cleanups.push(async () => { IndexSource.prototype.page = page; });
  }
  const runner = createSessionIndexer(f.state, f.activation, () => f.host, { slice: {
    budgetMs: 1_000_000_000,
    sleep: async () => {
      const p = indexProgress(f.db);
      if (!aborted && (p?.retired_chunks ?? 0) + (p?.absent_session_chunks ?? 0) > 0) {
        aborted = true; f.activation.abort.abort();
      }
      await Bun.sleep(0);
    },
  } });
  runner.start('startup'); await runner.whenIdle();
  IndexSource.prototype.page = page;
  expect(aborted).toBe(true);
  const left = f.db.query<{ n: number }, []>('SELECT count(*) n FROM session_message_embeddings').get()!.n;
  expect(left).toBeGreaterThan(0);
  if (interrupted === 'reset-before-adoption') expect(left).toBe(1);
  else expect(left).toBeLessThan(34);
  expect(f.db.query('SELECT source_key FROM session_index_directories WHERE session_id=?').get('s'))
    .toEqual({ source_key: directoryKey(join(f.root, 'v1.db')) });
  await f.activation.cleanup();
  f.host.exec("DELETE FROM session_message WHERE session_id='s';DELETE FROM session_v2 WHERE id='s'");
  const next = new Activation(f.root);
  cleanups.push(async () => { await next.cleanup(); });
  const resumed = createSessionIndexer(f.state, next, () => f.host);
  resumed.start('startup'); await resumed.whenIdle();
  expect(f.db.query('SELECT count(*) n FROM session_message_embeddings').get()).toEqual({ n: left });
  expect(f.db.query('SELECT 1 FROM session_index_directories WHERE session_id=?').get('s')).not.toBeNull();
  const progress = indexProgress(f.db)!;
  expect(progress).toMatchObject({ state: 'reconciled', absent_session_chunks:0,
    excluded: {s:'absence is not established in the producing/imported store'} });
});

test('CP-108 purge: a session excluded by the dropped legacy table recovers at the next startup pass, with no manual step', async () => {
  const f = fixture(); seedSession(f.host, 's');
  seedMessage(f.host, 's', 1, 'user', { text: 'QUESTION' }, 'u'); seedMessage(f.host, 's', 2, 'assistant', assistant('ANSWER'), 'a');
  f.host.exec("INSERT INTO event_sequence VALUES ('s',2); INSERT INTO _acf_session_history VALUES ('s','life',-1)");
  f.old('s', 0, 'QUESTION', 'user'); f.old('s', 1, 'ANSWER');
  const runner = createSessionIndexer(f.state, f.activation, () => f.host); runner.start('startup'); await runner.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled', excluded: {} });
  // Finalisation retires nomic's space: the retained nomic sessions family is purged.
  const nomicId = f.db.query<{ space_id: string }, []>("SELECT space_id FROM vector_table_spaces WHERE vec_table='vec_session_messages'").get()!.space_id;
  reconcileVectorConsumers(f.db, { backstopFederation: { kind: 'none' }, selection: { gpuSpace: Q.spaceId, retiredSpaces: [nomicId] },
    mode: 'gpu', canServe: () => true, vecLoaded: true });
  expect(f.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vec_session_messages'").get()).toBeNull();
  // A window on the defective build then excluded the session, exactly as live project_meta records it (2026-11-16) ...
  const progress = indexProgress(f.db)!;
  progress.excluded = { s: 'SQLiteError: no such table: vec_session_messages' };
  f.db.query('UPDATE project_meta SET value=? WHERE key=?').run(JSON.stringify(progress), P7_KEY);
  // ... and a message arrived while it was excluded.
  seedMessage(f.host, 's', 3, 'user', { text: 'AFTERPURGE' }, 'late'); f.host.exec("UPDATE event_sequence SET seq=3 WHERE aggregate_id='s'");
  // The fixed build's next activation runs its ordinary startup pass (server.ts schedules start('startup')).
  const next = new Activation(f.root + '#fixed'); cleanups.push(next.cleanup);
  const fixed = createSessionIndexer(f.state, next, () => f.host); fixed.start('startup'); await fixed.whenIdle();
  expect(indexProgress(f.db)).toMatchObject({ state: 'reconciled' });
  expect(indexProgress(f.db)!.excluded).toEqual({}); // toMatchObject's {} would match any exclusion
  expect((await searchIndexedSessions(f.state, f.host, { query: 'AFTERPURGE' })).results[0]?.message_index).toBe(2);
  expect(f.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vec_session_messages'").get()).toBeNull();
});
