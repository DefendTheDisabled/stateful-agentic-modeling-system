/** CP-stm-083 C1–C6: shared scope, own pipelines, truthful outcomes, readonly targets and wrapper boundaries. */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { openSearchProject, resolveSearchScope } from '../../src/core/search-scope.js';
import { hybridSearch, searchStateProject, type SearchTrace } from '../../src/read/search.js';
import { executeFileSearch, executeFileSearchAsync } from '../../src/files/search.js';
import { searchFileProject } from '../../src/files/search-snapshot.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS, writeEffectiveConfigSnapshot } from '../../src/plugin/config.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import type { SearchInput, SearchResult, FileSearchParams, EmbeddingProvider } from '../../src/types.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
import { attributeTestProvider, attestTestVectors, TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

const H = 'c0830000-0000-4000-8000-000000000001';
const A = 'c0830000-0000-4000-8000-000000000002';
const B = 'c0830000-0000-4000-8000-000000000003';
const context = { project_id: 'home-display', project_uuid: H, session_index: 9000, current_phase: 'caller-phase' };
const vector = (cos = 1, dimensions = 768) => { const v = new Float32Array(dimensions); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
let home: Database, a: Database, b: Database, fed: Database, root: string, homeRoot: string, aRoot: string, bRoot: string;
let vecAvailable: boolean;
function meta(db: Database, id: string, name: string, session = 9, phase = 'target-phase') {
  for (const [key, value] of Object.entries({ project_uuid: id, project_id: name, project_name: name,
    session_counter: String(session), current_phase: phase, migration_status: 'adopted' })) {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key, value);
  }
}
function state(db: Database, uuid: string, seq: number, content = 'quasar orchard', cos?: number) {
  const id = `${uuid}:${seq}`;
  const row = db.query<{ id: number }, any[]>(`INSERT INTO state_entries
    (entry_id,type,title,content,section,actor_type,actor_id,confidence,epistemic_status,tags,triggers,
     created_at,modified_at,created_session_index,last_useful_accessed_session_index,storage_strength,injection_priority)
    VALUES (?, 'observation', ?, ?, 'Target_%/child','user','author-A',0.8,'verified','["alpha","beta"]','["quasar"]',
      '2026-10-01 00:00:00','2026-10-01 00:00:00',2,5,1,'SEARCH_AVAILABLE') RETURNING id`).get(id, `entry ${seq}`, content)!;
  if (cos !== undefined) {
    db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(row.id, vector(cos));
    attestTestVectors(db, 'vec_state_entries', [row.id]);
  }
  return id;
}
function file(db: Database, path: string, content = 'quasar orchard', cos?: number, category = 'project_file', heading = 'Target heading') {
  const manifest = db.query<{ id: number }, any[]>(`INSERT INTO project_file_manifest
    (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
    VALUES (?, 'fixture',0,0,'markdown',?,'project','indexed') RETURNING id`).get(path, category)!;
  const chunk = db.query<{ id: number }, any[]>(`INSERT INTO project_files
    (file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end,embedding_status)
    VALUES (?,?,'fixture',0,?,?,1,2,'complete') RETURNING id`).get(manifest.id, path, content, heading)!;
  if (cos !== undefined) {
    db.query('INSERT INTO vec_project_files(rowid,chunk_embedding) VALUES (?,?)').run(chunk.id, vector(cos));
    attestTestVectors(db, 'vec_project_files', [chunk.id]);
  }
  return chunk.id;
}
const provider = (answer: Float32Array | null = vector()) => attributeTestProvider({ dimensions: 768, modelId: 'fixture',
  embedQuery: async (_query: string) => answer, embedDocument: async (_content: string) => answer });
const homeContext = () => ({ project_id: context.project_id, project_uuid: H, root: homeRoot });
function direct(input: SearchInput, ep: EmbeddingProvider | null = null, ready = false, federation: Database | null = fed) {
  return hybridSearch(home, input, ep, context, ready, federation);
}
const checksum = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
beforeEach(() => {
  root = createIsolatedTestDir('cp083-search-'); homeRoot = join(root, 'home'); aRoot = join(root, 'a'); bRoot = join(root, 'b');
  for (const path of [homeRoot, aRoot, bRoot]) mkdirSync(join(path, '.state'), { recursive: true });
  home = new Database(':memory:'); a = new Database(join(aRoot, '.state/sams.db'), { create: true }); b = new Database(join(bRoot, '.state/sams.db'), { create: true });
  vecAvailable = true;
  for (const db of [home, a, b]) { applySchema(db); const loaded = loadExtensions(db).vecLoaded; vecAvailable &&= loaded; if (loaded) applyVecSchema(db); }
  meta(home, H, 'home-name', 31, 'home-stored-phase'); meta(a, A, 'a-name', 9); meta(b, B, 'b-name', 39);
  home.query("UPDATE project_meta SET value='home-display' WHERE key='project_id'").run();
  mkdirSync(join(root, 'fed'), { recursive: true }); fed = openFederation(join(root, 'fed')); registerProject(fed, H, homeRoot, 'home-registry'); registerProject(fed, A, aRoot, 'a-name'); registerProject(fed, B, bRoot, 'b-name');
  fed.query("INSERT INTO project_groups(id,name) VALUES (1,'others'),(2,'with-home')").run();
  for (const [group, id] of [[1,A],[1,B],[2,H],[2,A]] as const) fed.query('INSERT INTO project_group_members(group_id,project_id) VALUES (?,?)').run(group, id);
  state(home,H,1); state(a,A,1); state(b,B,1); file(home,'home.md'); file(a,'a.md'); file(b,'b.md');
});
afterEach(() => { home.close(); a.close(); b.close(); fed.close(); Bun.gc(true); try { rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:20}); } catch { /* fixture owner retains Windows-locked scratch */ } });

