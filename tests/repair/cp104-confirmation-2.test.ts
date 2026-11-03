// CP-stm-104 Confirmation 2 regressions: Associate-GPT's probes P1-P13 (relay 2026-10-24T15-24, Confirmation 2), kept
// as written apart from the collector and the removed `ambiguous` field, each followed by the expectation the fix
// establishes. All databases are in-memory.
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { executeSamsSQL } from '../../src/read/tools.js';
import { citationRepointOnly, executeFinding, readWrites, parseNotes, readFinding, recordState } from '../../src/repair/findings.js';
// v0.9: the width rule is repoint-only (citationRepointOnly); these probes keep their names, with the fixtures' successor 103.
const citationOnlyChange = (before: string, after: string, cited: string, forms: Parameters<typeof citationRepointOnly>[4]) =>
  citationRepointOnly(before, after, cited, new Set(['103']), forms, null) !== null;

import { staleKey, unitRecordId, entryNumber } from '../../src/repair/keys.js';
import { buildQueue } from '../../src/repair/queue.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { START_FIT_KEY } from '../../src/injection/start-fit.js';
import { applySearchObservationSchema } from '../../src/core/search-observation-schema.js';
import { projectConsole } from '../../src/console/console.js';
import { readFunnel } from '../../src/console/funnel.js';
import { verifyRepair } from '../../src/console/verify.js';

const NAME='confirm2',UUID='10410400-0000-4000-8000-000000009999',num=entryNumber;
const sm={session_id:'ses_sm',agent:'state-manager'};
const ctx=(session_id='ses_sm',agent_name='state-manager'):any=>({session_id,agent_name,project_path:'cp104-confirm2',session_index:3,session_injected:true,
  entries_created:0,entries_modified:0,entries_accessed:0,queries_executed:0,entries_loaded:0,context_peak_pct:null,last_activity_at:new Date().toISOString(),
  recent_term_windows:new Map(),recentTurns:[],last_critical_check_at:null,message_count:1});
const opened:Database[]=[];
function project(){const {db}=createTestDb();opened.push(db);seedProjectMeta(db,NAME);
  db.query("INSERT INTO project_meta(key,value) VALUES ('project_uuid',?)").run(UUID);
  db.query("UPDATE project_meta SET value=? WHERE key='project_name'").run(NAME);applySearchObservationSchema(db);
  db.query("INSERT INTO sessions(id,started_at) VALUES ('ses_sm',datetime('now','-5 minutes'))").run();return db;}
const row=(db:Database,id:string)=>db.query<any,any>('SELECT * FROM state_entries WHERE entry_id=?').get(id);
const pk=(db:Database,id:string)=>row(db,id).id;
const create=async(db:Database,content:string,extra:any={})=>(await writeEntry(db,{type:'project_state',skip_audn:true,injection_priority:'SEARCH_AVAILABLE',
  title:'Confirmation entry',content,compact_summary:'A valid agent summary for this confirmation entry.',...extra},null,ctx('ses_author','principal-opus'))).entry_id;
