// CP-stm-104 Confirmation 1 regressions: Associate-GPT's targeted probes (relay 2026-10-24T15-24, Confirmation 1),
// kept as written, each followed by the expectation the fix establishes. All databases are in-memory.
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { executeFinding, readFinding, parseNotes, readWrites } from '../../src/repair/findings.js';
import { buildQueue } from '../../src/repair/queue.js';
import { staleKey, unitRecordId, entryNumber, l1Key } from '../../src/repair/keys.js';
import { START_FIT_KEY } from '../../src/injection/start-fit.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { projectConsole, fitBody } from '../../src/console/console.js';
import { readFunnel } from '../../src/console/funnel.js';
import { verifyRepair } from '../../src/console/verify.js';
import { getConsole } from '../../src/read/status.js';
import { applySearchObservationSchema } from '../../src/core/search-observation-schema.js';

const NAME='confirm',UUID='10410400-0000-4000-8000-000000008888';
const num=entryNumber,sm={session_id:'ses_sm',agent:'state-manager'};
const ctx=(session_id='ses_sm',agent_name='state-manager'):any=>({session_id,agent_name,project_path:'cp104-confirm',session_index:3,session_injected:true,
  entries_created:0,entries_modified:0,entries_accessed:0,queries_executed:0,entries_loaded:0,context_peak_pct:null,last_activity_at:new Date().toISOString(),
  recent_term_windows:new Map(),recentTurns:[],last_critical_check_at:null,message_count:1});
const opened:Database[]=[];
function project() {const {db}=createTestDb();opened.push(db);seedProjectMeta(db,NAME);
  db.query("INSERT INTO project_meta(key,value) VALUES ('project_uuid',?)").run(UUID);
  db.query("UPDATE project_meta SET value=? WHERE key='project_name'").run(NAME);applySearchObservationSchema(db);
  db.query("INSERT INTO sessions(id,started_at) VALUES ('ses_sm',datetime('now','-5 minutes'))").run();return db;}
const row=(db:Database,id:string)=>db.query<any,any>('SELECT * FROM state_entries WHERE entry_id=?').get(id);
const pk=(db:Database,id:string)=>row(db,id).id;
const create=async(db:Database,content:string,extra:any={})=>(await writeEntry(db,{type:'project_state',skip_audn:true,injection_priority:'SEARCH_AVAILABLE',
  title:'Confirmation entry',content,compact_summary:'A valid confirmation summary for the entry.',...extra},null,ctx('ses_author','principal-opus'))).entry_id;
const update=(db:Database,id:string,extra:any,who=ctx())=>updateEntry(db,{entry_id:id,version:row(db,id).version,reason:'Confirmation fixture',...extra},null,who);
async function stale(db:Database,bodyExtra='Other facts stand.',summary?:string) {
  const owner=await create(db,'Owner one.',{type:'decision'}),sentence=`The front belongs to ${NAME}:${num(owner)}.`;
  const unit=await create(db,`${sentence} ${bodyExtra}`,summary?{compact_summary:summary}:{});
  const successor=(await supersedeEntry(db,{entry_id:owner,new_content:'Owner two.',reason:'Revision'},null,ctx('ses_author','principal-opus'))).new_entry_id as string;
  db.query("UPDATE state_entries SET invalid_at=datetime('now','-1 hour') WHERE entry_id=?").run(owner);
  db.query("UPDATE state_history SET created_at=datetime('now','-2 hours')").run();
  return {owner,unit,successor,sentence,item:unitRecordId(staleKey(num(owner),'superseded',sentence),num(unit))};
}
function sample(db:Database,pairs:any[]) {
  const at=new Date(Date.now()-30000).toISOString(); const day={day:at.slice(0,10),at,session:'ses_start',notice_key:null,allowance:25000,
    shortened:{backbone:0,collaborators:0,pins:0},entries:{backbone:0,collaborators:0,pins:0},held_tokens:1000,full_fit_tokens:1000,over_share:0,ids:[],ids_total:0,
    stale_pointers:{total:pairs.length,pairs}};
  db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(START_FIT_KEY,JSON.stringify({version:1,days:[day]}));
}
const resolving=(item:string,extra:any={})=>({action:'resolve',item,outcome:'repaired',diagnosis:'stale_pointer',reason:'Repointed',trigger:'notice',...extra});
const seen=new Map<string,any>();
const output=(probe:string,observed:any)=>{seen.set(probe,observed);};
const attempt=(f:()=>unknown)=>{try{return f();}catch(e){return {refused:String(e)};}};
let oi=0;
function observe(db:Database,kind:string,payload:any,at:number,session='ses_reader') {
  const j=JSON.stringify(payload);db.query(`INSERT INTO search_observations(observation_id,kind,owner_project_uuid,executor_session_id,observed_agent_id,
    root_session_id,root_evidence_json,started_at_ms,payload_version,payload_json,stored_payload_bytes) VALUES (?,?,?,?,'partner-gpt','ses_root','{}',?,2,?,?)`)
    .run('confirmation-'+(++oi),kind,UUID,session,at,j,Buffer.byteLength(j));
}

