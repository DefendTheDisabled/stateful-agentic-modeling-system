import { expect, test as bunTest } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sessionRead } from '../../../src/session/session-access.js';
import { publicProjection, listSessions } from '../../../src/host/v2/session-tools.js';
import { samsNotice } from '../../../src/host/v2/normalize.js';
import { v2Database, seedMessage, seedSession, listScope } from './fixtures/v2-db.js';
import { startWorld, text } from './p3-start-fixtures.js';
import { HOST_BUILTIN_IDS } from '../../../src/host/v2/roster.js';
import { opencodeCore, skipWithout } from '../../fixtures/external-material.js';

const CORE=opencodeCore();
const test=bunTest.skipIf(skipWithout(CORE,import.meta.path,'real-Core tests'));
const core=CORE.root ?? '';
const load=(name:string)=>import(pathToFileURL(Bun.resolveSync(name,join(core,'packages/core/test/plugin'))).href);
const id=(n:number)=>`msg_${(0x0198a1000000+n).toString(16).padStart(12,'0')}KqZpLm3VxN2tRb`;
const model={providerID:'fixture',id:'fake'};
async function decoder(){
  const [{Schema},{SessionHistory},{SessionMessage}]=await Promise.all([load('effect'),load('@opencode/core/session/history'),load('@opencode/core/session/message')]);
  const encode=Schema.encodeSync(SessionMessage.Info);
  return (type:string,id:string,data:unknown)=>encode(SessionHistory.decodeMessageRowSync({id,type,data,session_id:'ses_legacy',seq:0,time_created:1}));
}

test('P4-T3 v1 fixture comparison settles summary raw text, empty rows and non-text step records; real migration and S9 upgrades',async()=>{
  const {transformSession}=await import(pathToFileURL(join(core,'packages/core/src/database/v1-migration.bun.ts')).href);
  const upgrade=await decoder(),db=new Database(':memory:');
  db.exec('CREATE TABLE message(id TEXT,session_id TEXT,data TEXT,time_created INTEGER);CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT,time_created INTEGER)');
  const messages:any[]=[],parts:any[]=[];
  const add=(n:number,info:any,values:any[])=>{
    const msg={id:id(n),session_id:'ses_legacy',data:JSON.stringify(info),time_created:n*1000,time_updated:n*1000};messages.push(msg);
    db.query('INSERT INTO message VALUES (?,?,?,?)').run(msg.id,msg.session_id,msg.data,msg.time_created);
    for(const [i,data]of values.entries()){
      const p={id:`prt_${n}_${i}`,message_id:msg.id,session_id:'ses_legacy',data:JSON.stringify(data),time_created:n*1000,time_updated:n*1000};parts.push(p);
      db.query('INSERT INTO part VALUES (?,?,?,?,?)').run(p.id,p.message_id,p.session_id,p.data,p.time_created);
    }
  };
  const user=(n:number,extra={})=>({role:'user',agent:'build',time:{created:n*1000},model:{providerID:'fixture',modelID:'fake'},...extra});
  const assistant=(n:number,parent:number,extra={})=>({role:'assistant',agent:'build',mode:'build',parentID:id(parent),providerID:'fixture',modelID:'fake',
    path:{cwd:'C:/repository',root:'C:/repository'},time:{created:n*1000,completed:n*1000+1},cost:0,tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}},...extra});
  add(1,user(1),[{type:'text',text:'Before summary'}]);
  add(2,assistant(2,1,{finish:'tool-calls'}),[{type:'step-start'},{type:'reasoning',text:'not public'}, {type:'step-finish',reason:'tool-calls',cost:0,tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}}}]);
  add(3,user(3),[{type:'compaction',auto:false}]);
  add(4,assistant(4,3,{summary:true,agent:'compaction',mode:'compaction',finish:'stop'}),[{type:'text',text:''},{type:'text',text:'Raw summary\nSecond line'}]);
  const result=transformSession({session:{id:'ses_legacy',revert:null,agent:null,model:null},messages,parts});
  const rows=result.messages.map((r:any)=>upgrade(r.type,r.id,r.data));
  const old=sessionRead(db,{session_id:'ses_legacy',limit:99}),projected=publicProjection(rows);
  expect(old.map(r=>r.content)).toEqual(['Before summary','','','Raw summary\nSecond line']);
  expect(projected.map(r=>r.content)).toEqual(['Before summary','','Raw summary\nSecond line']);
  expect(projected.at(-1)).toMatchObject({role:'assistant',agent:'compaction',content:old.at(-1)!.content});
  expect(rows.map((r:any)=>r.type)).toEqual(['user','assistant','compaction']); // steps are assistant parts, not rows
  expect(projected.some(r=>r.content.includes('conversation-checkpoint'))).toBe(false);
  db.close();
});