const scopes: Array<[string, SearchInput, string[], string | undefined, unknown[]?]> = [
  ['default',{},['home-display'],undefined], ['false',{cross_project:false},['home-display'],undefined],
  ['empty',{project_ids:[]},['home-display'],undefined], ['false-empty',{cross_project:false,project_ids:[]},['home-display'],undefined],
  ['false-names',{cross_project:false,project_ids:['a-name']},['home-display'],'local',[{given:'a-name',reason:'cross_project_false'}]],
  ['false-group',{cross_project:false,project_group:'others'},['home-display'],'local',[{given:'others',reason:'cross_project_false'}]],
  ['empty-all',{cross_project:true,project_ids:[]},['home-display'],'local'],
  ['empty-group',{project_ids:[],project_group:'others'},['home-display'],'local',[{given:'others',reason:'project_ids_given'}]],
  ['named-name',{project_ids:['a-name']},[A],'named'], ['named-uuid',{project_ids:[A]},[A],'named'],
  ['home-uuid',{project_ids:[H]},['home-display'],'named'], ['home-display',{project_ids:['home-display']},['home-display'],'named'],
  ['home-local-name',{project_ids:['home-name']},['home-display'],'named'], ['home-registry-name',{project_ids:['home-registry']},['home-display'],'named'],
  ['repeat',{project_ids:['b-name',B,A,'a-name']},[B,A],'named'],
  ['ids-group',{project_ids:[A],project_group:'others'},[A],'named',[{given:'others',reason:'project_ids_given'}]],
  ['group-others',{project_group:'others'},[A,B],'named'], ['group-home',{project_group:'with-home'},['home-display',A],'named'],
  ['all',{cross_project:true},['home-display',A,B],'all'], ['unresolved',{project_ids:['missing']},[],'named'],
  ['unresolved-group',{project_group:'DTD'},[],'named'],
];
describe('shared precedence through state and both file entry points/native/bridge surfaces', () => {
  for (const [label, selection, expected, mode, ignored] of scopes) test(label, async () => {
    const stateOut = await direct({query:'quasar',max_results:20,...selection});
    const tools = createOpenCodeTools({db:home,readDb:home,embeddingProvider:null,vecAvailable:false,sessionManager:new SessionManager(),federationDb:fed,projectPath:homeRoot,sessionDb:null,resolvedConfig:CONFIG_DEFAULTS});
    const bridges = createMCPTools({db:home,readDb:home,embeddingProvider:null,vecAvailable:false,federationDb:fed,projectPath:homeRoot,resolvedConfig:CONFIG_DEFAULTS});
    const args = {query:'quasar',max_results:20,...selection};
    const ctx = {sessionID:'scope-session',messageID:'scope-message',agent:'build',directory:root,worktree:root,abort:new AbortController().signal,metadata:()=>{},ask:async()=>{}};
    const outputs = [stateOut,
      executeFileSearch(home,args as FileSearchParams,null,homeContext(),fed),
      await executeFileSearchAsync(home,args as FileSearchParams,null,homeContext(),fed),
      JSON.parse(await tools.file_search.execute(args as never,ctx as never)),
      await bridges.find(tool=>tool.name==='file_search')!.handler(args),
      JSON.parse(await tools.sams_search.execute(args as never,ctx as never)),
      await bridges.find(tool=>tool.name==='sams_search')!.handler(args)] as Array<any>;
    for (const out of outputs) {
      expect([...new Set(out.results.map((row:any)=>row.project_id))].sort()).toEqual([...expected].sort());
      if (mode === undefined) expect(out).not.toHaveProperty('sources');
      else {
        expect(out.sources.mode).toBe(mode);
        expect(out.sources.searched.map((source:any)=>source.project_id)).toEqual(expected);
        if (ignored) expect(out.sources.ignored).toEqual(ignored);
        if (!expected.length) expect(out.sources.not_searched).toEqual([{given:selection.project_ids?.[0]??selection.project_group,reason:'unresolved'}]);
      }
    }
  });
});

test('all equals UUID-named every active project, including an unregistered home, with bounded counts', async () => {
  for (let seq=2;seq<=8;seq++) state(a,A,seq);
  for (const registered of [true,false]) {
    if (!registered) { fed.query('DELETE FROM project_group_members WHERE project_id=?').run(H); fed.query('DELETE FROM projects WHERE id=?').run(H); }
    for (const query of ['quasar',undefined]) {
      const all = await direct({query,cross_project:true,max_results:2});
      const named = await direct({query,project_ids:[H,A,B],max_results:2});
      expect(all.results).toEqual(named.results); expect(all.total_matches).toBe(named.total_matches); expect(all.total_matches).toBeGreaterThan(all.results.length);
    }
    for (const run of [executeFileSearch,executeFileSearchAsync]) {
      const all = await run(home,{query:'quasar',cross_project:true,max_results:2},null,homeContext(),fed);
      const named = await run(home,{query:'quasar',project_ids:[H,A,B],max_results:2},null,homeContext(),fed);
      expect(all.results).toEqual(named.results); expect(all.total_matches).toBe(3); expect(all.total_matches).toBe(named.total_matches); expect(all.truncated).toBe(true); expect(all.truncated).toBe(named.truncated);
    }
  }
});

test('project_ids [] with cross_project true keeps the plain home page and reports the home count, not the page length', async () => {
  // Five home matches against a page of two: the row-2 count is the home search's own admitted count (5), where the retired
  // count was the length of the returned sub-page (2). The page itself is the plain local one.
  for (let seq=2;seq<=5;seq++) state(home,H,seq);
  for (const path of ['home-2.md','home-3.md','home-4.md','home-5.md']) file(home,path);
  const n = 2;
  const plain = await direct({query:'quasar',max_results:n}), emptyAll = await direct({query:'quasar',cross_project:true,project_ids:[],max_results:n});
  expect(plain).not.toHaveProperty('sources'); expect(plain.results).toHaveLength(n); expect(plain.total_matches).toBe(5);
  expect(emptyAll.results).toEqual(plain.results);
  expect(emptyAll.total_matches).toBe(5); expect(emptyAll.total_matches).toBeGreaterThan(emptyAll.results.length);
  expect(emptyAll.sources).toMatchObject({mode:'local',searched:[{project_id:'home-display',search:'keyword'}]});
  const blank = await direct({max_results:n}), blankAll = await direct({cross_project:true,project_ids:[],max_results:n});
  expect(blankAll.results).toEqual(blank.results); expect(blankAll.total_matches).toBe(5); expect(blankAll.total_matches).toBeGreaterThan(blankAll.results.length);
  expect(blankAll.sources).toMatchObject({mode:'local',searched:[{project_id:'home-display',search:'metadata'}]});
  for (const run of [executeFileSearch,executeFileSearchAsync]) {
    const plainFiles = await run(home,{query:'quasar',max_results:n},null,homeContext(),fed);
    const emptyFiles = await run(home,{query:'quasar',cross_project:true,project_ids:[],max_results:n},null,homeContext(),fed);
    expect(plainFiles).not.toHaveProperty('sources'); expect(plainFiles.total_matches).toBe(5); expect(plainFiles.truncated).toBe(true);
    expect(emptyFiles.results).toEqual(plainFiles.results);
    expect(emptyFiles.total_matches).toBe(5); expect(emptyFiles.total_matches).toBeGreaterThan(emptyFiles.results.length); expect(emptyFiles.truncated).toBe(true);
    expect(emptyFiles.sources).toMatchObject({mode:'local',searched:[{project_id:'home-display',search:'keyword'}]});
  }
});

