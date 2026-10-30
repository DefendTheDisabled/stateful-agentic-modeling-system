/** CP-stm-084 B2/B3/B4/B5/B6/F1/G: stable baseline imports and deterministic assertions. */
import { test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { checkAUDN } from '../../src/write/audn.js';
import { computeSHA256, chooseCompactSummary, generateCompactSummary } from '../../src/write/pipeline.js';
import { normalizeForHashing } from '../../src/injection/anti-feedback.js';
import { recordVectorAttribution } from '../../src/core/schema.js';
import { writeMigrationEntry } from '../../src/migration/migrator.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { fixture, seed, body, snapshot, tools, ctx, UUID, longContent, vector, provider, attributedProvider, attestedVectorFor } from '../fixtures/cp084.js';
import { TEST_VECTOR_SPACE, provenanceCount } from '../fixtures/cp106-vectors.js';
// CP-stm-106 G1: the AUDN cosine arm and the content-change sink need attributed vectors in one space
// (§2.4.3-2.4.4); fixtures attest their planted vectors and pass that space, so each test keeps its arm.
const vectorFor = attestedVectorFor;
const SPACE = { vectorSpace: TEST_VECTOR_SPACE } as const;
const provenanceRows = (db: Database) => JSON.stringify(db.query('SELECT vec_table,vec_rowid,space_id,execution_binding,input_sha256,basis FROM vector_provenance').all());
let db: Database;
beforeEach(() => { const f = fixture(); db = f.db; expect(f.vecAvailable).toBe(true); });
afterEach(() => db.close());

for (const size of [601, 831]) test(`[CHANGE T-B2] ${size}-character summary-only edit refuses without shortening or version bump`, async () => {
  const id = seed(db, 1); const before = snapshot(db);
  const result = await updateEntry(db, { entry_id: id, version: 1, compact_summary: 's'.repeat(size) }, null);
  expect(result.version).toBe(1); expect(result.fields_changed).toEqual([]);
  expect(result.warnings![0]).toContain(`compact_summary is ${size} characters; the limit is 600. It was not stored or shortened.`);
  expect(result.warnings![0]).toContain('The previous summary is unchanged.'); expect(snapshot(db)).toBe(before);
});
test('[PRESERVE T-B2] trimmed 600 characters and UTF16 boundary store exactly the authored text', async () => {
  const id = seed(db, 1); const text = '😀'.repeat(300);
  const result = await updateEntry(db, { entry_id: id, version: 1, compact_summary: `  ${text} \n` }, null);
  expect(body(db, id).compact_summary).toBe(text); expect(result.fields_changed).toEqual(['compact_summary']);
});
for (const short of [false, true]) test(`[CHANGE T-B2] rejected summary with ${short ? 'short' : 'long'} content edit reports the actual fallback`, async () => {
  const id = seed(db, 1); const content = short ? 'New brief content.' : longContent + ' Changed scope.';
  const result = await updateEntry(db, { entry_id: id, version: 1, content, compact_summary: 's'.repeat(601) }, null);
  const row = body(db, id);
  expect(row.content).toBe(content); expect(row.compact_summary).not.toContain('s'.repeat(601));
  expect(JSON.parse(row.metadata).compact_summary_source).toBe(short ? 'content_passthrough' : 'extractive');
  expect(result.warnings).toBeDefined();
  expect(result.warnings![0]).toContain(short ? 'short content is its own summary' : 'generated an extractive summary pending an agent summary');
});
test('[CHANGE T-B3] supersede inherits title/tags/triggers and reports all fourteen fields, default validity and asserted status', async () => {
  const id = seed(db, 1, { valid_at: '2026-01-01', epistemic_status: 'verified', preserve_until: '2027-01-01' });
  const result = await supersedeEntry(db, { entry_id: id, new_content: 'A changed thesis', reason: 'New evidence' }, null);
  const row = body(db, result.new_entry_id), report = result.successor_metadata!;
  expect(row.title).toBe('Old title'); expect(row.tags).toBe('["old"]'); expect(row.triggers).toBe('["old phrase"]');
  expect(row.valid_at).toBeNull(); expect(row.epistemic_status).toBe('asserted');
  expect(Object.keys(report).sort()).toEqual(['title','type','section','tags','triggers','subject_type','subject_id','confidence','confidence_source','epistemic_status','valid_at','injection_priority','foundational','preserve_until'].sort());
  for (const field of ['title','type','section','tags','triggers','subject_type','subject_id','confidence','confidence_source','preserve_until']) expect((report as any)[field].source).toBe('inherited');
  expect(report.valid_at).toEqual({ value: null, source: 'default' });
  expect(report.epistemic_status).toEqual({ value: 'asserted', source: 'default' });
});
test('[CHANGE T-B3] explicit successor fields include false and empty arrays with explicit sources', async () => {
  const id = seed(db, 1, { type: 'constraint', injection_priority: 'ALWAYS_LOADED', foundational: 1 });
  const input: any = { entry_id: id, new_content: longContent, reason: 'Replacement', type: 'observation', title: 'New title',
    section: 'New section', tags: [], triggers: [], subject_type: 'concept', subject_id: 'new-subject', confidence: 0.6,
    confidence_source: 'derived', epistemic_status: 'hypothesis', valid_at: '2026-02-01T01:00:00Z', injection_priority: 'ARCHIVE', foundational: false, preserve_until: '2026-02-02' };
  const result = await supersedeEntry(db, input, null);
  for (const field of Object.keys(result.successor_metadata!)) expect((result.successor_metadata as any)[field]).toEqual({ value: input[field], source: 'explicit' });
  const row = body(db, result.new_entry_id); expect(row.foundational).toBe(0); expect(row.tags).toBe('[]'); expect(row.triggers).toBe('[]'); expect(row.valid_at).toBe(input.valid_at);
});
test('[CHANGE T-B3] null predecessor title is derived and reported as default', async () => {
  const id = seed(db, 1, { title: null });
  const result = await supersedeEntry(db, { entry_id: id, new_content: 'Specific new heading\nBody', reason: 'Changed' }, null);
  expect(result.successor_metadata!.title).toEqual({ value: 'Specific new heading', source: 'default' });
});
test('[PRESERVE T-B3] differs-from-old tier preserves deliberate pins and rederives inherited defaults', async () => {
  const pinned = seed(db, 1, { injection_priority: 'ALWAYS_LOADED', foundational: 1 });
  const inherited = seed(db, 2, { injection_priority: 'SEARCH_AVAILABLE', foundational: 0 });
  const a = await supersedeEntry(db, { entry_id: pinned, new_content: 'New', reason: 'New', type: 'todo' }, null);
  const b = await supersedeEntry(db, { entry_id: inherited, new_content: 'Another', reason: 'New', type: 'constraint' }, null);
  expect(a.successor_metadata!.injection_priority.source).toBe('preserved'); expect(a.successor_metadata!.foundational.source).toBe('preserved');
  expect(b.successor_metadata!.injection_priority.source).toBe('re-derived'); expect(body(db, b.new_entry_id).foundational).toBe(1);
});
test('[CHANGE T-B3] valid_at-only edit records old/new history and leaves content/vector/status/attribution/confidence unchanged', async () => {
  const id = seed(db, 1, { valid_at: '2026-01-01', embedding_status: 'complete' }); vectorFor(db, id);
  recordVectorAttribution(db, 'vec_state_entries', body(db, id).id, 'cpu/q8', 'scalar');
  const vectorBefore = JSON.stringify(db.query('SELECT * FROM vec_state_entries').all());
  const attribution = JSON.stringify(db.query('SELECT * FROM vector_attribution').all());
  const provenance = provenanceRows(db); expect(provenanceCount(db, 'vec_state_entries')).toBe(1);
  const before = body(db, id);
  const result = await updateEntry(db, { entry_id: id, version: 1, valid_at: '2026-02-01' }, null);
  expect(provenanceRows(db)).toBe(provenance); // CP-stm-106 G1: a metadata edit keeps the vector eligible
  expect(result.fields_changed).toEqual(['valid_at']);
  const history = db.query<any, []>("SELECT old_value,new_value FROM state_history WHERE field_changed='valid_at'").get();
  expect(history).toEqual({ old_value: '2026-01-01', new_value: '2026-02-01' });
  for (const key of ['content','content_hash','embedding_status','confidence']) expect(body(db, id)[key]).toBe(before[key]);
  expect(JSON.stringify(db.query('SELECT * FROM vec_state_entries').all())).toBe(vectorBefore);
  expect(JSON.stringify(db.query('SELECT * FROM vector_attribution').all())).toBe(attribution);
  const after = snapshot(db);
  expect((await updateEntry(db, { entry_id: id, version: result.version, valid_at: '2026-02-01' }, null)).fields_changed).toEqual([]);
  expect(snapshot(db)).toBe(after);
  await updateEntry(db, { entry_id: id, version: result.version, title: 'Changed title' }, null);
  expect(body(db, id).valid_at).toBe('2026-02-01');
});
test('[CHANGE T-B4] version and validation errors keep verbatim message and recovery fields', async () => {
  const id = seed(db, 1);
  const result = JSON.parse(await tools(db).sams_update.execute({ entry_id: id, version: 99, title: 'No' }, ctx));
  expect(result).toEqual({ error: `VERSION_CONFLICT: Expected version 99, found version 1 for entry ${id}. Re-read entry and retry.`, code: 'VERSION_CONFLICT', current_version: 1 });
  const invalid = JSON.parse(await tools(db).sams_write.execute({ type: 'observation', content: '' }, ctx));
  expect(invalid.code).toBe('VALIDATION'); expect(invalid.field).toBe('content');
});
test('[PRESERVE T-B4] unexpected write failure propagates instead of becoming a business-error success', async () => {
  const id = seed(db, 1); db.close();
  await expect(tools(db).sams_update.execute({ entry_id: id, version: 1, title: 'No' }, ctx)).rejects.toThrow();
});
test('[CHANGE T-B5] identical content plus metadata preserves vector bytes, status and attribution', async () => {
  const id = seed(db, 1, { embedding_status: 'complete' }); vectorFor(db, id); recordVectorAttribution(db, 'vec_state_entries', body(db, id).id, 'cpu/q8', 'scalar');
  const v = JSON.stringify(db.query('SELECT * FROM vec_state_entries').all()), a = JSON.stringify(db.query('SELECT * FROM vector_attribution').all());
  const p = provenanceRows(db); expect(provenanceCount(db, 'vec_state_entries')).toBe(1);
  await updateEntry(db, { entry_id: id, version: 1, content: longContent, title: 'Quartznewe', tags: ['Newtagx'] }, null);
  expect(body(db, id).embedding_status).toBe('complete'); expect(JSON.stringify(db.query('SELECT * FROM vec_state_entries').all())).toBe(v); expect(JSON.stringify(db.query('SELECT * FROM vector_attribution').all())).toBe(a);
  expect(provenanceRows(db)).toBe(p); // CP-stm-106 G1: identical content keeps the vector eligible
});
test('[PRESERVE T-B5] metadata-only changes update FTS terms even without a content change', async () => {
  const id = seed(db, 1, { title: 'Quartzold', tags: '["Oldtagx"]' });
  await updateEntry(db, { entry_id: id, version: 1, content: longContent, title: 'Quartznewe', tags: ['Newtagx'] }, null);
  for (const term of ['Quartznewe','Newtagx']) expect(db.query(`SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH '${term}'`).all()).toHaveLength(1);
  for (const term of ['Quartzold','Oldtagx']) expect(db.query(`SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH '${term}'`).all()).toHaveLength(0);
});
test('[PRESERVE T-B5] actual content change replaces the vector and failed embedding removes stale attribution', async () => {
  const id = seed(db, 1, { embedding_status: 'complete' }); vectorFor(db, id);
  await updateEntry(db, { entry_id: id, version: 1, content: 'Genuinely changed content' }, attributedProvider(vector(0)));
  const v = db.query<any, []>('SELECT content_embedding FROM vec_state_entries').get().content_embedding;
  expect(new Float32Array(v.buffer, v.byteOffset, v.byteLength / 4)[0]).toBe(0);
  expect(body(db, id).embedding_status).toBe('complete');
  expect(db.query<any, []>('SELECT basis, input_sha256 IS NOT NULL AS hashed FROM vector_provenance').all()).toEqual([{ basis: 'produced', hashed: 1 }]);
  await updateEntry(db, { entry_id: id, version: body(db, id).version, content: 'Changed again' }, null);
  expect(body(db, id).embedding_status).toBe('pending'); expect(db.query('SELECT * FROM vec_state_entries').all()).toHaveLength(0);
  expect(provenanceCount(db, 'vec_state_entries')).toBe(0);
});

async function createVia(kind: string, compact_summary?: string, content = longContent): Promise<{ id: string; result: any }> {
  if (kind === 'write') { const result = await writeEntry(db, { type: 'observation', content, compact_summary, skip_audn: true }, null); return { id: result.entry_id, result }; }
  const a = seed(db, 1), b = seed(db, 2);
  if (kind === 'supersede') { const result = await supersedeEntry(db, { entry_id: a, new_content: content, reason: 'Changed', compact_summary }, null); return { id: result.new_entry_id, result }; }
  // Old base permits the merge, isolating summary behavior from the deliberate-age change.
  db.run("UPDATE state_entries SET created_at='2020-01-01' WHERE entry_id IN (?,?)", [a,b]);
  const result = await mergeEntries(db, { source_entry_ids: [a,b], content, compact_summary }, null); return { id: result.new_entry_id, result };
}
for (const kind of ['write','supersede','merge']) {
  test(`[CHANGE T-F1] ${kind} stores a supplied creation summary verbatim with agent_generated status`, async () => {
    const text = 'A faithful summary of this independent state.';
    const { id,result } = await createVia(kind, `  ${text}  `);
    expect(body(db,id).compact_summary).toBe(text); expect(JSON.parse(body(db,id).metadata).compact_summary_source).toBe('agent_generated'); expect(result.compact_summary_status).toBe('agent_generated');
  });
  for (const [label,summary] of [['overlong','s'.repeat(601)],['too-short','short'],['not-shorter',longContent]]) test(`[CHANGE T-F1] ${kind} ${label} summary creates pending extract with refusal warning`, async () => {
    const { id,result } = await createVia(kind, summary);
    expect(JSON.parse(body(db,id).metadata).compact_summary_source).toBe('extractive'); expect(result.compact_summary_status).toBe('pending'); expect(result.warnings).toBeDefined(); expect(result.warnings[0]).toContain('compact_summary not stored:'); expect(result.warnings[0]).toContain('SAMS stored an extract awaiting an agent summary.');
  });
  test(`[CHANGE T-F1] ${kind} short content wins over supplied summary and warns`, async () => {
    const { id,result } = await createVia(kind, 'A supplied summary.', 'Short content.');
    expect(body(db,id).compact_summary).toBe('Short content.'); expect(result.compact_summary_status).toBe('content_passthrough'); expect(result.warnings).toEqual(['compact_summary not stored: the entry is short enough to be its own summary.']);
  });
  for (const short of [false,true]) test(`[PRESERVE T-F1] ${kind} without supplied summary keeps ${short ? 'passthrough' : 'pending'} disposition`, async () => {
    const { id,result } = await createVia(kind, undefined, short ? 'Brief entry.' : longContent);
    expect(result.compact_summary_status).toBe(short ? 'content_passthrough' : 'pending'); expect(JSON.parse(body(db,id).metadata).compact_summary_source).toBe(short ? 'content_passthrough' : 'extractive');
  });
}
test('[CHANGE T-F1] creation and content-edit extract are unaltered prefixes preserving versions, filenames and whitespace', async () => {
  const content = 'Release v0.3.2 changes tools.ts.\n\n' + 'Evidence  qualifications and scope hold.\n'.repeat(60);
  const created = await writeEntry(db, { type: 'observation', content, skip_audn: true }, null);
  let extract = body(db,created.entry_id).compact_summary;
  expect(content.startsWith(extract)).toBe(true); expect(extract).toContain('v0.3.2'); expect(extract).toContain('tools.ts'); expect(extract).toContain('\n\n');
  const next = content + 'New evidence.';
  await updateEntry(db, { entry_id: created.entry_id, version: 1, content: next }, null);
  extract = body(db,created.entry_id).compact_summary; expect(next.startsWith(extract)).toBe(true); expect(extract).toContain('v0.3.2');
});
test('[PRESERVE G5 S-5] exactly 200 UTF16 characters pass through while 201 await a summary', () => {
  const content = 'x'.repeat(200), next = 'x'.repeat(201);
  expect(chooseCompactSummary(content)).toEqual({ summary: content, source: 'content_passthrough', status: 'content_passthrough', warnings: undefined });
  expect(chooseCompactSummary(next)).toMatchObject({ summary: next, source: 'extractive', status: 'pending' });
});
test('[PRESERVE G5 S-5] extracts cut only at a sentence boundary, not a filename dot', () => {
  const first = Array.from({ length: 60 }, (_, n) => `a${n}`).join(' ') + '.';
  const second = Array.from({ length: 60 }, (_, n) => n === 30 ? 'tools.ts' : `b${n}`).join(' ') + '.';
  const content = `${first} ${second}`, extract = generateCompactSummary(content);
  expect(extract).toBe(first); expect(content.charAt(extract.length)).toBe(' ');
});
test('[PRESERVE G5 S-5] punctuation-free and dotted-token-only content over 100 words retains the whole fallback', () => {
  const plain = Array.from({ length: 150 }, (_, n) => `w${n}`).join(' ');
  const dotted = Array.from({ length: 150 }, (_, n) => `file${n}.ts`).join(' ');
  expect(plain.length).toBeGreaterThan(200); expect(dotted.length).toBeGreaterThan(200);
  expect(generateCompactSummary(plain)).toBe(plain);
  expect(generateCompactSummary(dotted)).toBe(dotted);
});
test('[CHANGE T-F1] MCP accepts creation compact_summary without acquiring wrapper-only behavior', async () => {
  const mcp = createMCPTools({ db,readDb:db,embeddingProvider:null }).find(tool => tool.name==='sams_write')!;
  expect((mcp.inputSchema as any).properties.compact_summary).toBeDefined();
  const result: any = await mcp.handler({ type:'observation',content:longContent,compact_summary:'Faithful summary from the entry.',skip_audn:true });
  expect(result.compact_summary_status).toBe('agent_generated');
});

for (const cosine of [0.8,0.95]) test(`[CHANGE T-B6] cosine ${cosine} suggests deterministic summarized candidates, never similarity reinforcement`, () => {
  for (let n=1;n<=4;n++) { const id=seed(db,n,{ modified_at:`2026-01-0${n}` }); vectorFor(db,id,vector(cosine)); }
  const decision=checkAUDN(db,longContent,'nonmatching',vector(),{type:'observation',section:'Observations',...SPACE});
  expect(decision).toHaveProperty('similar_entries');
  expect(decision.action).toBe('MERGE_SUGGESTED'); expect(decision.similar_entries!.map(row=>row.entry_id)).toEqual([`${UUID}:4`,`${UUID}:3`,`${UUID}:2`]);
  expect(decision.similar_entries!.every(row=>row.arm==='cosine'&&row.compact_summary==='The previous faithful summary.'&&row.section==='Observations')).toBe(true);
});
for (const atBoundary of [true, false]) test(`[PRESERVE G5 S-5] cosine ${atBoundary ? 'exactly 0.75' : '0.74'} ${atBoundary ? 'is included' : 'is below admission'}`, () => {
  const exactVector = (...head: number[]) => { const value = new Float32Array(768); value.set(head); return value; };
  // Integer components give dot 3 / norm 4 = exactly .75, without vector(.75)'s rounding.
  const id = seed(db, 1);
  vectorFor(db, id, atBoundary ? exactVector(3, 2, 1, 1, 1) : exactVector(37, 33, 6, 2, 1, 1));
  const decision = checkAUDN(db, longContent, 'nonmatching', exactVector(1), { type: 'observation', section: 'Observations', ...SPACE });
  expect(decision.action).toBe(atBoundary ? 'MERGE_SUGGESTED' : 'CREATE');
  if (atBoundary) {
    expect(decision.similarity).toBe(0.75);
    expect(decision.similar_entries!.map(row => [row.entry_id, row.similarity, row.arm])).toEqual([[id, 0.75, 'cosine']]);
  }
});
for (const ratio of [0.7,0.97]) test(`[CHANGE T-B6] Jaccard ${ratio} suggests and exposes the active arm`, () => {
  const terms=Array.from({length:100},(_,n)=>`term${n}`); seed(db,1,{content:terms.slice(0,ratio*100).join(' ')});
  const result=checkAUDN(db,terms.join(' '),'nonmatching',null,{type:'observation',section:'Observations'});
  expect(result).toHaveProperty('similar_entries');
  expect(result.action).toBe('MERGE_SUGGESTED'); expect(result.similar_entries![0].arm).toBe('jaccard'); expect(result.similarity).toBeCloseTo(ratio,5);
});
for (const arm of ['cosine','jaccard']) test(`[CHANGE T-B6] Session Performance skips ${arm} similarity while Performance Patterns and section-only controls still suggest`, () => {
  const terms=Array.from({length:100},(_,n)=>`term${n}`), content=terms.join(' ');
  for (const [n,type,section] of [[1,'agent_state','Session Performance'],[2,'agent_state','Performance Patterns'],[3,'observation','Session Performance']] as const) {
    const id=seed(db,n,{type,section,content:terms.slice(0,97).join(' ')}); vectorFor(db,id,vector(0.99));
  }
  const emb=arm==='cosine'?vector():null;
  expect(checkAUDN(db,content,'missing',emb,{type:'agent_state',section:'Session Performance',...SPACE}).action).toBe('CREATE');
  for (const scope of [{type:'agent_state',section:'Performance Patterns'},{type:'observation',section:'Session Performance'}]) expect(checkAUDN(db,content,'missing',emb,{...scope,...SPACE}).action).toBe('MERGE_SUGGESTED');
});
test('[PRESERVE T-B6] normalized hash (including date-only difference) reinforces before any similarity exemption', async () => {
  for (const type of ['agent_state','observation'] as const) {
    const first=`${type} outcome 2026-01-01 was verified.`; const second=`${type} outcome 2026-02-02 was verified.`;
    const a=await writeEntry(db,{type,section:'Session Performance',content:first,skip_audn:true},null);
    const b=await writeEntry(db,{type,section:'Session Performance',content:second,compact_summary:'Never stored.'},null);
    expect(b.action).toBe('REINFORCE'); expect(b.entry_id).toBe(a.entry_id); expect(body(db,a.entry_id).content).toBe(first); expect(body(db,a.entry_id).times_derived).toBe(2);
  }
});
test('[CHANGE T-B6] suggestion keeps legacy field equality, logs only NO_OP and changes no state/history/lineage/counters', async () => {
  const id=seed(db,1); vectorFor(db,id,vector(0.95)); const before=body(db,id);
  const result=await writeEntry(db,{type:'observation',section:'Observations',content:longContent+'Different evidence.',compact_summary:'Not stored.'},attributedProvider());
  expect(result.action).toBe('MERGE_SUGGESTED'); const top=result.similar_entries![0];
  expect(result.similar_entry).toEqual({entry_id:top.entry_id,title:top.title,similarity:top.similarity,version:top.version});
  expect(body(db,id)).toEqual(before); expect(db.query('SELECT * FROM state_entries').all()).toHaveLength(1);
  expect(db.query('SELECT * FROM state_history').all()).toHaveLength(0); expect(db.query('SELECT * FROM state_lineage').all()).toHaveLength(0);
  expect((db.query<any, []>('SELECT action FROM write_audit_log').get()).action).toBe('NO_OP');
});
test('[PRESERVE T-B6] below-threshold, wrong type/section, invalidated and retired candidates cannot suggest', () => {
  for (const [n,fields] of [[1,{type:'guide'}],[2,{section:'Other'}],[3,{invalid_at:'2026-01-01'}],[4,{type:'context_consolidated'}],[5,{}]] as const) { const id=seed(db,n,fields); vectorFor(db,id,vector(n===5?0.3:0.99)); }
  expect(checkAUDN(db,'distinct content','missing',vector(),{type:'observation',section:'Observations',...SPACE}).action).toBe('CREATE');
});
test('[CHANGE T-B6] null-section and fewer-than-three suggestions retain the actual scope', () => {
  const id=seed(db,1,{section:null}); vectorFor(db,id,vector(0.95));
  const result=checkAUDN(db,'distinct content','missing',vector(),{type:'observation',section:null,...SPACE});
  expect(result.similar_entries).toHaveLength(1); expect(result.similar_entries![0].section).toBeNull();
});
test('[CHANGE T-B6] migrator declines a suggestion visibly; Session Performance creates and hash retry returns its ID', async () => {
  const classification:any={type:'observation',suggestedSection:'Observations',suggestedTags:[],confidence:0.9};
  const segment:any={headingHierarchy:['Heading'],content:longContent+'Extra',filePath:'C:/fixture/state.md',lineRange:[1,5]};
  const id=seed(db,1); vectorFor(db,id,vector(0.95));
  await expect(writeMigrationEntry(db,segment,classification,UUID,attributedProvider())).rejects.toThrow(`MERGE_SUGGESTED; top candidate ${id}`);
  const fresh=await writeMigrationEntry(db,segment,{...classification,type:'agent_state',suggestedSection:'Session Performance'},UUID,provider());
  expect(fresh).not.toBe(''); expect(await writeMigrationEntry(db,segment,{...classification,type:'agent_state',suggestedSection:'Session Performance'},UUID,provider())).toBe(fresh);
});

test('[CHANGE T-G] fresh sources merge and decoded tags/triggers union is first-seen and canonical', async () => {
  const a=seed(db,1,{tags:'["alpha","shared"]',triggers:'["multi word","shared phrase"]'}), b=seed(db,2,{tags:'["shared","beta"]',triggers:'["shared phrase","other multi word"]'});
  let result:any;
  await expect(mergeEntries(db,{source_entry_ids:['own-name:1','own-name:2'],content:'Merged state'},null)
    .then(value=>(result=value))).resolves.toHaveProperty('merge_generation',1);
  expect(JSON.parse(body(db,result.new_entry_id).tags)).toEqual(['alpha','shared','beta']);
  expect(JSON.parse(body(db,result.new_entry_id).triggers)).toEqual(['multi word','shared phrase','other multi word']);
  expect(JSON.parse(body(db,result.new_entry_id).metadata).merge_sources).toEqual([a,b]);
  expect(result.source_entries_invalidated).toEqual([a,b]); expect(result.lineage_ids).toHaveLength(2); expect(result.merge_generation).toBe(1);
});
for (const field of ['tags','triggers']) test(`[CHANGE T-G] explicit empty ${field} replaces only its own union`, async () => {
  const a=seed(db,1),b=seed(db,2,{tags:'["new"]',triggers:'["new phrase"]'});
  db.run("UPDATE state_entries SET created_at='2020-01-01'");
  const result=await mergeEntries(db,{source_entry_ids:[a,b],content:'Merged', [field]:[]} as any,null);
  const row=body(db,result.new_entry_id);
  expect(JSON.parse(row[field])).toEqual([]); expect(JSON.parse(row[field==='tags'?'triggers':'tags'])).toEqual(field==='tags'?['old phrase','new phrase']:['old','new']);
});
for (const reason of ['always_loaded','preserve_until']) test(`[CHANGE T-G] protection reports ${reason} and deliberate release permits the same merge`, async () => {
  const a=seed(db,1,reason==='always_loaded'?{injection_priority:'ALWAYS_LOADED'}:{preserve_until:'2999-01-01',injection_priority:'ALWAYS_LOADED'}), b=seed(db,2);
  const error=JSON.parse(await tools(db).sams_merge.execute({source_entry_ids:[a,b],content:'Merged'},ctx));
  expect(error.code).toBe('ENTRY_PROTECTED'); expect(error.protected_entries[0].reason).toBe(reason); expect(error.error).toContain(reason==='always_loaded'?'always-loaded; change its injection_priority':'preserve_until 2999-01-01');
  await updateEntry(db,{entry_id:a,version:body(db,a).version,injection_priority:'SEARCH_AVAILABLE',preserve_until:'2000-01-01'},null);
  expect((await mergeEntries(db,{source_entry_ids:[a,b],content:'Merged'},null)).source_entries_invalidated).toEqual([a,b]);
});
