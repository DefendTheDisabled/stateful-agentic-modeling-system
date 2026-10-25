// CP-stm-104 Confirmation 5 regressions (relay 2026-10-24T15-24, Confirmation 5): Associate-GPT's probes H1-H2, kept as
// written apart from the collector and two v0.9 adaptations (stalePointerChange takes the cited entry's successor chain;
// the removed citationOnlyChange helper is replaced by the repoint-only rule). Each is followed by the expectation v0.9's
// design establishes by construction: per-write identity (migration 17) and a repoint-only width. In-memory databases.
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { executeFinding, readFinding, parseNotes, readWrites, stalePointerChange, citationRepointOnly, successorChain } from '../../src/repair/findings.js';
import { staleKey, unitRecordId, entryNumber, parseItem } from '../../src/repair/keys.js';
import { ownProjectForms } from '../../src/core/citations.js';

const NAME='confirm5',UUID='10410400-0000-4000-8000-000000009999',num=entryNumber;
const ctx=(session_id:string,agent_name='state-manager'):any=>({session_id,agent_name,project_path:'cp104-confirm5',session_index:3,session_injected:true,
 entries_created:0,entries_modified:0,entries_accessed:0,queries_executed:0,entries_loaded:0,context_peak_pct:null,last_activity_at:new Date().toISOString(),
 recent_term_windows:new Map(),recentTurns:[],last_critical_check_at:null,message_count:1});
function project(){const {db}=createTestDb();seedProjectMeta(db,NAME);
 db.query("INSERT INTO project_meta(key,value) VALUES ('project_uuid',?)").run(UUID);
 db.query("UPDATE project_meta SET value=? WHERE key='project_name'").run(NAME);
 for(const id of ['ses_sm1','ses_sm2'])db.query("INSERT INTO sessions(id,started_at) VALUES (?,datetime('now','-5 minutes'))").run(id);return db;}
const row=(db:Database,id:string)=>db.query<any,any>('SELECT * FROM state_entries WHERE entry_id=?').get(id);
const create=async(db:Database,content:string,extra:any={})=>(await writeEntry(db,{type:'project_state',skip_audn:true,injection_priority:'SEARCH_AVAILABLE',title:'Confirmation entry',content,...extra},null,ctx('ses_author','principal-opus'))).entry_id;
const update=(db:Database,id:string,extra:any,session='ses_sm1')=>updateEntry(db,{entry_id:id,version:row(db,id).version,...extra},null,ctx(session));
const caller=(session_id:string)=>({session_id,agent:'state-manager',director_session:'ses_parent'});
const resolve=(item:string,correction:number)=>({action:'resolve',item,outcome:'repaired',diagnosis:'stale_pointer',reason:'Pointer repaired',trigger:'notice',correction:String(correction)});
const time=(db:Database,modifier:string)=>db.query<any,any>("SELECT datetime('now',?) t").get(modifier).t as string;
const seen=new Map<string,any>();
const output=(probe:string,observed:any)=>{seen.set(probe,observed);};
const o=(probe:string)=>{const v=seen.get(probe);if(v===undefined)throw new Error('probe did not run: '+probe);return v;};
// v0.9: the repoint-only rule with no successor chain (these helper probes only drop or reword a citation).
const citationOnlyChange=(before:string,after:string,cited:string,forms:Parameters<typeof citationRepointOnly>[4])=>
  citationRepointOnly(before,after,cited,new Set<string>(),forms,null)!==null;