test('shared-name expansion/dedup follows registry order; one failed registration is not hidden', async () => {
  fed.query('UPDATE projects SET name=? WHERE id IN (?,?)').run('shared',A,B);
  fed.query('UPDATE projects SET db_relative=? WHERE id=?').run('missing.db',A);
  const out = await direct({query:'quasar',project_ids:['shared','shared',B]});
  expect(out.results.map(row=>row.project_id)).toEqual([B]);
  expect(out.sources!.not_searched).toEqual([{given:'shared',project_id:A,project:'shared',reason:'unavailable'}]);
  expect(out.sources!.searched.map(row=>row.project_id)).toEqual([B]);
});

test('no federation reports unknown targets, all still searches home, and home aliases remain usable', async () => {
  for (const input of [{project_ids:['foreign']},{project_group:'others'}]) {
    const out = await direct({query:'quasar',...input},null,false,null); expect(out.results).toEqual([]);
    expect(out.sources!.not_searched).toEqual([{given:'project_ids' in input ? input.project_ids![0] : input.project_group,reason:'no_federation'}]);
  }
  const named = await direct({query:'quasar',project_ids:[H,'foreign']},null,false,null);
  expect(named.results.map(row=>row.project_id)).toEqual(['home-display']);
  const all = await direct({query:'quasar',cross_project:true},null,false,null);
  expect(all.sources!.not_searched).toEqual([{given:'*',reason:'no_federation'}]); expect(all.results.map(row=>row.project_id)).toEqual(['home-display']);
  for (const run of [executeFileSearch,executeFileSearchAsync]) {
    const out = await run(home,{query:'quasar',project_ids:['foreign']},null,homeContext(),null);
    expect(out.results).toEqual([]); expect(out.sources!.not_searched).toEqual([{given:'foreign',reason:'no_federation'}]);
  }
});

test('a home UUID that sorts after the targets stays first in all mode, while a group keeps registry order and named values the order given', async () => {
  // beforeEach's home UUID sorts before both targets, so "home first" and "registry order" coincide there. This separate fixture
  // gives home the LAST registry ID, so the three orders are distinguishable.
  const LATE = 'c0830000-0000-4000-8000-0000000000ff';
  mkdirSync(join(root, 'fed-late'), { recursive: true }); const late = new Database(':memory:'), fedLate = openFederation(join(root,'fed-late'));
  try {
    applySchema(late); meta(late,LATE,'late-name',31); late.query("UPDATE project_meta SET value='home-display' WHERE key='project_id'").run();
    state(late,LATE,1); file(late,'late.md');
    registerProject(fedLate,A,aRoot,'a-name'); registerProject(fedLate,B,bRoot,'b-name'); registerProject(fedLate,LATE,homeRoot,'late-registry');
    fedLate.query("INSERT INTO project_groups(id,name) VALUES (1,'with-late')").run();
    for (const id of [LATE,A]) fedLate.query('INSERT INTO project_group_members(group_id,project_id) VALUES (1,?)').run(id);
    const lateContext = {...context,project_uuid:LATE}, lateHome = {project_id:'home-display',project_uuid:LATE,root:homeRoot};
    const cases: Array<[string, SearchInput, string[]]> = [
      ['all', {cross_project:true}, ['home-display',A,B]],                   // home first, then registry order
      ['group with home', {project_group:'with-late'}, [A,'home-display']],  // members in registry order; home is not promoted
      ['named', {project_ids:[B,LATE,A]}, [B,'home-display',A]],             // exactly the order given, home where it was named
    ];
    for (const [label,selection,expected] of cases) {
      const outputs: any[] = [
        await hybridSearch(late,{query:'quasar',max_results:20,...selection},null,lateContext,false,fedLate),
        executeFileSearch(late,{query:'quasar',max_results:20,...selection} as FileSearchParams,null,lateHome,fedLate),
        await executeFileSearchAsync(late,{query:'quasar',max_results:20,...selection} as FileSearchParams,null,lateHome,fedLate),
      ];
      for (const out of outputs) {
        expect([label,...out.sources.searched.map((source:any)=>source.project_id)]).toEqual([label,...expected]);
        expect([label,...out.results.map((row:any)=>row.project_id)]).toEqual([label,...expected]); // equal scores: ties keep scope position
      }
    }
  } finally { late.close(); fedLate.close(); }
});

test('home address is still an exception; in-scope foreign addresses return without sources, out-of-scope/miss falls through', async () => {
  for (const query of ['home-name:1',`${H}:1`]) {
    const out = await direct({query,project_ids:[A]}); expect(out.results.map(row=>row.entry_id)).toEqual([`${H}:1`]); expect(out).not.toHaveProperty('sources');
  }
  for (const selection of [{project_ids:[A]},{cross_project:true}]) {
    const out = await direct({query:'a-name:1',...selection}); expect(out.results.map(row=>row.entry_id)).toEqual([`${A}:1`]); expect(out).not.toHaveProperty('sources');
  }
  const out = await direct({query:'a-name:1',project_ids:[B]}); expect(out.sources!.mode).toBe('named'); expect(out.results.every(row=>row.project_id===B)).toBe(true);
  const miss = await direct({query:'a-name:999',project_ids:[A]}); expect(miss.sources!.mode).toBe('named');
  fed.query('UPDATE projects SET name=? WHERE id IN (?,?)').run('shared',A,B);
  const ambiguous = await direct({query:'shared:1',project_ids:['shared']}); expect(ambiguous).toHaveProperty('sources');
  const disambiguated = await direct({query:`${A}:1`,project_ids:['shared']}); expect(disambiguated.results.map(row=>row.entry_id)).toEqual([`${A}:1`]); expect(disambiguated).not.toHaveProperty('sources');
  a.query("UPDATE state_entries SET invalid_at='2026-10-02 00:00:00',epistemic_status='superseded' WHERE entry_id=?").run(`${A}:1`);
  const archived = await direct({query:`${A}:1`,project_ids:[A]}); expect(archived.results[0]).toMatchObject({epistemic_status:'superseded',invalid_at:'2026-10-02 00:00:00'});
});