test('P4-T3 previous-v2 actual old encodings upgrade at S9; listing counts compaction rows that are not public',async()=>{
  const upgrade=await decoder(),db=v2Database();seedSession(db,'ses_previous');
  const inputs=[
    {type:'assistant',data:{agent:'build',model,providerState:{step:1},time:{created:1000},content:[{type:'text',text:'',state:{}},{type:'text',text:'Old answer',state:{signature:'text'}}]}},
    {type:'compaction',data:{status:'completed',reason:'manual',summary:'Old summary',recent:'kept text',providerState:{provider:{x:1}},time:{created:2000}}},
    {type:'compaction',data:{status:'completed',reason:'manual',summary:'',model,providerContext:{messages:[]},time:{created:3000}}},
  ];
  try{
    const rows=inputs.map((r,i)=>{seedMessage(db,'ses_previous',i+1,r.type,r.data,id(i+50));return upgrade(r.type,id(i+50),r.data);});
    expect(rows[0].native).toEqual({step:1});expect(rows[0].content[1].native).toEqual({signature:'text'});
    expect(rows[1].metadata.recent).toBe('kept text');expect(rows[2].native.messages).toEqual([]);
    expect(publicProjection(rows).map(r=>r.content)).toEqual(['Old answer','Old summary']);
    expect(listSessions(db,{},listScope(),new Map())[0]).toMatchObject({message_count:3,agents:['compaction']});
    const fresh=[...rows,{id:id(53),type:'compaction',status:'running',reason:'auto',summary:'',time:{created:4}},
      {id:id(54),type:'compaction',status:'failed',reason:'auto',error:{type:'unknown',message:'failed'},time:{created:5}}];
    expect(publicProjection(fresh).length).toBe(2);
  }finally{db.close();}
});

test('P4-T3 cutover characterization: migrated current v1 start is recognized but lacks current session-ID facts',async()=>{
  const upgrade=await decoder(),f=await startWorld();
  try{
    await f.admit();await f.prepare();
    const key=(f.starts()[0].message.metadata!.stored_notice as {key:string}).key;
    const migrated=upgrade('synthetic',id(90),{text:'<sams:state>Existing v1 full state</sams:state>',
      metadata:{stored_notice:{producer:'sams',key,kind:'context'}},time:{created:1}});
    expect(samsNotice(migrated)).toMatchObject({key,kind:'context'});
    expect(publicProjection([migrated])[0]).toMatchObject({role:'user',content:migrated.text});
    f.host.messageRows.set('ses_root',[{seq:0,message:migrated},{seq:1,message:{id:id(91),type:'user',text:'Continue',time:{created:2}}}]);
    const request=await f.prepare();
    expect(request.tail).toEqual([]);expect(f.host.waiting.get('ses_root')??[]).toHaveLength(0);
    expect(text(request.messages)).not.toContain('Your session ID:');
    expect(text(request.system)).not.toContain('Your session ID:');
    // Characterizes the P3/cutover gap, not a P4 fix or real-data incidence claim.
  }finally{await f.close();}
});

test('P4-T6 host built-in membership drift is checked against pinned Core source, not a duplicate expectation',async()=>{
  const native=await Bun.file(join(core,'packages/core/src/plugin/agent.ts')).text();
  const schema=await Bun.file(join(core,'packages/core/src/agent.ts')).text();
  expect(schema).toContain('defaultID = ID.make("build")');
  expect(['build',...native.matchAll(/editor\.update\(Agent\.ID\.make\("([^"]+)"\)/g)].map((v:any)=>Array.isArray(v)?v[1]:v))
    .toEqual([...HOST_BUILTIN_IDS]);
});