// C1: shared director is not proof of which state-manager child made the write.
{
  const db=project(),f=await stale(db);
  db.query("INSERT INTO sessions(id,started_at) VALUES ('ses_sibling',datetime('now','-5 minutes'))").run();
  const w=await update(db,f.unit,{content:f.sentence.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)+' Other facts stand.',
    on_behalf_of_session_id:'ses_parent',on_behalf_of_actor_id:'principal-opus'},ctx('ses_sibling'));
  const different=attempt(()=>executeFinding(db,resolving(f.item,{correction:String(w.history_id)}),{...sm,director_session:'ses_otherparent'}));
  const shared=attempt(()=>executeFinding(db,resolving(f.item,{correction:String(w.history_id)}),{...sm,director_session:'ses_parent'}));
  output('C1-sibling-director-binding',{executingSession:'ses_sibling',recordingSession:'ses_sm',different,shared});
}
// C2: a caller-selected field row can split ONE update into a second counted repair.
{
  const db=project(),f=await stale(db);
  const w=await update(db,f.unit,{content:f.sentence.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)+' Other facts stand.'});
  const rows=db.query<any,any>("SELECT id,field_changed,created_at FROM state_history WHERE state_entry_id=? AND session_id='ses_sm' ORDER BY sequence_number").all(pk(db,f.unit));
  const first=executeFinding(db,resolving(f.item,{correction:String(w.history_id)}),sm);
  const record=readFinding(db,f.item)!,notes=parseNotes(record.notes)!;
  // Keep the legal same-second ordering deterministic across a wall-clock second boundary.
  notes.outcomes[0].at=rows[0].created_at; db.query('UPDATE validation_findings SET notes=? WHERE id=?').run(JSON.stringify(notes),record.id);
  const member=rows.find((r:any)=>r.field_changed==='compact_summary')!;
  const retry=attempt(()=>executeFinding(db,resolving(f.item,{correction:String(member.id)}),sm));
  output('C2-one-update-two-identities',{returned:w.history_id,rows,first,retry,outcomes:parseNotes(readFinding(db,f.item)!.notes)!.outcomes.map(o=>o.repair?.history_id)});
}
// C3: disjoint-field updates are not merely wider: the tags repair gets the title write's identity.
{
  const db=project(),id=await create(db,'A matching target.');
  db.query("UPDATE state_history SET created_at=datetime('now','-1 day')").run();
  const title=await update(db,id,{title:'First matching title'}),tags=await update(db,id,{tags:['second-matching-tag']});
  db.query("UPDATE state_history SET created_at=datetime('now') WHERE state_entry_id=? AND session_id='ses_sm'").run(pk(db,id));
  const writes=readWrites(db,pk(db,id),null).filter(w=>w.session_id==='ses_sm');
  const rec:any=attempt(()=>executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} — searched second-matching-tag`,
    reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter',outcome:'repaired',diagnosis:'matching',reason:'The tags fix'},sm));
  // v0.9: with per-write identity the two updates are two writes; naming the tags write binds exactly it.
  const named:any=attempt(()=>executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} - searched second-matching-tag`,
    reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter',outcome:'repaired',diagnosis:'matching',reason:'The tags fix',correction:String(tags.history_id)},sm));
  output('C3-disjoint-boundaries',{titleHistory:title.history_id,tagsHistory:tags.history_id,writes:writes.map(w=>({id:w.history_id,fields:[...w.fields.keys()]})),repair:rec.repair??rec,named:named.repair??named});
}
// C4: a summary-side factual change still reads as a narrow repoint.
{
  const db=project(),f=await stale(db,'Long body text. '.repeat(30));
  const oldSummary=`The budget is 100 per ${NAME}:${num(f.owner)}. Other summary facts stand.`;
  await update(db,f.unit,{content:`${f.sentence} ${oldSummary} ${'Long body text. '.repeat(30)}`,compact_summary:oldSummary},ctx('ses_author','principal-opus'));
  const fixed=row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`);
  await update(db,f.unit,{content:fixed,compact_summary:'The budget is now 100000. Other summary facts stand.'});
  output('C4-summary-side-width',attempt(()=>executeFinding(db,resolving(f.item),sm)));
}
// C5: repair and undo in one second; only a later STALE start exists.
{
  const db=project(),f=await stale(db),original=row(db,f.unit).content;
  const fix=await update(db,f.unit,{content:original.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  await update(db,f.unit,{content:original},ctx('ses_undo','principal-opus'));
  db.query("UPDATE state_history SET created_at=datetime('now') WHERE state_entry_id=? AND session_id IN ('ses_sm','ses_undo')").run(pk(db,f.unit));
  executeFinding(db,resolving(f.item,{correction:String(fix.history_id)}),sm);
  const notes=parseNotes(readFinding(db,f.item)!.notes)!,outcome=notes.outcomes[0],r=row(db,f.unit);
  db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injected_at,injection_type,observed_revision,carrier_saved)
    VALUES ('ses_stale_start',?,'h',datetime('now','+2 seconds'),'initial',?,1)`).run(r.id,computeObservedRevision(r.content,r.epistemic_status,r.invalid_at));
  output('C5-stale-start-after-same-second-undo',{verification:verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()+3000},f.item,notes,outcome),
    currentStillStale:r.content===original,writes:readWrites(db,r.id,null).map(w=>({id:w.history_id,at:w.at,session:w.session_id}))});
}
// C6: bounded host reader: calibrate actual iterate path with small and confusable large inputs.
for(const mode of ['small','unicode','ascii'] as const) {
  const db=project(),host=new Database(':memory:');opened.push(host);
  const id=await create(db,'A real report target.');
  host.exec('CREATE TABLE session(id TEXT,parent_id TEXT); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,data TEXT);');
  db.query("INSERT INTO sessions(id,started_at,primary_agent) VALUES ('ses_sub',datetime('now'),'partner-gpt')").run();
  host.query("INSERT INTO session VALUES ('ses_sub','ses_parent')").run();
  // Populate the host rows for all other known SAMS sessions too: no unrelated coverage gap may force 'partial'.
  for(const s of db.query<any,[]>('SELECT id FROM sessions').all()) if(s.id!=='ses_sub') host.query('INSERT INTO session VALUES (?,NULL)').run(s.id);
  host.query("INSERT INTO message VALUES ('m','ses_sub',?,?)").run(Date.now(),JSON.stringify({role:'assistant'}));
  const tail=`\nSAMS check:\n- stale: ${NAME}:${num(id)} - changed, per a checked source`;
  const text=(mode==='small'?'Done.':(mode==='unicode'?'界':'x').repeat(150000))+tail;
  host.query("INSERT INTO part VALUES ('p','m',?)").run(JSON.stringify({type:'text',text}));
  let materialized=0;const original=host.prepare.bind(host);
  const count=(r:any)=>{if(r){const v=r.text??r.b;if(typeof v==='string')materialized+=Buffer.byteLength(v);else if(v instanceof Uint8Array)materialized+=v.byteLength;}return r;};
  (host as any).prepare=(sql:string,...a:any[])=>{const s=original(sql,...a as any);if(sql.includes('FROM part WHERE')){
    const iterate=s.iterate.bind(s),get=s.get.bind(s),all=s.all.bind(s);
    (s as any).iterate=function*(...p:any[]){for(const r of iterate(...p))yield count(r);};
    (s as any).get=(...p:any[])=>count(get(...p));(s as any).all=(...p:any[])=>all(...p).map(count);}return s;};
  const f=readFunnel({db,hostDb:host,sinceMs:Date.now()-86400000,ownEntry:r=>r===`${NAME}:${num(id)}`});
  output('C6-host-'+mode,{sourceBytes:Buffer.byteLength(text),materialized,state:f.state,written:f.written});
}
// C7: original F16 review lists lose their own omitted count during fitting.
{
  const entries=Array.from({length:50},(_,i)=>`cp104:stale:101:superseded:12345678@${1000+i} 2026-10-24 21:00:00`);
  const b={project:NAME,headline:['Queue summary'],window_days:42,audit_frame:{no_change_on_cue_items:{items:entries,omitted:0}}};
  const fitted=fitBody(b,1200);
  output('C7-review-list-trim-count',{before:entries.length,after:fitted.audit_frame?.no_change_on_cue_items,globalTrimmed:fitted.examples_trimmed,bytes:Buffer.byteLength(JSON.stringify(fitted))});
}
// C8: a one-sentence unrecorded pointer correction is labelled wide by the new review input.
{
  const db=project(),f=await stale(db);sample(db,[[f.unit,'content',f.owner]]);
  const w=await update(db,f.unit,{content:row(db,f.unit).content.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  const c=projectConsole(db,{},7,Date.now()+1000);
  output('C8-narrow-write-labelled-wide',{history:w.history_id,ownership:c.queue.ownership_pointers,ownAttributed:c.queue.cost.own_attributed_item_unit_writes});
}
// C9: the new report read cap precedes cooldown/routing eligibility, starving a later open report.
{
  const db=project(),id=await create(db,'A current stable target.');
  const now=db.query<any,[]>('SELECT datetime(\'now\') t').get()!.t;
  for(let i=0;i<256;i++) {
    const line=`stale: ${NAME}:${num(id)} — routed report ${i}`;
    const notes={v:1,class:'reported',evidence:{kind:'stale',line,entry:id},outcomes:[{outcome:'routed',diagnosis:'content',reason:'Owner question',at:now,
      session:'ses_sm',agent:'state-manager',origin:'request'}],routed_at:now,deferrals_total:0,closures_total:0};
    db.query(`INSERT INTO validation_findings(finding_id,state_entry_id,finding_type,severity,disposition,detected_at,resolved_at,notes)
      VALUES (?,?,'factual_error','medium','deferred',?,?,?)`).run(l1Key('stale',num(id),line),pk(db,id),now,now,JSON.stringify(notes));
  }
  const rec=executeFinding(db,{action:'record',kind:'stale',entry_id:id,line:`stale: ${NAME}:${num(id)} — the open report`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  const q=buildQueue(db);output('C9-routed-reports-before-cap',{expected:rec.finding_id,candidates:q.candidates.map(c=>c.id),unknown:q.unknown,clipped:q.clipped});
}
// C10: matching owner completion without a repeated diagnosis must still use matching delivery.
{
  const db=project(),id=await create(db,'A matching target.');
  const rec=executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} — searched revised title`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'routed',diagnosis:'matching',reason:'Owner title change',trigger:'notice'},sm);
  await update(db,id,{title:'Revised title'},ctx('ses_owner','principal-opus'));
  const result=executeFinding(db,{action:'resolve',item:rec.finding_id,outcome:'owner_repaired',reason:'Owner fixed title'},sm);
  const notes=parseNotes(readFinding(db,rec.finding_id)!.notes)!,o=notes.outcomes.at(-1)!;
  db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injected_at,injection_type,observed_revision,carrier_saved)
    VALUES ('ses_start_after',?,'h',datetime('now','+2 seconds'),'initial',?,1)`).run(pk(db,id),result.repair!.observed_revision);
  output('C10-owner-matching-diagnosis',{storedDiagnosis:o.diagnosis??null,verification:verifyRepair({db,forms:ownProjectForms(db),nowMs:Date.now()+3000},rec.finding_id,notes,o),searchWitnesses:0});
}
// C11: valid long-lived recording session; yesterday's unrelated title edit predates today's report.
{
  const db=project(),id=await create(db,'A target created three days ago.');
  db.query("UPDATE sessions SET started_at=datetime('now','-2 days') WHERE id='ses_sm'").run();
  db.query("UPDATE state_entries SET created_at=datetime('now','-3 days'),valid_at=datetime('now','-3 days') WHERE entry_id=?").run(id);
  db.query("UPDATE state_history SET created_at=datetime('now','-3 days') WHERE state_entry_id=?").run(pk(db,id));
  const old=await update(db,id,{title:'Yesterday unrelated title'});
  db.query("UPDATE state_history SET created_at=datetime('now','-1 day') WHERE state_entry_id=? AND session_id='ses_sm'").run(pk(db,id));
  const r=executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} - today's failed query`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  const result=attempt(()=>executeFinding(db,{action:'resolve',item:r.finding_id,outcome:'repaired',diagnosis:'matching',reason:'Claiming the old edit',trigger:'request'},sm));
  output('C11-long-lived-session-old-write',{sessionStarted:db.query<any,[]>('SELECT started_at FROM sessions WHERE id=\'ses_sm\'').get()!.started_at,
    oldHistory:old.history_id,detected:readFinding(db,r.finding_id)!.detected_at,result});
}
// C12: citation count drops elsewhere in the field, but the item's statement still cites the stale owner.
{
  const db=project(),f=await stale(db);
  const original=`${f.sentence} Another record cites ${NAME}:${num(f.owner)}. Other facts stand.`;
  await update(db,f.unit,{content:original},ctx('ses_author','principal-opus'));
  await update(db,f.unit,{content:`This front belongs to ${NAME}:${num(f.owner)}. Other facts stand.`});
  output('C12-global-citation-count',{current:row(db,f.unit).content,result:attempt(()=>executeFinding(db,resolving(f.item),sm))});
}
// C13: matching title repair of a working model requires supersession, whose creation is rejected as matching.
{
  const db=project(),id=await create(db,'Working-model body that remains materially correct.',{type:'working_model',title:'Old title'});
  const r=executeFinding(db,{action:'record',kind:'unfindable',entry_id:id,line:`unfindable: ${NAME}:${num(id)} - searched the better title`,reported_by_agent:'partner-gpt',reported_by_session:'ses_reporter'},sm);
  executeFinding(db,{action:'resolve',item:r.finding_id,outcome:'routed',diagnosis:'matching',reason:'Owner needs to change model title',trigger:'notice'},sm);
  const successor=(await supersedeEntry(db,{entry_id:id,new_content:row(db,id).content,title:'Better matching title',reason:'Owner title change'},null,ctx('ses_owner','principal-opus'))).new_entry_id as string;
  output('C13-owner-title-successor',{successor,title:row(db,successor).title,result:attempt(()=>executeFinding(db,{action:'resolve',item:r.finding_id,outcome:'owner_repaired',diagnosis:'matching',
    repaired_entry:successor,reason:'Owner changed model title'},sm))});
}
// C14: retry an older owner-completion receipt after a later genuine repair; return that event, not the latest.
{
  const db=project(),f=await stale(db),original=row(db,f.unit).content;
  executeFinding(db,{action:'resolve',item:f.item,outcome:'routed',diagnosis:'content',reason:'Owner decision',trigger:'notice'},sm);
  const a=await update(db,f.unit,{content:original.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)},ctx('ses_owner','principal-opus'));
  const first=executeFinding(db,{action:'resolve',item:f.item,outcome:'owner_repaired',reason:'Owner fixed it'},sm);
  await update(db,f.unit,{content:original},ctx('ses_undo','principal-opus'));
  const b=await update(db,f.unit,{content:original.replace(`${NAME}:${num(f.owner)}`,`${NAME}:${num(f.successor)}`)});
  const second=executeFinding(db,resolving(f.item,{correction:String(b.history_id)}),sm);
  const retry=attempt(()=>executeFinding(db,{action:'resolve',item:f.item,outcome:'owner_repaired',reason:'Retry owner event A',correction:String(a.history_id)},sm));
  output('C14-retry-earlier-event',{first,second,retry});
}
for(const db of opened)db.close();