test('one query vector finds a target even with home vecAvailable=false; own target stored context/config, not caller context', async () => {
  expect(vecAvailable).toBe(true);
  const onlyMeaning = state(a,A,2,'aubergine specimen',0.99);
  const phaseWinner = state(a,A,3,'aubergine peer',0.90);
  for (let seq=4;seq<=17;seq++) state(a,A,seq,'botanical decoy');
  a.query("UPDATE state_entries SET storage_strength=1.05 WHERE entry_id NOT IN (?,?)").run(onlyMeaning,phaseWinner);
  a.query("UPDATE state_entries SET section='caller-phase',tags='[]' WHERE entry_id=?").run(onlyMeaning);
  a.query("UPDATE state_entries SET section='target-phase',tags='[]' WHERE entry_id=?").run(phaseWinner);
  writeEffectiveConfigSnapshot(a,{...CONFIG_DEFAULTS,utility_prior_mean:0.95,utility_prior_strength:30});
  const ep = provider(); const spy = spyOn(ep,'embedQuery'); let trace: SearchTrace | undefined;
  const input = {query:'unshared vocabulary',project_ids:[A],include_scoring:true,max_results:10};
  const out = await hybridSearch(home,input,ep,context,false,fed,{...CONFIG_DEFAULTS,utility_prior_mean:0.01},undefined,{trace:t=>{trace=t;}});
  expect(spy).toHaveBeenCalledTimes(1); expect(out.results[0].entry_id).toBe(phaseWinner); expect(out.sources!.searched[0].search).toBe('hybrid');
  const own = await searchStateProject(a,{...input,project_ids:undefined},null,{project_id:A,project_uuid:A,session_index:9,current_phase:'target-phase'},true,fed,undefined,undefined,undefined,{queryEmbedding:vector(),querySpace:TEST_VECTOR_SPACE});
  expect(out.results).toEqual(own.results); expect(out.total_matches).toBe(own.total_matches);
  let borrowedTrace: SearchTrace | undefined;
  const borrowed = await searchStateProject(a,input,null,{...context,project_id:A},true,fed,{...CONFIG_DEFAULTS,utility_prior_mean:0.01},undefined,{trace:t=>{borrowedTrace=t;}},{queryEmbedding:vector(),querySpace:TEST_VECTOR_SPACE});
  expect(trace!.project_traces![A].candidates.map(row=>row.importance_score)).not.toEqual(borrowedTrace!.candidates.map(row=>row.importance_score));
  expect(borrowed.results[0].entry_id).toBe(onlyMeaning); // A borrowed phase/counter/config must fail the own-order oracle.
  expect(borrowed.results[0].scoring_breakdown!.project_multiplier).toBe(1);
});

const compare = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
interface MetadataCandidate { row: SearchResult; position: number; order: number; modified: string }
/** The pages the dispatcher itself collects: one REAL metadata page per database, with the stored timestamp it keeps for each row. */
async function metadataPages(max: number): Promise<MetadataCandidate[]> {
  const targets: Array<[Database, { session_index: number; current_phase: string | null; project_id: string; project_uuid?: string }]> = [
    [home, context],
    [a, { project_id: A, project_uuid: A, session_index: 9, current_phase: 'target-phase' }],
    [b, { project_id: B, project_uuid: B, session_index: 39, current_phase: 'target-phase' }],
  ];
  const candidates: MetadataCandidate[] = [];
  for (const [position, [db, ctx]] of targets.entries()) {
    const keys = new Map<string, string>();
    const page = await searchStateProject(db, { max_results: max }, null, ctx, false, fed, undefined, undefined, undefined,
      { queryEmbedding: null, outcomes: new Map(), metadataSortKeys: keys });
    page.results.forEach((row, order) => candidates.push({ row, position, order, modified: keys.get(row.entry_id) ?? '' }));
  }
  return candidates;
}
/** The stated merge, and the two ways to get it wrong: the retired project-first order, and scope position alone. */
const mergeRules = {
  newestFirst: (x: MetadataCandidate, y: MetadataCandidate) => compare(y.modified, x.modified) || compare(x.row.project_id, y.row.project_id) || compare(x.row.entry_id, y.row.entry_id),
  projectThenOwnOrder: (x: MetadataCandidate, y: MetadataCandidate) => compare(x.row.project_id, y.row.project_id) || x.order - y.order,
  scopePositionThenOwnOrder: (x: MetadataCandidate, y: MetadataCandidate) => x.position - y.position || x.order - y.order,
};

test('metadata pages merge newest first across projects, then IDs; internal keys never escape', async () => {
  // Time order opposes registry order AND entry-ID order: the newest row is in the HIGHEST registry ID (B), home's row sits in the
  // middle, and the first registry ID (A) holds the oldest rows of the page. One baseline timestamp is shared by a row in every
  // project plus a second row in A, so the tie rule (project ID, then entry ID) is exercised on the same fixture.
  state(home,H,2); state(a,A,2); state(a,A,3); state(a,A,4); state(b,B,2);
  const stamp = (db: Database, entry: string, at: string) => db.query('UPDATE state_entries SET modified_at=? WHERE entry_id=?').run(at, entry);
  stamp(b,`${B}:2`,'2026-10-13 22:00:04'); stamp(home,`${H}:2`,'2026-10-13 22:00:03');
  stamp(a,`${A}:3`,'2026-10-13 22:00:02'); stamp(a,`${A}:2`,'2026-10-13 22:00:01');
  // Independent oracle: the CP's rule (modified_at descending, then project ID as rows carry it, then entry ID) over the STORED rows.
  const stored = (db: Database, publicId: string) => db.query<{ entry_id: string; modified_at: string }, []>(
    'SELECT entry_id, modified_at FROM state_entries WHERE invalid_at IS NULL').all().map(row => ({ ...row, project_id: publicId }));
  const order = [...stored(home,context.project_id),...stored(a,A),...stored(b,B)]
    .sort((x,y)=>compare(y.modified_at,x.modified_at)||compare(x.project_id,y.project_id)||compare(x.entry_id,y.entry_id)).map(row=>row.entry_id);
  expect(order).toEqual([`${B}:2`,`${H}:2`,`${A}:3`,`${A}:2`,`${A}:1`,`${A}:4`,`${B}:1`,`${H}:1`]); // newest B, then home, then A; ties: A:1, A:4, B:1, home
  const publicKeys = Object.keys((await direct({max_results:1})).results[0]).sort(); // the unchanged local blank-query row shape
  for (const selection of [{cross_project:true},{project_ids:[H,A,B]}]) for (const max_results of [2,3,order.length]) {
    const expected = order.slice(0,max_results);
    const out = await direct({...selection,max_results});
    expect(out.results.map(row=>row.entry_id)).toEqual(expected);
    expect(out.total_matches).toBe(order.length); // every matching row in the databases searched, never the page length
    expect(out.sources!.searched.map(source=>[source.project_id,source.search])).toEqual([['home-display','metadata'],[A,'metadata'],[B,'metadata']]);
    for (const row of out.results) {
      expect(Object.keys(row).sort()).toEqual(publicKeys); // exactly the public shape: no sort key of any name escapes
      for (const key of ['score','scoring_breakdown','highlight','modified_at','modified']) expect(row).not.toHaveProperty(key);
    }
    // The same merge applied to the REAL per-project pages: the stated rule reproduces the page, and both retired rules fail the very
    // assertion made above - the cut itself differs (different rows), not only their order.
    const candidates = await metadataPages(max_results);
    const pageBy = (rule: (x: MetadataCandidate, y: MetadataCandidate) => number) => [...candidates].sort(rule).slice(0,max_results).map(candidate=>candidate.row.entry_id);
    expect(pageBy(mergeRules.newestFirst)).toEqual(expected);
    for (const retired of [mergeRules.projectThenOwnOrder,mergeRules.scopePositionThenOwnOrder]) {
      expect(pageBy(retired)).not.toEqual(expected);
      if (max_results < order.length) expect(new Set(pageBy(retired))).not.toEqual(new Set(expected));
    }
  }
});

