// CP-stm-104 Confirmation 3 regressions: Associate-GPT's probes R1-R3 (relay 2026-10-24T15-24, Confirmation 3), kept
// as written apart from the collector, each followed by the expectation the fix establishes. All databases are in-memory.
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { executeFinding, readWrites, readFinding, parseNotes, citationRepointOnly } from '../../src/repair/findings.js';
// v0.9: the width rule is repoint-only (citationRepointOnly); these probes keep their names, with the fixtures' successor 103.
const citationOnlyChange = (before: string, after: string, cited: string, forms: Parameters<typeof citationRepointOnly>[4]) =>
  citationRepointOnly(before, after, cited, new Set(['103']), forms, null) !== null;

import { staleKey, unitRecordId, entryNumber } from '../../src/repair/keys.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { applySearchObservationSchema } from '../../src/core/search-observation-schema.js';
import { verifyRepair } from '../../src/console/verify.js';

const NAME='confirm3',UUID='10410400-0000-4000-8000-000000007777',num=entryNumber,opened:Database[]=[];
const sm={session_id:'ses_sm',agent:'state-manager'};
const ctx=(session_id='ses_sm',agent_name='state-manager'):any=>({session_id,agent_name,project_path:'cp104-confirm3',session_index:3,session_injected:true,
  entries_created:0,entries_modified:0,entries_accessed:0,queries_executed:0,entries_loaded:0,context_peak_pct:null,last_activity_at:new Date().toISOString(),
  recent_term_windows:new Map(),recentTurns:[],last_critical_check_at:null,message_count:1});
function project(){const {db}=createTestDb();opened.push(db);seedProjectMeta(db,NAME);applySearchObservationSchema(db);
  db.query("INSERT INTO project_meta(key,value) VALUES ('project_uuid',?)").run(UUID);
  db.query("UPDATE project_meta SET value=? WHERE key='project_name'").run(NAME);
  db.query("INSERT INTO sessions(id,started_at) VALUES ('ses_sm',datetime('now','-5 minutes'))").run();return db;}
const row=(db:Database,id:string)=>db.query<any,any>('SELECT * FROM state_entries WHERE entry_id=?').get(id);
const create=async(db:Database,content:string,extra:any={})=>(await writeEntry(db,{type:'project_state',skip_audn:true,injection_priority:'SEARCH_AVAILABLE',title:'Confirmation entry',content,...extra},null,ctx('ses_author','principal-opus'))).entry_id;
const update=(db:Database,id:string,extra:any,who=ctx())=>updateEntry(db,{entry_id:id,version:row(db,id).version,...extra},null,who);
const attempt=(f:()=>unknown)=>{try{return f();}catch(e){return{refused:String(e)};}};
const seen=new Map<string,any>();
const output=(probe:string,observed:any)=>{seen.set(probe,observed);};
const time=(db:Database,modifier:string)=>db.query<any,any>("SELECT datetime('now',?) t").get(modifier).t as string;
const resolving=(item:string,extra:any={})=>({action:'resolve',item,outcome:'repaired',diagnosis:'stale_pointer',reason:'Repointed',trigger:'notice',...extra});
async function stale(db:Database){
  const owner=await create(db,'The owner and budget rule, first version.',{type:'decision'}),sentence=`The front belongs to ${NAME}:${num(owner)}.`;
  const text='The other facts of this front remain unchanged. '.repeat(30)+`\n\n${sentence}\n\n`+'The supporting context is unchanged. '.repeat(30);
  const unit=await create(db,text);
  const successor=(await supersedeEntry(db,{entry_id:owner,new_content:'The current owner; the budget remains under 100.',reason:'Revision'},null,ctx('ses_author','principal-opus'))).new_entry_id as string;
  db.query("UPDATE state_entries SET invalid_at=datetime('now','-1 hour') WHERE entry_id=?").run(owner);
  db.query("UPDATE state_history SET created_at=datetime('now','-2 hours') WHERE session_id='ses_author'").run();
  return{owner,unit,successor,sentence,item:unitRecordId(staleKey(num(owner),'superseded',sentence),num(unit))};
}