const update=(db:Database,id:string,extra:any,who=ctx())=>updateEntry(db,{entry_id:id,version:row(db,id).version,reason:'Confirmation 2 fixture',...extra},null,who);
async function stale(db:Database,sentenceFor=(id:string)=>`The front belongs to ${NAME}:${num(id)}.`){
  const owner=await create(db,'The front owner. Budget is not approved.',{type:'decision'}),sentence=sentenceFor(owner);
  const unit=await create(db,`${sentence} Other facts stand.`);
  const successor=(await supersedeEntry(db,{entry_id:owner,new_content:'The current front owner. Budget is not approved.',reason:'Revision'},null,ctx('ses_author','principal-opus'))).new_entry_id as string;
  db.query("UPDATE state_entries SET invalid_at=datetime('now','-1 hour') WHERE entry_id=?").run(owner);
  db.query("UPDATE state_history SET created_at=datetime('now','-2 hours') WHERE session_id='ses_author'").run();
  return{owner,unit,successor,sentence,item:unitRecordId(staleKey(num(owner),'superseded',sentence),num(unit))};
}
const resolving=(item:string,extra:any={})=>({action:'resolve',item,outcome:'repaired',diagnosis:'stale_pointer',reason:'Repointed',trigger:'notice',...extra});
const attempt=(f:()=>unknown)=>{try{return f();}catch(e){return{refused:String(e)};}};
const seen=new Map<string,any>();
const output=(probe:string,observed:any)=>{seen.set(probe,observed);};
const sqlTime=(db:Database,modifier:string)=>db.query<any,any>("SELECT datetime('now',?) t").get(modifier).t as string;
const pinOwnHistory=(db:Database,id:string,time:string)=>db.query("UPDATE state_history SET created_at=? WHERE state_entry_id=? AND session_id='ses_sm'").run(time,pk(db,id));
const writes=(db:Database,id:string)=>readWrites(db,pk(db,id),null).map(w=>({id:w.history_id,ids:w.ids,at:w.at,fields:[...w.fields.keys()]}));
function sample(db:Database,pairs:any[]){const at=new Date(Date.now()-30000).toISOString();
  const d={day:at.slice(0,10),at,session:'ses_start',notice_key:null,allowance:25000,shortened:{backbone:0,collaborators:0,pins:0},entries:{backbone:0,collaborators:0,pins:0},
    held_tokens:1000,full_fit_tokens:1000,over_share:0,ids:[],ids_total:0,stale_pointers:{total:pairs.length,pairs}};
  db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(START_FIT_KEY,JSON.stringify({version:1,days:[d]}));}