test('score ties use first scope position and retain native per-project order; one scoped project may contribute nothing', async () => {
  const out = await direct({query:'quasar',project_ids:[B,A],max_results:1}); expect(out.results[0].project_id).toBe(B);
  for (const run of [executeFileSearch,executeFileSearchAsync]) {
    const files = await run(home,{query:'quasar',project_ids:[B,A],max_results:1},null,homeContext(),fed); expect(files.results[0].project_id).toBe(B); expect(files.sources!.searched).toHaveLength(2);
  }
  const cc = await hybridSearch(home,{query:'quasar',project_ids:[B,A],max_results:1},null,context,false,fed,undefined,undefined,{cc:{alpha:0.3,lambda:0.5,kappa:0.000001}});
  expect(cc.results[0].project_id).toBe(B); expect(cc.results[0].score).not.toBe(out.results[0].score);
});

test('early returns attach empty searched only when the request requires sources', async () => {
  for (const selection of [{project_ids:[A]},{cross_project:true},{cross_project:false,project_ids:[A]}]) {
    for (const extra of [{query:'???'},{type:'context-consolidated' as never}]) { const out=await direct({...selection,...extra}); expect(out.results).toEqual([]); expect(out.sources!.searched).toEqual([]); }
    for (const run of [executeFileSearch,executeFileSearchAsync]) { const out=await run(home,{query:'',...selection},null,homeContext(),fed); expect(out.results).toEqual([]); expect(out.sources!.searched).toEqual([]); }
  }
  expect(await direct({query:'???'})).toEqual({results:[],total_matches:0});
});

for (const mode of ['local','named','all'] as const) test(`query inference error still fails the whole call (${mode}), absence/null are keyword`, async () => {
  const selection: SearchInput = mode==='local'?{}:mode==='named'?{project_ids:[A]}:{cross_project:true};
  const absent = await direct({query:'quasar',...selection});
  const noVector = await direct({query:'quasar',...selection},provider(null),true); expect(noVector.results).toEqual(absent.results);
  if (noVector.sources) expect(noVector.sources.searched.every(source=>source.search==='keyword')).toBe(true);
  const ep = attributeTestProvider({...provider(),embedQuery:async()=>{throw new Error('query-inference-fault');}});
  const attempts = spyOn(ep,'embedQuery');
  await expect(direct({query:'quasar',...selection},ep,true)).rejects.toThrow('query-inference-fault');
  await expect(executeFileSearchAsync(home,{query:'quasar',...selection},ep,homeContext(),fed)).rejects.toThrow('query-inference-fault');
  const asyncAttempts = attempts.mock.calls.length; expect(asyncAttempts).toBeGreaterThan(0); // the spy does observe asynchronous embedding
  // The synchronous entry point never embeds, even when handed a provider that would throw: a call into it would be an unhandled
  // rejection rather than a throw, so only the call count can show it. The count must not move.
  const sync = executeFileSearch(home,{query:'quasar',...selection},ep,homeContext(),fed); expect(sync.results.length).toBeGreaterThan(0);
  expect(attempts.mock.calls.length).toBe(asyncAttempts);
  // The same, with a provider that resolves: zero embeds and keyword-only sources for the synchronous call; the asynchronous call
  // with that same provider and request embeds exactly once (the positive control that makes "0" mean something).
  const counted = provider(), embeds = spyOn(counted,'embedQuery');
  const syncOut = executeFileSearch(home,{query:'quasar',...selection},counted,homeContext(),fed);
  expect(embeds).toHaveBeenCalledTimes(0); expect(syncOut.results.length).toBeGreaterThan(0);
  if (syncOut.sources) expect(syncOut.sources.searched.every(source=>source.search==='keyword')).toBe(true);
  await executeFileSearchAsync(home,{query:'quasar',...selection},counted,homeContext(),fed); expect(embeds).toHaveBeenCalledTimes(1);
});

for (const [name, pattern, failed] of [['keyword',/FROM state_entries_fts fts/,'keyword'],['meaning',/WITH nearest AS MATERIALIZED/,'meaning'],['importance',/SELECT imp\.\* FROM/,'importance']] as const) {
  for (const selection of [{project_ids:[A]},{project_ids:[H]},{cross_project:true},{cross_project:false,project_ids:[A]}]) test(`state list ${name} failure is reported with working results (${JSON.stringify(selection)})`, async () => {
    expect(vecAvailable).toBe(true);
    const original=Database.prototype.query; const spy=spyOn(Database.prototype,'query').mockImplementation(function(this:Database,sql:string){ if(pattern.test(sql)) throw new Error(`arm-${name}`); return original.call(this,sql); } as never);
    try { const out=await direct({query:'quasar',...selection},provider(),true); expect(out.results.length).toBeGreaterThan(0); for(const source of out.sources!.searched) expect(source.failed).toEqual([failed]); }
    finally {spy.mockRestore();}
  });
}