// R1: a real metadata-only producer, not a second correcting body write, can own the span receipt.
for(const separate of [true,false]){
  const db=project(),f=await stale(db),before=row(db,f.unit),oldSummary=before.compact_summary;
  const stamp=await update(db,f.unit,{compact_summary:oldSummary,reason:'Review this entry'});
  const afterStamp=row(db,f.unit);
  const fixedSummary=oldSummary.replaceAll(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`);
  const fix=await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:f.sentence.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)}],
    compact_summary:fixedSummary,reason:'Review this entry'});
  const t=time(db,'-1 second'),prev=time(db,'-2 seconds');
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=? AND id<?').run(separate?prev:t,before.id,stamp.history_id,fix.history_id);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(t,before.id,fix.history_id);
  output('R1-metadata-'+(separate?'separate-control':'same-second'),{sourceBefore:JSON.parse(before.metadata).compact_summary_source,
    sourceAfterStamp:JSON.parse(afterStamp.metadata).compact_summary_source,stamp,fix,
    writes:readWrites(db,before.id,null).filter(w=>w.session_id==='ses_sm').map(w=>({id:w.history_id,ids:w.ids,reason:w.reason,fields:[...w.fields.keys()]})),
    result:attempt(()=>executeFinding(db,resolving(f.item,{correction:String(fix.history_id)}),sm))});
}
// R2: list membership and no added words still do not prove that a deleted connective is beside the citation.
{
  const db=project(),forms=ownProjectForms(db),before='The budget is under 100 per confirm3:101.';
  output('R2-helper',{pure:citationOnlyChange(before,'The budget is under 100 per confirm3:103.','101',forms),
    repointAndLoseBound:citationOnlyChange(before,'The budget is 100 per confirm3:103.','101',forms),
    dropAndLoseBound:citationOnlyChange(before,'The budget is 100.','101',forms)});
  const f=await stale(db),summary=`The budget is under 100 per ${NAME}:${num(f.owner)}. Other summary facts stand.`;
  await update(db,f.unit,{content:`${f.sentence} ${summary} ${'Other context remains unchanged. '.repeat(30)}`,compact_summary:summary,reason:'Prepare the source image'},ctx('ses_author','principal-opus'));
  await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:f.sentence.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)}],
    compact_summary:`The budget is 100 per ${NAME}:${num(f.successor)}. Other summary facts stand.`,reason:'Repoint the ownership citation'});
  output('R2-summary-bound',attempt(()=>executeFinding(db,resolving(f.item),sm)));
}
// R3: a merge has no supersedes_id. Treating both fields as repaired stops early, not late, on unrelated tag edits.
{
  const db=project(),a=await create(db,'A working model about the ownership front.',{type:'working_model',title:'Old matching title',tags:['original']}),
    b=await create(db,'A compatible working model about the same ownership front.',{type:'working_model',title:'Other source',tags:['original']});
  const rec=executeFinding(db,{action:'record',kind:'unfindable',entry_id:a,line:`unfindable: ${NAME}:${num(a)} - searched "matching title"; reached it through a source`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'routed',diagnosis:'matching',reason:'Owner matching change',trigger:'notice'},sm);
  const merged=(await mergeEntries(db,{source_entry_ids:[a,b],content:'A working model integrating the two source models.',title:'Improved matching title',tags:['original'],type:'working_model'},null,ctx('ses_owner','principal-opus'))).new_entry_id;
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'owner_repaired',repaired_entry:merged,reason:'Owner revised the matching title'},sm);
  const tag=await update(db,merged,{tags:['original','unrelated-tag'],reason:'Unrelated tagging'},ctx('ses_owner','principal-opus'));
  const t=time(db,'-10 seconds'),later=time(db,'-5 seconds'),m=row(db,merged);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id<?').run(t,m.id,tag.history_id);
  db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(later,m.id,tag.history_id);
  db.query('UPDATE state_entries SET created_at=?,valid_at=? WHERE id=?').run(t,t,m.id);
  const record=readFinding(db,rec.finding_id)!,n=parseNotes(record.notes)!,o=n.outcomes.at(-1)!;
  n.routed_at=time(db,'-11 seconds');n.outcomes[0].at=n.routed_at;o.at=time(db,'-9 seconds');
  db.query('UPDATE validation_findings SET detected_at=?,resolved_at=?,notes=? WHERE id=?').run(time(db,'-12 seconds'),o.at,JSON.stringify(n),record.id);
  const payload=JSON.stringify({page:[{canonical_id:merged}],request:{values:{query:'working'}},produced:{utf8_bytes:100,lines:1,native_truncation:{bytes:49152,lines:2000}}});
  const witness=(id:string,at:string)=>db.query(`INSERT INTO search_observations(observation_id,kind,owner_project_uuid,executor_session_id,observed_agent_id,root_session_id,root_evidence_json,
    started_at_ms,payload_version,payload_json,stored_payload_bytes) VALUES (?,'search',?,'ses_reader','partner-gpt','ses_root','{}',?,2,?,?)`)
    .run(id,UUID,Date.parse(at.replace(' ','T')+'Z')+2000,payload,Buffer.byteLength(payload));
  witness('before-tag',t);const before=verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()},rec.finding_id,n,o);
  db.exec('DELETE FROM search_observations');witness('after-tag',later);const after=verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()},rec.finding_id,n,o);
  output('R3-merge-conservative',{supersedesId:m.supersedes_id,titleStillFixed:row(db,merged).title,before,after});
}
for(const db of opened)db.close();

const o = (name: string) => { const v = seen.get(name); expect(v).toBeDefined(); return v; };
test('R1/E1: a same-second metadata stamp never stands as the correction; the receipt is the repair write\'s own change', () => {
  const same = o('R1-metadata-same-second'), control = o('R1-metadata-separate-control');
  expect(same.result.refused).toBeUndefined();
  expect(same.result.repair.history_id).not.toBe(same.stamp.history_id);
  expect(same.result.repair.history_id).toBeGreaterThanOrEqual(same.fix.history_id);
  expect(same.result.repair.history_id).toBe(control.result.repair.history_id - (control.fix.history_id - same.fix.history_id));
});
test('R2/E2: a connective may leave only as part of the dropped citation phrase', () => {
  const v = o('R2-helper');
  expect(v.pure).toBe(true);
  expect(v.repointAndLoseBound).toBe(false);
  expect(v.dropAndLoseBound).toBe(false);
  expect(o('R2-summary-bound').repair.write).toBe('wider');
});
test('R3/D3: a merge successor treats both fields as repaired (a stated conservative missed delivery)', () => {
  const v = o('R3-merge-conservative');
  expect(v.before).toBe('delivered');
  expect(v.after).not.toBe('delivered');
});