const o = (name: string) => { const v = seen.get(name); expect(v).toBeDefined(); return v; };
test('C1: a shared parent is bound as caller attribution (a stated residual); another parent is refused', () => {
  const v = o('C1-sibling-director-binding');
  expect(String(v.different.refused)).toContain('refused');
  expect(v.shared.repair.attribution).toBe('caller');
});
test('C2: naming a row inside a write selects that write; no second identity', () => {
  const v = o('C2-one-update-two-identities');
  expect(v.retry.status).toBe('unchanged');
  expect(v.outcomes).toEqual([v.first.repair.history_id]);
  expect(v.retry.matched.repair.history_id).toBe(v.first.repair.history_id);
});
// Confirmation 2 D1 replaced the audit-count detector (incomplete and falsely positive) with the stated residual: two
// same-second updates of different fields by one session with one reason are the one write the history shows.
test('C2/D1 (v0.9): two same-second same-reason updates stay two writes; a correction names one exactly', () => {
  const v = o('C3-disjoint-boundaries');
  expect(v.writes).toHaveLength(2);
  expect(String(v.repair.refused ?? '')).toContain('2 writes qualify');
  expect(v.named.refused).toBeUndefined();
  expect(v.named.history_id).toBe(v.tagsHistory);
  expect(v.named.write).toBe('field');
});
test('C4: a summary-side factual change beside a content repoint is wider', () => {
  expect(o('C4-summary-side-width').repair.write).toBe('wider');
});
test('C6: a same-second undo ends the delivery interval; a later stale start is not delivery', () => {
  expect(o('C5-stale-start-after-same-second-undo').verification).not.toBe('delivered');
});
for (const mode of ['small', 'unicode', 'ascii']) test(`C7: host text within the byte budget (${mode})`, () => {
  const v = o('C6-host-' + mode);
  expect(v.materialized).toBeGreaterThan(0); // the instrument sees the reader's text
  expect(v.materialized).toBeLessThanOrEqual(65536);
  expect(v.written).toBe(1);
  expect(v.state).toBe(mode === 'small' ? 'complete' : 'partial');
});
test('C11: a fitted review list counts what fitting removed', () => {
  const v = o('C7-review-list-trim-count');
  expect(v.after.omitted).toBe(v.before - v.after.items.length);
});
test('C11: a one-sentence repoint is request work, not a wide write', () => {
  const v = o('C8-narrow-write-labelled-wide');
  expect(v.ownAttributed.items).toEqual([]);
  expect(v.ownership.by_request_work).toBe(1);
});
test('C9: routed reports before the cap do not starve an open one', () => {
  const v = o('C9-routed-reports-before-cap');
  expect(v.candidates).toContain(v.expected);
});
test('C6: an owner completion keeps the routed diagnosis; no page witness, no delivery', () => {
  const v = o('C10-owner-matching-diagnosis');
  expect(v.storedDiagnosis).toBe('matching');
  expect(v.verification).not.toBe('delivered');
});
test('C5: a write before the line was recorded is not its correction, even in the recording session', () => {
  expect(o('C11-long-lived-session-old-write').result.refused).toBeDefined();
});
test('C3: removing another citation does not repair the item', () => {
  expect(o('C12-global-citation-count').result.refused).toBeDefined();
});
test('C8: a routed matching item completes through its owner\'s supersession', () => {
  expect(o('C13-owner-title-successor').result.latest_outcome).toBe('owner_repaired');
});
test('C10: a retry of an earlier owner event names that event apart from the latest state', () => {
  const v = o('C14-retry-earlier-event');
  expect(v.retry.status).toBe('unchanged');
  expect(v.retry.matched.outcome).toBe('owner_repaired');
  expect(v.retry.matched.repair.history_id).toBe(v.first.repair.history_id);
});