test('keyword failure with no vectors keeps importance-carried triggers; all ran lists failing means error, healthy empty means searched', async () => {
  a.exec('DROP TABLE state_entries_fts');
  const trigger=await direct({query:'quasar',project_ids:[A]}); expect(trigger.results.map(row=>row.entry_id)).toEqual([`${A}:1`]); expect(trigger.sources!.searched[0]).toMatchObject({search:'keyword',failed:['keyword']});
  const original=Database.prototype.query; const spy=spyOn(Database.prototype,'query').mockImplementation(function(this:Database,sql:string){ if(/SELECT imp\.\* FROM/.test(sql)) throw new Error('importance-fault'); return original.call(this,sql); } as never);
  try { const failed=await direct({query:'quasar',project_ids:[A]}); expect(failed.results).toEqual([]); expect(failed.sources!.searched).toEqual([]); expect(failed.sources!.not_searched![0].reason).toBe('error'); } finally{spy.mockRestore();}
  const healthy=await direct({query:'no matches whatsoever',project_ids:[B]}); expect(healthy.results).toEqual([]); expect(healthy.sources!.searched[0].search).toBe('keyword'); expect(healthy.sources).not.toHaveProperty('not_searched');
});

test('meaning healthy zero hits is hybrid; missing and wrong-sized vector tables are keyword, not failed', async () => {
  expect(vecAvailable).toBe(true);
  const zero=await direct({query:'quasar',project_ids:[A]},provider(),false); expect(zero.sources!.searched[0]).toMatchObject({search:'hybrid'}); expect(zero.sources!.searched[0]).not.toHaveProperty('failed');
  a.exec('DROP TABLE vec_state_entries');
  const missing=await direct({query:'quasar',project_ids:[A]},provider(),false); expect(missing.sources!.searched[0].search).toBe('keyword');
  a.exec('CREATE VIRTUAL TABLE vec_state_entries USING vec0(content_embedding float[3])');
  const wrong=await direct({query:'quasar',project_ids:[A]},provider(),false); expect(wrong.sources!.searched[0].search).toBe('keyword'); expect(wrong.sources!.searched[0]).not.toHaveProperty('failed');
});

test('file keyword prepare/execution faults preserve meaning, meaning faults preserve keyword, every arm failed means error', async () => {
  expect(vecAvailable).toBe(true); file(a,'meaning.md','aubergine specimen',0.9);
  for (const arm of ['keyword-prepare','keyword-execute','meaning','both'] as const) {
    const original=Database.prototype.query;
    const spy=spyOn(Database.prototype,'query').mockImplementation(function(this:Database,sql:string){
      const keyword=/FROM project_files_fts/.test(sql), meaning=/chunk_embedding MATCH/.test(sql);
      if ((arm==='keyword-prepare'||arm==='both')&&keyword || (arm==='meaning'||arm==='both')&&meaning) throw new Error(arm);
      const statement=original.call(this,sql);
      if(arm==='keyword-execute'&&keyword) return {...statement,all:()=>{throw new Error(arm);}};
      return statement;
    } as never);
    try {
      const out=await executeFileSearchAsync(home,{query:'quasar',project_ids:[A]},provider(),homeContext(),fed);
      if(arm==='both'){expect(out.results).toEqual([]);expect(out.sources!.not_searched![0].reason).toBe('error');}
      else {expect(out.results.length).toBeGreaterThan(0);expect(out.sources!.searched[0].failed).toEqual([arm==='meaning'?'meaning':'keyword']);expect(out.sources!.searched[0].search).toBe('hybrid');}
    }finally{spy.mockRestore();}
  }
});

test('file filters are target-relative, keep physical depth and own ranking, and empty filter skips inference', async () => {
  expect(vecAvailable).toBe(true);
  file(a,'docs/target.md','aubergine specimen',0.8,'spec','Target keep'); file(a,'outside.md','aubergine specimen',0.99,'project_file','Target keep');
  const ep=provider(); const spy=spyOn(ep,'embedQuery'); const input={query:'unshared vocabulary',project_ids:[A],file_category:'spec' as const,file_path_pattern:'docs/*',section_heading:'KEEP',max_results:1};
  const out=await executeFileSearchAsync(home,input,ep,homeContext(),fed);
  const own=searchFileProject(a,input,A,vector(),undefined,{querySpace:TEST_VECTOR_SPACE}); expect(out.results).toEqual(own.results);expect(out.total_matches).toBe(own.total_matches);expect(out.truncated).toBe(own.truncated); expect(out.results[0].file_path).toBe('docs/target.md');
  expect(spy).toHaveBeenCalledTimes(1);
  const empty=await executeFileSearchAsync(home,{...input,file_path_pattern:'missing/*'},ep,homeContext(),fed);expect(empty.results).toEqual([]);expect(empty.sources!.searched[0].search).toBe('keyword');expect(spy).toHaveBeenCalledTimes(1);
  a.query("INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status) VALUES ('empty.md','fixture',0,0,'markdown','spec','project','indexed')").run();
  const noChunks=await executeFileSearchAsync(home,{...input,file_path_pattern:'empty.md'},ep,homeContext(),fed);expect(noChunks.results).toEqual([]);expect(noChunks.sources!.searched[0].search).toBe('hybrid');expect(spy).toHaveBeenCalledTimes(2);
});

test('full state filters apply in the target on query/metadata, malformed tags do not throw, importance stays current-only', async () => {
  state(a,A,2);state(a,A,3);state(a,A,4);
  a.query("UPDATE state_entries SET tags='{broken' WHERE entry_id=?").run(`${A}:2`);
  a.query("UPDATE state_entries SET tags='[\"alpha\",\"alpha\",\"beta\"]',subject_type='subsystem',subject_id='target-subject' WHERE entry_id=?").run(`${A}:1`);
  a.query("UPDATE state_entries SET section='target_%/child' WHERE entry_id=?").run(`${A}:3`);
  a.query("UPDATE state_entries SET invalid_at='2026-10-02 00:00:00',epistemic_status='superseded' WHERE entry_id=?").run(`${A}:4`);
  for(const query of ['quasar',undefined]) {
    const out=await direct({query,project_ids:[A],section:'Target_%',tags:['alpha','alpha','beta'],since:'2026-09-30T19:00:00-05:00',
      actor_type:'user',actor_id:'author-A',confidence_min:0.7,epistemic_status:['verified'],subject_type:'subsystem',subject_id:'target-subject'});
    expect(out.results.map(row=>row.entry_id)).toEqual([`${A}:1`]);
  }
  let trace:SearchTrace|undefined;
  const archived=await hybridSearch(home,{query:'quasar',project_ids:[A],include_archived:true,include_scoring:true},null,context,false,fed,undefined,undefined,{trace:t=>{trace=t;}});
  expect(archived.results.find(row=>row.entry_id===`${A}:4`)!.invalid_at).toBe('2026-10-02 00:00:00');
  expect(trace!.project_traces![A].candidates.find(row=>row.entry_id===`${A}:4`)!.importance_rank).toBeNull();
  expect((await direct({query:'quasar',project_ids:[A],tags:['ALPHA']})).results).toEqual([]);
});

