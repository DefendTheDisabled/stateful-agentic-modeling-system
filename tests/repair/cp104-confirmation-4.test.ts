// CP-stm-104 Confirmation 4 regressions: Associate-GPT's probes S1-S5 (relay 2026-10-24T15-24, Confirmation 4), kept
// as written apart from the collector, each followed by the expectation the fix establishes. All databases are in-memory.
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { executeFinding, readWrites, readFinding, parseNotes, citationRepointOnly } from '../../src/repair/findings.js';
// v0.9: the width rule is repoint-only (citationRepointOnly); these probes keep their names, with the fixtures' successor 103.
const citationOnlyChange = (before: string, after: string, cited: string, forms: Parameters<typeof citationRepointOnly>[4]) =>
  citationRepointOnly(before, after, cited, new Set(['103']), forms, null) !== null;

import { staleKey, unitRecordId, entryNumber } from '../../src/repair/keys.js';
import { ownProjectForms } from '../../src/core/citations.js';

const NAME='confirm4',UUID='10410400-0000-4000-8000-000000008888',num=entryNumber,opened:Database[]=[];
const sm={session_id:'ses_sm',agent:'state-manager'};
const ctx=(session_id='ses_sm',agent_name='state-manager'):any=>({session_id,agent_name,project_path:'cp104-confirm4',session_index:3,session_injected:true,
  entries_created:0,entries_modified:0,entries_accessed:0,queries_executed:0,entries_loaded:0,context_peak_pct:null,last_activity_at:new Date().toISOString(),
  recent_term_windows:new Map(),recentTurns:[],last_critical_check_at:null,message_count:1});
function project(){const {db}=createTestDb();opened.push(db);seedProjectMeta(db,NAME);
  db.query("INSERT INTO project_meta(key,value) VALUES ('project_uuid',?)").run(UUID);
  db.query("UPDATE project_meta SET value=? WHERE key='project_name'").run(NAME);
  db.query("INSERT INTO sessions(id,started_at) VALUES ('ses_sm',datetime('now','-5 minutes'))").run();return db;}
const row=(db:Database,id:string)=>db.query<any,any>('SELECT * FROM state_entries WHERE entry_id=?').get(id);
const create=async(db:Database,content:string,extra:any={})=>(await writeEntry(db,{type:'project_state',skip_audn:true,injection_priority:'SEARCH_AVAILABLE',title:'Confirmation entry',content,...extra},null,ctx('ses_author','principal-opus'))).entry_id;
const update=(db:Database,id:string,extra:any,who=ctx())=>updateEntry(db,{entry_id:id,version:row(db,id).version,...extra},null,who);
const seen=new Map<string,any>();
const output=(probe:string,observed:any)=>{seen.set(probe,observed);};
const attempt=(f:()=>unknown)=>{try{return f();}catch(e){return{refused:String(e)};}};
const at=(db:Database)=>db.query<any,any>("SELECT datetime('now') t").get().t as string;
const resolving=(item:string,correction?:number)=>({action:'resolve',item,outcome:'repaired',diagnosis:'stale_pointer',reason:'Citation repointed',trigger:'request',...(correction?{correction:String(correction)}:{})});
const view=(db:Database,unit:string)=>readWrites(db,row(db,unit).id,null).filter(w=>w.session_id==='ses_sm').map(w=>({first:w.history_id,ids:w.ids,fields:[...w.fields].map(([field,v])=>({field,id:v.id}))}));
function sameSecond(db:Database,unit:string,t=at(db)){db.query("UPDATE state_history SET created_at=? WHERE state_entry_id=? AND session_id='ses_sm'").run(t,row(db,unit).id);}
async function stale(db:Database,options:{start?:boolean;authored?:boolean}={}){
  const owner=await create(db,'The first owner; budget under 100.',{type:'decision'}),sentence=`The front belongs to ${NAME}:${num(owner)}.`;
  const pad='The facts stay as they are and do not change. '.repeat(30),text=options.start?`${sentence} ${pad}`:`${pad}\n\n${sentence}\n\n${pad}`;
  const unit=await create(db,text,options.authored?{compact_summary:sentence}:{});
  const successor=(await supersedeEntry(db,{entry_id:owner,new_content:'The current owner; budget remains under 100.',reason:'Revision'},null,ctx('ses_author','principal-opus'))).new_entry_id as string;
  db.query("UPDATE state_entries SET invalid_at=datetime('now','-1 hour') WHERE entry_id=?").run(owner);
  db.query("UPDATE state_history SET created_at=datetime('now','-2 hours') WHERE session_id='ses_author'").run();
  const fixed=sentence.replace(`${NAME}:${num(owner)}`,`${NAME}:${num(successor)}`);
  return{owner,unit,successor,sentence,fixed,item:unitRecordId(staleKey(num(owner),'superseded',sentence),num(unit))};
}