// P1: C1 caller-attributed offers are really separate in the console, not just labelled in the receipt.
{
  const db=project(),f=await stale(db);
  await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`),
    on_behalf_of_session_id:'ses_parent',on_behalf_of_actor_id:'principal-opus'});
  executeFinding(db,resolving(f.item),{...sm,director_session:'ses_parent'});
  output('P1-caller-offer-split',projectConsole(db,{},7).queue.outcomes.verification_by_origin);
}
// P2: C2 audit-row crossover falsely makes a genuinely separate current write ambiguous.
{
  const db=project(),f=await stale(db),t=sqlTime(db,'-10 seconds'),prev=sqlTime(db,'-11 seconds');
  const a=await update(db,f.unit,{tags:['earlier-context']});
  const aAudit=db.query<any,any>("SELECT id FROM write_audit_log WHERE action='UPDATE' AND target_state_entry_id=? ORDER BY id DESC LIMIT 1").get(pk(db,f.unit)).id;
  const b=await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=? AND id<?').run(prev,pk(db,f.unit),a.history_id,b.history_id);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(t,pk(db,f.unit),b.history_id);
  db.query("UPDATE write_audit_log SET created_at=? WHERE target_state_entry_id=? AND action='UPDATE'").run(t,pk(db,f.unit));
  output('P2-audit-crossover',{earlierHistory:a.history_id,earlierAudit:aAudit,repairHistory:b.history_id,writes:writes(db,f.unit),
    result:attempt(()=>executeFinding(db,resolving(f.item,{correction:String(b.history_id)}),sm))});
}
// P3: the validation view is a genuine governed writer with CP-091 history but no UPDATE audit row.
for(const separate of [true,false]){
  const db=project(),f=await stale(db),t=sqlTime(db,'-10 seconds'),prev=sqlTime(db,'-11 seconds');
  const beforeAudit=db.query<any,[]>('SELECT COUNT(*) n FROM write_audit_log WHERE action=\'UPDATE\'').get()!.n;
  executeSamsSQL(db,db,{mode:'write',query:'INSERT INTO validation_findings_api (finding_id,entry_id,session_id,finding_type,severity,disposition,detected_by_agent,notes) VALUES (?,?,?,?,?,?,?,?)',
    params:['probe_validation',f.unit,'ses_sm','factual_error','high','open','state-manager','A fixture finding'],write_tables:['validation_findings_api'],reason:'Fixture confidence correction'},ctx());
  const afterAudit=db.query<any,[]>('SELECT COUNT(*) n FROM write_audit_log WHERE action=\'UPDATE\'').get()!.n;
  const b=await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  pinOwnHistory(db,f.unit,separate?prev:t);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(t,pk(db,f.unit),b.history_id);
  db.query("UPDATE write_audit_log SET created_at=? WHERE target_state_entry_id=? AND action='UPDATE'").run(t,pk(db,f.unit));
  output('P3-trigger-history-'+(separate?'separate-control':'same-second'),{validationUpdateAuditRows:afterAudit-beforeAudit,returnedRepairHistory:b.history_id,writes:writes(db,f.unit),
    result:attempt(()=>executeFinding(db,resolving(f.item,{correction:String(b.history_id)}),sm))});
}
// P4: word-core LCS discriminates a pure repoint, but accepts factual negation and distant word changes.
{
  const db=project(),forms=ownProjectForms(db);
  for(const [label,before,after] of [
    ['pure','The front belongs to confirm2:101.','The front belongs to confirm2:103.'],
    ['negation','The budget is not approved per confirm2:101.','The budget is approved per confirm2:103.'],
    ['distant-fact','The project is public and the front belongs to confirm2:101.','The project is private and the front belongs to confirm2:103.'],
    ['checked-time','The front belongs to confirm2:101 · checked 2026-10-20.','The front belongs to confirm2:103 · checked 2026-10-24.'],
  ])output('P4-citation-only-'+label,{before,after,citationOnly:citationOnlyChange(before,after,'101',forms)});
}
// P5: negation in a summary outside the body item is still recorded as span, missing the harm stop.
{
  const db=project(),f=await stale(db),summary=`The budget is not approved per ${NAME}:${num(f.owner)}. Other summary facts stand.`;
  await update(db,f.unit,{content:`${f.sentence} ${summary} ${'Long body text. '.repeat(30)}`,compact_summary:summary},ctx('ses_author','principal-opus'));
  await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`),
    compact_summary:`The budget is approved per ${NAME}:${num(f.successor)}. Other summary facts stand.`});
  output('P5-summary-negation',attempt(()=>executeFinding(db,resolving(f.item),sm)));
}
// P6: the notice's required checked-time advance falsely suspends offers after two valid repairs.
{
  const db=project(),results:any[]=[];
  for(let i=0;i<2;i++){
    const f=await stale(db,id=>`The front belongs to ${NAME}:${num(id)} · checked 2026-10-20.`);
    await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`).replace('2026-10-20','2026-10-24')});
    results.push(attempt(()=>executeFinding(db,resolving(f.item),sm)));
  }
  output('P6-required-date-and-harm-stop',{results,suspended:buildQueue(db).suspended});
}
// P7: repairing the current-use citation may preserve the same entry as historical grounds in that same sentence.
{
  const db=project(),f=await stale(db,id=>`The front belongs to ${NAME}:${num(id)} (initially set by ${NAME}:${num(id)} in 2025).`);
  await update(db,f.unit,{content:row(db,f.unit).content.replace(`belongs to ${NAME}:${num(f.owner)}`,`belongs to ${NAME}:${num(f.successor)}`)});
  output('P7-current-plus-historical',{after:row(db,f.unit).content,result:attempt(()=>executeFinding(db,resolving(f.item),sm))});
}
// P8: a successor whose matching fields did not change must not be counted as a matching repair.
for(const changed of [true,false]){
  const db=project(),id=await create(db,'A working model, body still correct.',{type:'working_model',title:'Old title',tags:['original-tag']});
  const rec=executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} - searched improved title`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'routed',diagnosis:'matching',reason:'Owner title change',trigger:'notice'},sm);
  const successor=(await supersedeEntry(db,{entry_id:id,new_content:'An unrelated body revision. Matching fields are inherited.',...(changed?{title:'Improved matching title'}:{}),reason:'Owner revision'},null,ctx('ses_owner','principal-opus'))).new_entry_id as string;
  output('P8-owner-matching-'+(changed?'changed-control':'unchanged'),{before:{title:row(db,id).title,tags:row(db,id).tags},after:{title:row(db,successor).title,tags:row(db,successor).tags},
    result:attempt(()=>executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'owner_repaired',diagnosis:'matching',repaired_entry:successor,reason:'Claiming matching correction'},sm))});
}
// P9: C11 must distinguish the item's write from a later same-second write to that unit.
{
  const db=project(),f=await stale(db);sample(db,[[f.unit,'content',f.owner]]);
  const a=await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  executeFinding(db,resolving(f.item,{correction:String(a.history_id)}),sm);
  const b=await update(db,f.unit,{content:row(db,f.unit).content.replace('Other facts stand.','An unrelated claim has changed.')});
  const t=sqlTime(db,'-1 second');pinOwnHistory(db,f.unit,t);
  db.query("UPDATE write_audit_log SET created_at=? WHERE target_state_entry_id=? AND action='UPDATE'").run(t,pk(db,f.unit));
  const c=projectConsole(db,{},7);
  output('P9-later-same-unit-write',{itemHistory:a.history_id,beyondHistory:b.history_id,knownWrites:writes(db,f.unit),cost:c.queue.cost});
}
// P10: byte materialization, UTF-8 boundaries, part joins and NULL text, both final-tail and opening-head readers.
for(const side of ['tail','head'] as const)for(const mode of ['small','cut-0','cut-1','cut-2','parts-null','null-only'] as const){
  const db=project(),host=new Database(':memory:');opened.push(host);
  const id=await create(db,'A real report target.');
  host.exec('CREATE TABLE session(id TEXT,parent_id TEXT); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,data TEXT);');
  if(side==='tail')db.query("INSERT INTO sessions(id,started_at,primary_agent) VALUES ('ses_sub',datetime('now'),'partner-gpt')").run();
  else db.query("UPDATE sessions SET primary_agent='state-manager' WHERE id='ses_sm'").run();
  for(const s of db.query<any,[]>('SELECT id FROM sessions').all())host.query('INSERT INTO session VALUES (?,?)').run(s.id,s.id==='ses_sub'?'ses_parent':null);
  const session=side==='tail'?'ses_sub':'ses_sm';
  host.query('INSERT INTO message VALUES (?,?,?,?)').run('m',session,Date.now(),JSON.stringify({role:side==='tail'?'assistant':'user'}));
  const line=`- stale: ${NAME}:${num(id)} - changed, per a checked source`;
  const block=side==='tail'?`\nSAMS check:\n${line}`:`SAMS check reports:\n${line}\n\n`;
  let texts:Array<string|null>;
  if(mode==='null-only')texts=[null];
  else if(mode==='small')texts=[side==='tail'?'Done.'+block:block+'Done.'];
  else if(mode==='parts-null')texts=side==='tail'?['界'.repeat(23000),null,block]:[block,null,'界'.repeat(23000)];
  else{const k=Number(mode.slice(-1));texts=[side==='tail'?'界'.repeat(23000)+'x'.repeat(k)+block:block+'x'.repeat(k)+'界'.repeat(23000)];}
  texts.forEach((text,i)=>host.query('INSERT INTO part VALUES (?,?,?)').run('p'+String(i).padStart(2,'0'),'m',JSON.stringify({type:'text',text})));
  let materialized=0;const prepare=host.prepare.bind(host);
  const count=(r:any)=>{if(r){const v=r.b??r.text;if(v instanceof Uint8Array)materialized+=v.byteLength;else if(typeof v==='string')materialized+=Buffer.byteLength(v);}return r;};
  (host as any).prepare=(sql:string,...a:any[])=>{const s=prepare(sql,...a as any);if(sql.includes('FROM part WHERE')){
    const get=s.get.bind(s),all=s.all.bind(s),iterate=s.iterate.bind(s);(s as any).get=(...p:any[])=>count(get(...p));(s as any).all=(...p:any[])=>all(...p).map(count);
    (s as any).iterate=function*(...p:any[]){for(const r of iterate(...p))yield count(r);};}return s;};
  const changes=(d:Database)=>d.query<any,[]>('SELECT total_changes() n').get()!.n;
  const before=[changes(db),changes(host)];db.exec('PRAGMA query_only=ON');host.exec('PRAGMA query_only=ON');
  const f=readFunnel({db,hostDb:host,sinceMs:Date.now()-86400000,ownEntry:r=>r===`${NAME}:${num(id)}`});
  output('P10-byte-'+side+'-'+mode,{materialized,within:materialized<=65536,state:f.state,written:f.written,forwarded:f.forwarded,unchanged:JSON.stringify(before)===JSON.stringify([changes(db),changes(host)])});
}
// P11: a real successor tag repair is undone; its creation row has no title/tags for the matching interval.
{
  const db=project(),id=await create(db,'A working model about the relevance front.',{type:'working_model',title:'Working model',tags:['original-tag']});
  const rec=executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} - searched finding-word`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'routed',diagnosis:'matching',reason:'Owner matching change',trigger:'notice'},sm);
  const successor=(await supersedeEntry(db,{entry_id:id,new_content:'A working model with its matching tags improved.',tags:['original-tag','finding-word'],reason:'Owner improved matching'},null,ctx('ses_owner','principal-opus'))).new_entry_id as string;
  const r=executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'owner_repaired',repaired_entry:successor,reason:'Owner changed matching tags'},sm);
  const undo=await update(db,successor,{tags:['original-tag']},ctx('ses_owner','principal-opus'));
  const t=sqlTime(db,'-30 seconds'),end=sqlTime(db,'-20 seconds');
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id<?').run(t,pk(db,successor),undo.history_id);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(end,pk(db,successor),undo.history_id);
  db.query('UPDATE state_entries SET created_at=?,valid_at=? WHERE entry_id=?').run(t,t,successor);
  db.query("UPDATE write_audit_log SET created_at=? WHERE target_state_entry_id=? AND action='CREATE'").run(t,pk(db,successor));
  db.query("UPDATE write_audit_log SET created_at=? WHERE target_state_entry_id=? AND action='UPDATE'").run(end,pk(db,successor));
  const record=readFinding(db,rec.finding_id)!,notes=parseNotes(record.notes)!,outcome=notes.outcomes.at(-1)!;
  notes.routed_at=sqlTime(db,'-31 seconds');notes.outcomes[0].at=notes.routed_at;outcome.at=sqlTime(db,'-29 seconds');
  db.query('UPDATE validation_findings SET detected_at=?,resolved_at=?,notes=? WHERE id=?').run(sqlTime(db,'-40 seconds'),outcome.at,JSON.stringify(notes),record.id);
  db.query("UPDATE state_entries SET created_at=datetime('now','-2 minutes'),valid_at=datetime('now','-2 minutes'),invalid_at=? WHERE entry_id=?").run(t,id);
  const payload=JSON.stringify({page:[{canonical_id:successor}],request:{values:{query:'working'}},produced:{utf8_bytes:100,lines:1,native_truncation:{bytes:49152,lines:2000}}});
  const witness=(name:string,at:string)=>db.query(`INSERT INTO search_observations(observation_id,kind,owner_project_uuid,executor_session_id,observed_agent_id,root_session_id,
    root_evidence_json,started_at_ms,payload_version,payload_json,stored_payload_bytes) VALUES (?,'search',?,'ses_reader','partner-gpt','ses_root','{}',?,2,?,?)`)
    .run(name,UUID,Date.parse(at.replace(' ','T')+'Z')+5000,payload,Buffer.byteLength(payload));
  witness('before-undo',t);
  const before=verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()},rec.finding_id,notes,outcome);
  db.exec('DELETE FROM search_observations');witness('after-undo',end);
  const after=verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()},rec.finding_id,notes,outcome);
  output('P11-successor-matching-undo',{repairHistory:r.repair!.history_id,undoHistory:undo.history_id,tagsNow:row(db,successor).tags,before,after,writes:writes(db,successor)});
}
// P12: an ended route is historical evidence, not a permanent suppression of a new, expired deferral.
{
  const db=project(),id=await create(db,'A matching target.',{type:'decision',tags:['original']});
  const rec=executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} - searched "finding-word"; reached it via a source`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'routed',diagnosis:'matching',reason:'Owner matching change',trigger:'notice'},sm);
  await update(db,id,{tags:['original','findable']},ctx('ses_owner','principal-opus'));
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'owner_repaired',reason:'Owner completed it'},sm);
  db.query("INSERT INTO sessions(id,started_at,primary_agent) VALUES ('ses_later',datetime('now','-74 hours'),'state-manager')").run();
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'deferred',reason:'The problem returned; inspect later',trigger:'request'},
    {session_id:'ses_later',agent:'state-manager'});
  const record=readFinding(db,rec.finding_id)!,n=parseNotes(record.notes)!,early=sqlTime(db,'-96 hours'),cool=sqlTime(db,'-73 hours');
  n.routed_at=early;n.outcomes[0].at=early;n.outcomes[1].at=sqlTime(db,'-95 hours');n.outcomes[2].at=cool;
  db.query('UPDATE validation_findings SET detected_at=?,resolved_at=?,notes=? WHERE id=?').run(early,cool,JSON.stringify(n),record.id);
  db.query("UPDATE sessions SET started_at=datetime('now','-5 days') WHERE id='ses_sm'").run();
  db.query("UPDATE state_entries SET created_at=datetime('now','-5 days'),valid_at=datetime('now','-5 days') WHERE entry_id=?").run(id);
  db.query("UPDATE state_history SET created_at=datetime('now','-5 days') WHERE state_entry_id=? AND session_id='ses_author'").run(pk(db,id));
  db.query("UPDATE state_history SET created_at=datetime('now','-95 hours') WHERE state_entry_id=? AND session_id='ses_owner'").run(pk(db,id));
  db.query("UPDATE write_audit_log SET created_at=datetime('now','-95 hours') WHERE target_state_entry_id=? AND action='UPDATE'").run(pk(db,id));
  const q=buildQueue(db);
  const withoutHistoricalTimestamp={...n};delete withoutHistoricalTimestamp.routed_at;
  db.query('UPDATE validation_findings SET notes=? WHERE id=?').run(JSON.stringify(withoutHistoricalTimestamp),record.id);
  const control=buildQueue(db);
  output('P12-ended-route-cooling',{expected:rec.finding_id,latest:n.outcomes.at(-1),routedAt:n.routed_at,state:recordState(n),candidates:q.candidates.map(c=>c.id),unknown:q.unknown,
    historicalTimestampRemovedControl:control.candidates.map(c=>c.id)});
}
// P13: C6 credits a valid pre-undo witness, but not one in the failing write's second or later.
{
  const db=project(),f=await stale(db);
  const fix=await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  const r=executeFinding(db,resolving(f.item),sm);
  const undo=await update(db,f.unit,{content:`${f.sentence} Other facts stand.`},ctx('ses_undo','principal-opus'));
  const t=sqlTime(db,'-30 seconds'),end=sqlTime(db,'-20 seconds');
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=? AND id<?').run(t,pk(db,f.unit),fix.history_id,undo.history_id);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(end,pk(db,f.unit),undo.history_id);
  const n=parseNotes(readFinding(db,f.item)!.notes)!,o=n.outcomes.at(-1)!,results:any={};
  for(const [label,at] of [['before',sqlTime(db,'-25 seconds')],['tie',end],['after',sqlTime(db,'-15 seconds')]]){
    db.exec('DELETE FROM injection_log');
    db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injected_at,injection_type,observed_revision,carrier_saved)
      VALUES ('ses_reader',?,'h',?,'initial',?,1)`).run(pk(db,f.unit),at,r.repair!.observed_revision);
    results[label]=verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()},f.item,n,o);
  }
  output('P13-sequence-interval-boundaries',results);
}
for(const db of opened)db.close();

const o = (name: string) => { const v = seen.get(name); expect(v).toBeDefined(); return v; };
test('P1/C1: a caller-attributed offer repair is counted apart from offer yield', () => {
  const v = o('P1-caller-offer-split');
  expect(v.offer_caller_attributed).toBeDefined();
});
test('P2/D1: a write in the next second is its own write; no audit crossover refusal', () => {
  const v = o('P2-audit-crossover');
  expect(v.result.refused).toBeUndefined();
  expect(v.result.repair.history_id).toBe(v.repairHistory);
});
for (const mode of ['separate-control', 'same-second']) test(`P3/D1: a validation-trigger write never takes the update's receipt (${mode})`, () => {
  const v = o('P3-trigger-history-' + mode);
  expect(v.result.refused).toBeUndefined();
  expect(v.result.repair.history_id).toBe(v.returnedRepairHistory);
  expect(v.result.repair.write).toBe('span');
});
test('P4/D2: only a citation (and connectives beside a removed one) may change; a checked time may advance with it', () => {
  expect(o('P4-citation-only-pure').citationOnly).toBe(true);
  expect(o('P4-citation-only-negation').citationOnly).toBe(false);
  expect(o('P4-citation-only-distant-fact').citationOnly).toBe(false);
  expect(o('P4-citation-only-checked-time').citationOnly).toBe(true);
});
test('P5/D2: a negation dropped from the summary beside the repair is wider', () => {
  expect(o('P5-summary-negation').repair.write).toBe('wider');
});
test('P6/D2: two repairs that advance the checked time as instructed are span and do not suspend offers', () => {
  const v = o('P6-required-date-and-harm-stop');
  expect(v.results.map((r: any) => r.repair?.write)).toEqual(['span', 'span']);
  expect(v.suspended).toBeFalsy();
});
test('P7/D5: a repaired sentence that keeps the cited entry as history is refused (stated conservative limit)', () => {
  expect(String(o('P7-current-plus-historical').result.refused)).toContain('refused');
});
test('P8/D3: a successor inheriting the old title and tags is no matching repair; a changed title is', () => {
  expect(String(o('P8-owner-matching-unchanged').result.refused)).toContain('refused');
  expect(o('P8-owner-matching-changed-control').result.refused).toBeUndefined();
});
test('P9/D6: a later same-second write to the unit counts beyond the item', () => {
  expect(o('P9-later-same-unit-write').cost.writes_beyond_item_by_offer_sessions).toBe(1);
});
for (const side of ['tail', 'head']) for (const mode of ['small', 'cut-0', 'cut-1', 'cut-2', 'parts-null', 'null-only']) test(`P10/C7: byte reader ${side} ${mode}`, () => {
  const v = o(`P10-byte-${side}-${mode}`);
  expect(v.within).toBe(true);
  expect(v.unchanged).toBe(true);
});
test('P11/D3: a successor matching repair stops being delivered once its tag is undone', () => {
  const v = o('P11-successor-matching-undo');
  expect(v.before).toBe('delivered');
  expect(v.after).not.toBe('delivered');
});
test('P12/D4: an ended route does not hide a later cooled deferral', () => {
  const v = o('P12-ended-route-cooling');
  expect(v.state.routed).toBe(false);
  expect(v.candidates).toContain(v.expected);
  expect(v.historicalTimestampRemovedControl).toContain(v.expected);
});
test('P13/C6: a witness before the undo is delivery; one in the failing second or later is not', () => {
  const v = o('P13-sequence-interval-boundaries');
  expect(v.before).toBe('delivered');
  expect(v.tie).not.toBe('delivered');
  expect(v.after).not.toBe('delivered');
});