test('a blank query whose target count or page query fails is not_searched/error, never searched, while healthy projects stay searched', async () => {
  // The whole metadata query is the one list a blank query has, so losing its COUNT or its PAGE loses the project. This is the
  // project-level failure, not the best-effort per-row successor lookup (which leaves the row in place).
  state(a,A,2); state(b,B,2);
  const aMatches = a.query<{n:number},[]>('SELECT COUNT(*) AS n FROM state_entries').get()!.n;
  const faults = { count: /SELECT COUNT\(\*\) as cnt FROM state_entries se/, page: /ORDER BY se\.modified_at DESC, se\.entry_id ASC\s+LIMIT \?/ };
  // Faults only the statements of ONE target (A, by its database file, whichever handle opens it): home (in memory) and B stay healthy.
  const withFault = async <T>(pattern: RegExp, work: () => Promise<T>): Promise<T> => {
    const original = Database.prototype.query;
    const isA = (db: Database): boolean => {
      // The path the connection was opened with; `PRAGMA database_list`, through the unpatched method, if the handle does not carry it.
      const file = db.filename || (original.call(db,'PRAGMA database_list').all() as Array<{file:string}>)[0]?.file || '';
      return file.replace(/\\/g,'/').toLowerCase().endsWith('/a/.state/sams.db');
    };
    const spy = spyOn(Database.prototype,'query').mockImplementation(function(this: Database, sql: string){
      if (isA(this) && pattern.test(sql)) throw new Error('blank-metadata-fault');
      return original.call(this,sql);
    } as never);
    try { return await work(); } finally { spy.mockRestore(); }
  };
  const modes: Array<[string, SearchInput, string, string[]]> = [
    ['all', {cross_project:true}, 'a-name', ['home-display',A,B]],
    ['named', {project_ids:[A,B]}, A, [A,B]],
  ];
  for (const [label,selection,given,healthyIds] of modes) {
    const healthy = await direct({...selection,max_results:10});
    expect(healthy.sources!.searched.map(source=>[source.project_id,source.search])).toEqual(healthyIds.map(id=>[id,'metadata']));
    expect(healthy.sources).not.toHaveProperty('not_searched'); expect(healthy.results.some(row=>row.project_id===A)).toBe(true);
    // Confusable: the same injector aimed at an arm a blank query never runs (the keyword list) leaves the page untouched.
    expect(await withFault(/FROM state_entries_fts fts/, () => direct({...selection,max_results:10}))).toEqual(healthy);
    for (const [kind,pattern] of Object.entries(faults)) {
      const failed = await withFault(pattern, () => direct({...selection,max_results:10}));
      expect([label,kind,...failed.sources!.searched.map(source=>source.project_id)]).toEqual([label,kind,...healthyIds.filter(id=>id!==A)]); // A is never reported searched
      expect(failed.sources!.not_searched).toEqual([{given,project_id:A,project:'a-name',reason:'error'}]);
      expect(failed.results.some(row=>row.project_id===A)).toBe(false);
      expect(failed.results).toEqual(healthy.results.filter(row=>row.project_id!==A)); // the healthy projects' rows are unchanged
      expect(failed.total_matches).toBe(healthy.total_matches-aMatches);               // the failed project adds no count either
    }
  }
});

test('file healthy zero vectors, missing/wrong dimensions, target physical KNN depths and source-boundary failure preservation', async () => {
  expect(vecAvailable).toBe(true);
  const ep=provider(); const zero=await executeFileSearchAsync(home,{query:'quasar',project_ids:[A]},ep,homeContext(),fed);
  expect(zero.sources!.searched[0]).toMatchObject({search:'hybrid'});expect(zero.sources!.searched[0]).not.toHaveProperty('failed');
  a.exec('DROP TABLE vec_project_files');
  const missing=await executeFileSearchAsync(home,{query:'quasar',project_ids:[A]},ep,homeContext(),fed);expect(missing.sources!.searched[0].search).toBe('keyword');
  a.exec('CREATE VIRTUAL TABLE vec_project_files USING vec0(chunk_embedding float[3])');
  const wrong=await executeFileSearchAsync(home,{query:'quasar',project_ids:[A]},ep,homeContext(),fed);expect(wrong.sources!.searched[0].search).toBe('keyword');expect(wrong.sources!.searched[0]).not.toHaveProperty('failed');
  const calls:Array<{sql:string,k:number}>=[]; const original=Database.prototype.query;
  const capture=spyOn(Database.prototype,'query').mockImplementation(function(this:Database,sql:string){const statement=original.call(this,sql);if(!/chunk_embedding MATCH/.test(sql))return statement;return {all:(...args:any[])=>{calls.push({sql,k:args.at(-1)});return statement.all(...args);}};} as never);
  try {
    await executeFileSearchAsync(home,{query:'quasar',project_ids:[B],max_results:2},ep,homeContext(),fed);
    await executeFileSearchAsync(home,{query:'quasar',project_ids:[B],max_results:2,file_path_pattern:'*.md'},ep,homeContext(),fed);
    expect(calls.map(call=>call.k)).toEqual([12,6]); expect(calls[1].sql).toContain('rowid IN (SELECT');
  }finally{capture.mockRestore();}
  file(home,'semantic-home.md','aubergine specimen',0.99);
  const keywordFault=spyOn(home,'query').mockImplementation(((sql:string)=>{if(/FROM project_files_fts/.test(sql))throw new Error('plain-local-keyword-fault');return original.call(home,sql);}) as never);
  try {
    await expect(executeFileSearchAsync(home,{query:'quasar'},ep,homeContext(),fed)).rejects.toThrow('plain-local-keyword-fault');
    expect(()=>executeFileSearch(home,{query:'quasar'},ep,homeContext(),fed)).toThrow('plain-local-keyword-fault');
    const reported=await executeFileSearchAsync(home,{query:'quasar',cross_project:false,project_ids:[A]},ep,homeContext(),fed);
    expect(reported.results.length).toBeGreaterThan(0);expect(reported.sources!.searched[0]).toMatchObject({search:'hybrid',failed:['keyword']});
  }finally{keywordFault.mockRestore();}
});