// Positive controls: metadata after the body fix, and metadata before a summary-only correction.
{
  const db=project(),f=await stale(db);
  const fix=await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:f.fixed}],reason:'Review this entry'});
  const stamp=await update(db,f.unit,{compact_summary:row(db,f.unit).compact_summary,reason:'Review this entry'});
  if(!fix.history_id||!stamp.history_id)throw new Error('S1 fixture failed to produce real fixing and metadata writes');
  sameSecond(db,f.unit);
  output('S1-stamp-after-fix',{fix,stamp,writes:view(db,f.unit),result:attempt(()=>executeFinding(db,resolving(f.item,fix.history_id),sm))});
}
{
  const db=project(),f=await stale(db,{start:true});
  const stamp=await update(db,f.unit,{compact_summary:row(db,f.unit).compact_summary,reason:'Review this entry'});
  const fix=await update(db,f.unit,{compact_summary:row(db,f.unit).compact_summary.replaceAll(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`),reason:'Review this entry'});
  if(!stamp.history_id||!fix.history_id)throw new Error('S2 fixture failed to produce real metadata and summary writes');
  sameSecond(db,f.unit);
  output('S2-summary-only',{stamp,fix,writes:view(db,f.unit),result:attempt(()=>executeFinding(db,resolving(f.item,fix.history_id),sm))});
}
// A later correcting field makes a previously recorded summary anchor lose preference to content in the same group.
{
  const db=project(),f=await stale(db,{authored:true});
  const summary=await update(db,f.unit,{compact_summary:f.fixed,reason:'Review this entry'});
  const first=executeFinding(db,resolving(f.item,summary.history_id),sm),firstNotes=parseNotes(readFinding(db,f.item)!.notes)!;
  const body=await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:f.fixed}],compact_summary:f.fixed,reason:'Review this entry'});
  sameSecond(db,f.unit,firstNotes.outcomes.at(-1)!.at);
  const retry=attempt(()=>executeFinding(db,resolving(f.item,summary.history_id),sm));
  output('S3-summary-anchor-retry-after-group-grows',{summary,first,firstEvidenceField:firstNotes.evidence.field,body,writes:view(db,f.unit),retry,
    recordedAnchors:parseNotes(readFinding(db,f.item)!.notes)!.outcomes.map(o=>o.repair?.history_id)});
}
// Positive and negative phrase-boundary controls. Parentheses place "under" outside the citation phrase.
{
  const db=project(),forms=ownProjectForms(db),before='The budget is (per confirm4:101) under 100.';
  output('S4-phrase-roles',{
    repointOnly:citationOnlyChange(before,'The budget is (per confirm4:103) under 100.','101',forms),
    dropCitationOnly:citationOnlyChange(before,'The budget is under 100.','101',forms),
    repointAndLoseBound:citationOnlyChange(before,'The budget is (per confirm4:103) 100.','101',forms),
    dropAndLoseBound:citationOnlyChange(before,'The budget is 100.','101',forms),
    previousCounterRefused:!citationOnlyChange('The budget is under 100 per confirm4:101.','The budget is 100 per confirm4:103.','101',forms)});
  const f=await stale(db),summary=`The budget is (per ${NAME}:${num(f.owner)}) under 100. Other summary facts stand.`;
  await update(db,f.unit,{content:`${f.sentence} The budget is under 100 per ${NAME}:${num(f.owner)}. ${'Other context remains unchanged. '.repeat(30)}`,
    compact_summary:summary,reason:'Prepare the source image'},ctx('ses_author','principal-opus'));
  const fix=await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:f.fixed}],
    compact_summary:`The budget is (per ${NAME}:${num(f.successor)}) 100. Other summary facts stand.`,reason:'Repoint the ownership citation'});
  output('S5-summary-outside-parenthesis',{fix,result:attempt(()=>executeFinding(db,resolving(f.item,fix.history_id),sm))});
}
for(const db of opened)db.close();

const o = (name: string) => { const v = seen.get(name); expect(v).toBeDefined(); return v; };
test('S1/E1: a metadata stamp after the fix never takes the receipt', () => {
  const v = o('S1-stamp-after-fix');
  expect(v.result.refused).toBeUndefined();
  expect(v.result.repair.history_id).toBeGreaterThanOrEqual(v.fix.history_id);
  expect(v.result.repair.history_id).toBeLessThan(v.stamp.history_id);
});
test('S2/E1: a summary-only correction is its own receipt', () => {
  const v = o('S2-summary-only');
  expect(v.result.refused).toBeUndefined();
  expect(v.result.repair.history_id).toBe(v.fix.history_id);
});
test('S3/G1: a retry after the write group grows returns the recorded event', () => {
  const v = o('S3-summary-anchor-retry-after-group-grows');
  expect(v.retry.status).toBe('unchanged');
  expect(v.recordedAnchors.filter((id: unknown) => id !== undefined)).toHaveLength(1);
});
test('S4/G2: a connective leaves only as the lead of a dropped citation; a repoint keeps every other word', () => {
  const v = o('S4-phrase-roles');
  expect(v.repointOnly).toBe(true);
  expect(v.dropCitationOnly).toBe(false); // v0.9: removing a citation is not a repoint
  expect(v.repointAndLoseBound).toBe(false);
  expect(v.dropAndLoseBound).toBe(false);
  expect(v.previousCounterRefused).toBe(true);
});
test('S5/G2: a bound dropped after a parenthesized citation in the summary is wider', () => {
  expect(o('S5-summary-outside-parenthesis').result.repair.write).toBe('wider');
});