async function stale(db:Database,bodySentence?:string,summary?:string){
 const owner=await create(db,'The front belongs to Project Alpha; the budget is under 100.',{type:'decision'});
 const sentence=(bodySentence??'The front belongs to confirm5:OLD.').replace('OLD',num(owner));
 const oldSummary=(summary??sentence).replace('OLD',num(owner));
 const unit=await create(db,`${sentence} The limit is 100. The budget is under 100. ${'The facts stay as they are and do not change. '.repeat(30)}`,{compact_summary:oldSummary});
 const successor=(await supersedeEntry(db,{entry_id:owner,new_content:'The current front belongs to Project Alpha; the budget remains under 100.',reason:'Revision'},null,ctx('ses_author','principal-opus'))).new_entry_id as string;
 db.query("UPDATE state_entries SET invalid_at=datetime('now','-1 hour') WHERE entry_id=?").run(owner);
 db.query("UPDATE state_history SET created_at=datetime('now','-2 hours') WHERE session_id='ses_author'").run();
 return{owner,unit,successor,sentence,item:unitRecordId(staleKey(num(owner),'superseded',sentence),num(unit))};
}
// H1: two state-managers of the same director use the caller-attribution path the CP explicitly records.
// A genuinely new wider write must not disappear as a retry of an earlier narrow summary write.
for(const separate of [true,false]){
 const db=project(),f=await stale(db),fixed=f.sentence.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`);
 const attributed={on_behalf_of_session_id:'ses_parent',on_behalf_of_actor_id:'principal-opus',reason:'Repoint ownership'};
 const a=await update(db,f.unit,{compact_summary:fixed,...attributed});
 const first=executeFinding(db,resolve(f.item,a.history_id),caller('ses_sm1'));
 const rec=readFinding(db,f.item)!,n=parseNotes(rec.notes)!,t0=time(db,'-2 seconds'),t1=time(db,'-1 second');
 n.outcomes[0].at=t0;db.query('UPDATE validation_findings SET detected_at=?,resolved_at=?,notes=? WHERE id=?').run(t0,t0,JSON.stringify(n),rec.id);
 const b=await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:fixed},{op:'replace',old_text:'The limit is 100.',new_text:'The limit is 100000.'}],
  compact_summary:fixed,...attributed},'ses_sm2');
 const pk=row(db,f.unit).id;
 db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=? AND id<?').run(t0,pk,a.history_id,b.history_id);
 db.query('UPDATE state_history SET created_at=? WHERE state_entry_id=? AND id>=?').run(separate?t1:t0,pk,b.history_id);
 const group=readWrites(db,pk,t0).find(w=>w.ids.includes(b.history_id))!;
 const actualWidth=stalePointerChange(group,parseItem(f.item)!,ownProjectForms(db),successorChain(db,ownProjectForms(db),num(f.owner)))?.width;
 const second=executeFinding(db,resolve(f.item,b.history_id),caller('ses_sm2'));
 const notes=parseNotes(readFinding(db,f.item)!.notes)!;
 output('H1-new-wide-write-'+(separate?'separate-control':'same-second'),{first:first.repair,a:a.history_id,b:b.history_id,group:group.ids,actualWidth,second,
  recordedAnchors:notes.outcomes.map(o=>o.repair?.history_id),recordedWideOffers:notes.outcomes.filter(o=>o.origin==='offer'&&o.repair?.write==='wider').length});db.close();
}
// H2: the budget operator is before, not after, the parenthetical citation phrase.
{
 const db=project(),forms=ownProjectForms(db);
 output('H2-leading-bound',{citationOnlyDrop:citationOnlyChange('The budget is under 100 (per confirm5:101).','The budget is under 100.','101',forms),
  lossBeforePhrase:citationOnlyChange('The budget is under (per confirm5:101) 100.','The budget is 100.','101',forms),
  previousCounterRefused:!citationOnlyChange('The budget is (per confirm5:101) under 100.','The budget is 100.','101',forms)});
 const f=await stale(db,'The front belongs to Project Alpha per confirm5:OLD.','The budget is under (per confirm5:OLD) 100. Other summary facts stand.');
 const fix=await update(db,f.unit,{content_edits:[{op:'replace',old_text:f.sentence,new_text:'The front belongs to Project Alpha.'}],
  compact_summary:'The budget is 100. Other summary facts stand.',reason:'Remove the old pointer; the stable owner is named'});
 const result=executeFinding(db,resolve(f.item,fix.history_id),caller('ses_sm1'));
 output('H2-summary-bound',{fix:fix.history_id,result});db.close();
}

for (const mode of ['separate-control', 'same-second']) test(`H1 (v0.9): a new wider write is its own write and counts as wider (${mode})`, () => {
  const v = o('H1-new-wide-write-' + mode);
  expect(v.group).not.toContain(v.a); // the earlier summary write is a different write, same second or not
  expect(v.actualWidth).toBe('wider');
  expect(v.second.repair?.history_id).toBe(v.b);
  expect(v.second.repair?.write).toBe('wider');
  expect(v.recordedWideOffers).toBe(1);
});
test('H2 (v0.9): dropping a citation, with or without a bound, is not a repoint', () => {
  const v = o('H2-leading-bound');
  expect(v.citationOnlyDrop).toBe(false);
  expect(v.lossBeforePhrase).toBe(false);
  expect(v.previousCounterRefused).toBe(true);
});
test('H2 (v0.9): a removal repair with a factual summary change is wider', () => {
  expect(o('H2-summary-bound').result.repair?.write).toBe('wider');
});