test('sources root uses supplied home path and registry target paths, never process cwd; unknown home root omitted', async () => {
  for (const run of [executeFileSearch,executeFileSearchAsync]) {
    const out=await run(home,{query:'quasar',cross_project:true},null,homeContext(),fed);
    expect(out.sources!.searched.map(source=>[source.project_id,source.root])).toEqual([['home-display',homeRoot],[A,aRoot],[B,bRoot]]);
    const unknown=await run(home,{query:'quasar',project_ids:[H]},null,{project_id:'home-display',project_uuid:H},fed);expect(unknown.sources!.searched[0]).not.toHaveProperty('root');
  }
  const bridge=createMCPTools({db:home,readDb:home,embeddingProvider:null,federationDb:fed});
  const out:any=await bridge.find(tool=>tool.name==='file_search')!.handler({query:'quasar',project_ids:[H]});expect(out.sources.searched[0]).not.toHaveProperty('root');
});

test('the native file_search and a bridge configured with a project path publish that known home root, beside the registry roots', async () => {
  // The direct APIs are pinned above. Here the two wrappers must pass the root they were configured with into those APIs.
  const tools=createOpenCodeTools({db:home,readDb:home,embeddingProvider:null,sessionManager:new SessionManager(),federationDb:fed,projectPath:homeRoot,sessionDb:null,resolvedConfig:CONFIG_DEFAULTS});
  const bridges=createMCPTools({db:home,readDb:home,embeddingProvider:null,vecAvailable:false,federationDb:fed,projectPath:homeRoot,resolvedConfig:CONFIG_DEFAULTS});
  const ctx={sessionID:'root-session',messageID:'root-message',agent:'build',directory:root,worktree:root,abort:new AbortController().signal,metadata:()=>{},ask:async()=>{}};
  const roots=(out:any)=>out.sources.searched.map((source:any)=>[source.project_id,source.root]);
  const bridge=bridges.find(tool=>tool.name==='file_search')!;
  const nativeAll=JSON.parse(await tools.file_search.execute({query:'quasar',cross_project:true} as never,ctx as never));
  const bridgedAll:any=await bridge.handler({query:'quasar',cross_project:true});
  const nativeHome=JSON.parse(await tools.file_search.execute({query:'quasar',project_ids:[H]} as never,ctx as never));
  const bridgedHome:any=await bridge.handler({query:'quasar',project_ids:[H]});
  for (const out of [nativeAll,bridgedAll]) expect(roots(out)).toEqual([['home-display',homeRoot],[A,aRoot],[B,bRoot]]);
  for (const out of [nativeHome,bridgedHome]) expect(roots(out)).toEqual([['home-display',homeRoot]]);
  // Contrast: with no project path configured the bridge publishes no home root (it is never inferred from the working directory).
  const bare:any=await createMCPTools({db:home,readDb:home,embeddingProvider:null,federationDb:fed}).find(tool=>tool.name==='file_search')!.handler({query:'quasar',project_ids:[H]});
  expect(bare.sources.searched[0]).not.toHaveProperty('root');
});

test('old/missing targets never migrate/create/cache; readonly lease refuses writes and source bytes remain unchanged', async () => {
  const path=join(aRoot,'.state/sams.db'), before=checksum(path);
  const scope=resolveSearchScope(home,{project_ids:[A]},homeContext(),fed);const lease=openSearchProject(scope.projects[0])!;
  expect(()=>lease.db.query("INSERT INTO project_meta(key,value) VALUES ('forbidden','write')").run()).toThrow();lease.db.close();
  await direct({query:'quasar',project_ids:[A]});await executeFileSearchAsync(home,{query:'quasar',project_ids:[A]},null,homeContext(),fed);expect(checksum(path)).toBe(before);
  const oldPath=join(aRoot,'old.db');const old=new Database(oldPath,{create:true});old.exec('CREATE TABLE old_schema(value TEXT)');old.close();const oldBefore=checksum(oldPath);
  fed.query('UPDATE projects SET db_relative=? WHERE id=?').run('old.db',A);
  const oldOut=await direct({query:'quasar',project_ids:[A]});expect(oldOut.sources!.not_searched![0].reason).toBe('error');expect(checksum(oldPath)).toBe(oldBefore);
  const missingPath=join(bRoot,'never-created.db');fed.query('UPDATE projects SET db_relative=? WHERE id=?').run('never-created.db',B);
  const missing=executeFileSearch(home,{query:'quasar',project_ids:[B]},null,homeContext(),fed);expect(missing.sources!.not_searched![0].reason).toBe('unavailable');expect(existsSync(missingPath)).toBe(false);
});

test('native state and file sources lead the visible text, file rows sit one per line with their JSON unchanged, and file search records no retrieval', async () => {
  const tools=createOpenCodeTools({db:home,readDb:home,embeddingProvider:null,sessionManager:new SessionManager(),federationDb:fed,projectPath:homeRoot,sessionDb:null,resolvedConfig:CONFIG_DEFAULTS});
  const ctx={sessionID:'format-session',messageID:'format-message',agent:'build',directory:root,worktree:root,abort:new AbortController().signal,metadata:()=>{},ask:async()=>{}};
  const fileText=await tools.file_search.execute({query:'quasar',cross_project:true} as never,ctx as never);
  const fileOut=JSON.parse(fileText), fileLines=fileText.split('\n');
  // CP-081's output layout, now shared by file_search: counts and sources on the first line (the head a shortened output keeps),
  // then one compact row per line. The layout parser and error-JSON cases have their own tests; this pins the native wiring.
  expect(fileLines[0]).toContain('"sources"'); expect(fileLines[0]).toContain('"total_matches"');
  expect(fileLines.length).toBeGreaterThan(1);
  expect(fileLines.filter(line=>line.includes('"file_path"'))).toHaveLength(fileOut.results.length);
  expect(fileOut.results.length).toBeGreaterThan(1);
  // The JSON content is the search's own, unchanged by the layout (the four search fields; any additive health annotation is not compared).
  const searched = JSON.parse(JSON.stringify(await executeFileSearchAsync(home,{query:'quasar',cross_project:true},null,homeContext(),fed,CONFIG_DEFAULTS)));
  expect({sources:fileOut.sources,results:fileOut.results,total_matches:fileOut.total_matches,truncated:fileOut.truncated}).toEqual(searched);
  for(const db of [home,a,b]) expect(db.query('SELECT COUNT(*) AS n FROM injection_log').get()).toEqual({n:0});
  const stateText=await tools.sams_search.execute({query:'quasar',project_ids:[A]} as never,ctx as never);const out=JSON.parse(stateText);
  expect(stateText.split('\n')[0]).toContain('"sources"');expect(out.results.every((row:any)=>row.project_id===A)).toBe(true);
  expect(home.query('SELECT COUNT(*) AS n FROM injection_log').get()).toEqual({n:0});expect(a.query('SELECT COUNT(*) AS n FROM injection_log').get()).toEqual({n:1});
});
