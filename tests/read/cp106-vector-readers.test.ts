/** CP-stm-106 reader discriminants. Run unchanged with the production readers reverted to a8615f9.
 * The CP106 schema/store fixture stays identical in both arms; no absent-export/import is a red result.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { spaceFromAttribution, registerVectorSpace, storeVector, getEligibleVector, getEligibleVectors, meaningUsable, vectorFamilyPopulation } from '../../src/embedding/vector-space.js';
import { meaningCue } from '../../src/embedding/visibility.js';
import { hybridSearch, type SearchTrace } from '../../src/read/search.js';
import { executeFileSearchAsync } from '../../src/files/search.js';
import { sessionSearchDetailed, sessionSearchWithProject } from '../../src/session/session-access.js';
import { SESSION_SCOPE_OVERFETCH } from '../../src/session/session-search-snapshot.js';
import { readStartIndexEvidence } from '../../src/injection/start-index.js';
import { readSnapshotData } from '../../src/injection/snapshot-data.js';
import { applyGates } from '../../src/activation/scoring.js';
import { detectStimulusFromTurns } from '../../src/activation/stimulus.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { enterUnavailable, getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import * as oplog from '../../src/core/embedding-operational-log.js';
import type { EmbeddingProvider, QueryEmbeddingMissDetail } from '../../src/types.js';
import { checkAUDN } from '../../src/write/audn.js';
import { mergeEntries } from '../../src/write/tools.js';

const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'cp106-model-a', tokenizerArtifactManifest: 'cp106-tokenizer-a' };
const SPACE = spaceFromAttribution(ATTR)!;
const CPU = spaceFromAttribution({ ...ATTR, binding: 'cpu/q8' })!;
const QUERY = 'unshared query lexemes';
const CTX = { project_id: 'home', project_uuid: 'home', session_index: 25, current_phase: null };
const unit = (cos = 1) => { const v = new Float32Array(768); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
const databases: Database[] = [], roots: string[] = [];
let records: any[] = [];
beforeEach(() => {
  resetEmbeddingHealthForTests(); records = [];
  oplog.__setEmbeddingOplogSeamsForTests({ now: () => 1_000, fileBytes: () => 0, ensureDir: () => {},
    append: (_path, line) => { records.push(JSON.parse(line)); }, rotate: () => {}, discard: () => {} });
});
afterEach(() => {
  oplog.__setEmbeddingOplogSeamsForTests(null); resetEmbeddingHealthForTests();
  for (const db of databases.splice(0)) db.close();
  Bun.gc(true);
  roots.splice(0); // the supervisor owns/removes its marked run root after this child exits
});
function fixture(path = ':memory:'): Database {
  const db = new Database(path, { create: true }); databases.push(db);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000');
  initializeProjectDatabase(db); // whole manifest, not bare CORE_DDL
  expect(loadExtensions(db).vecLoaded).toBe(true); applyVecSchema(db);
  for (const [key, value] of Object.entries({ project_id: 'home', project_name: 'home', project_uuid: 'home', session_counter: '25' })) {
    db.query('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }
  return db;
}
function provider(options: { attributed?: boolean; attr?: typeof ATTR | null; miss?: QueryEmbeddingMissDetail; onCall?: () => void } = {}) {
  let calls = 0;
  const result = () => { calls++; options.onCall?.(); return options.miss ? null : unit(); };
  const p = { modelId: 'nomic-embed-text-v1.5', dimensions: 768, embeddingMode: 'gpu' as const,
    embedDocument: async () => unit(), embedQuery: async () => result(),
    ...(options.attributed === false ? {} : { embedQueryAttributed: async () => ({ vector: result(),
      binding: options.attr === null ? null : (options.attr ?? ATTR).binding,
      attribution: options.attr === undefined ? ATTR : options.attr, ...(options.miss ? { miss: options.miss } : {}) }) }) };
  return { p, calls: () => calls };
}
function state(db: Database, id: string, cosine = 0.8, section = 'selected', content = 'aubergine specimen'): number {
  const rowid = Number(db.query(`INSERT INTO state_entries
    (entry_id,type,title,content,section,actor_type,confidence,epistemic_status,storage_strength,tags,injection_priority)
    VALUES (?,'observation','specimen',?,?,'agent',0.9,'verified',1,'[]','SEARCH_AVAILABLE')`).run(id, content, section).lastInsertRowid);
  expect(storeVector(db, { table: 'vec_state_entries', rowid, sourceText: content, vector: unit(cosine), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
  return rowid;
}
function file(db: Database, path: string, cosine = 0.8, content = 'aubergine specimen'): number {
  const fileId = Number(db.query(`INSERT INTO project_file_manifest
    (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
    VALUES (?,'fixture',0,0,'markdown','project_file','project','indexed')`).run(path).lastInsertRowid);
  const rowid = Number(db.query(`INSERT INTO project_files
    (file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end)
    VALUES (?,'section','fixture',0,?,'heading',1,2)`).run(fileId, content).lastInsertRowid);
  expect(storeVector(db, { table: 'vec_project_files', rowid, sourceText: content, vector: unit(cosine), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
  return rowid;
}
function session(db: Database, id: string, cosine = 0.8, content = 'aubergine specimen', own = true): number {
  const rowid = Number(db.query(`INSERT INTO session_message_embeddings
    (session_id,message_index,chunk_index,role,content_hash,content_preview) VALUES (?,1,0,'user','hash',?)`).run(id, content).lastInsertRowid);
  db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,?,1,0,?)').run(rowid, id, content);
  if (own) certifyTestSessions(db, [id]);
  expect(storeVector(db, { table: 'vec_session_messages', rowid, sourceText: content, vector: unit(cosine), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
  return rowid;
}
function offspace(db: Database, table: string, rowid: number): void {
  registerVectorSpace(db, CPU);
  db.query('UPDATE vector_provenance SET space_id=? WHERE vec_table=? AND vec_rowid=?').run(CPU.spaceId, table, rowid);
}
function search(db: Database, p: EmbeddingProvider, family: 'r0f' | 'l1' | 'b2c' = 'b2c', extra: object = {}, trace?: (t: SearchTrace) => void) {
  return hybridSearch(db, { query: QUERY, max_results: 10, ...extra }, p, CTX, true, null, undefined, undefined, { family, trace });
}

function mergeFixture(db: Database, source_entry_ids: string[]) {
  // The source rows in these fixtures are inserted directly, not allocated by the writer.
  db.query("INSERT OR REPLACE INTO project_meta (key,value) VALUES ('entry_sequence','3000')").run();
  return mergeEntries(db, { source_entry_ids, content: 'A combined fixture entry with the selected evidence.' }, null);
}

describe('G-QUERY: native cuts and physical B2c populations', () => {
  test('U3R S-A: failed physical batch read reaches start checking; healthy and optional readers discriminate', async () => {
    const db = fixture(); const id = state(db, 'home:1', 0.99);
    state(db, 'home:2', 0.98);
    const data = readSnapshotData(db, '2026-10-25T00:00:00Z');
    expect(readStartIndexEvidence(db, data, data.rows, [], 'home', unit(), new Map(), [], SPACE).cosines.size).toBe(2);
    let injected = 0;
    const faulty = new Proxy(db, { get(target, key) {
      if (key === 'query') return (sql: string) => {
        if (sql.includes(' AS embedding FROM vec_state_entries')) { injected++; throw new Error('injected physical batch read'); }
        return target.query(sql);
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const out = readStartIndexEvidence(faulty, data, data.rows, [], 'home', unit(), new Map(), [], SPACE);
    expect(injected).toBe(1); expect(out.queryEvaluated).toBe(false);
    expect(out.meaning_skipped).toEqual({ reason: 'checking', scope: 'entries' }); expect(db.inTransaction).toBe(false);
    expect(() => getEligibleVectors(faulty, 'vec_state_entries', [id], SPACE)).toThrow('injected physical batch read');
    expect(getEligibleVector(faulty, 'vec_state_entries', id, SPACE)).toBeNull();
    db.exec('BEGIN');
    try { expect(() => getEligibleVectors(faulty, 'vec_state_entries', [id], SPACE)).toThrow(); expect(db.inTransaction).toBe(true); }
    finally { db.exec('ROLLBACK'); }
    expect(checkAUDN(faulty, 'different text', 'different hash', unit(), { type: 'observation', vectorSpace: SPACE }).action).toBe('CREATE');
    const merged = await mergeFixture(faulty, ['home:1', 'home:2']);
    expect(merged.new_entry_id).toBeTruthy();
    expect(merged.warning).toBeUndefined();
  });
  test('U3 M2: start and scoped readers execute eligibility a bounded number of times at 2000 entries', async () => {
    const db = fixture();
    db.transaction(() => { for (let i = 1; i <= 2000; i++) state(db, `home:${i}`, 0.99); })();
    const data = readSnapshotData(db, '2026-10-25T00:00:00Z');
    let executions = 0;
    const spies = (['query', 'prepare'] as const).map(method => {
      const original = db[method].bind(db);
      return spyOn(db, method).mockImplementation(((sql: string, ...args: any[]) => {
        const statement = (original as any)(sql, ...args);
        if (!/FROM vector_provenance p\b/.test(sql)) return statement;
        return new Proxy(statement, { get(target, property) {
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? (...params: any[]) => {
            if (property === 'get' || property === 'all' || property === 'run') executions++;
            return value.apply(target, params);
          } : value;
        } });
      }) as any);
    });
    try {
      const evidence = readStartIndexEvidence(db, data, data.rows, [], 'home', unit(), new Map(), [], SPACE);
      expect(evidence.cosines.size).toBe(2000); expect(executions).toBeGreaterThan(0); expect(executions).toBeLessThanOrEqual(4);
      executions = 0;
      const decision = checkAUDN(db, 'different text', 'different hash', unit(), { type: 'observation', section: 'selected', vectorSpace: SPACE });
      expect(decision.action).toBe('MERGE_SUGGESTED'); expect(executions).toBeGreaterThan(0); expect(executions).toBeLessThanOrEqual(4);
      executions = 0;
      const merged = await mergeFixture(db, data.rows.slice(0, 20).map(row => row.entry_id));
      expect(merged.new_entry_id).toBeTruthy();
      expect(merged.warning).toBeUndefined();
      expect(executions).toBeGreaterThan(0); expect(executions).toBeLessThanOrEqual(4);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });
  for (const family of ['r0f', 'l1', 'b2c'] as const) test(`${family}: provenance and scope intersect before k; ineligible crowd cannot consume slots`, async () => {
    const db = fixture(), { p } = provider();
    const target = state(db, 'home:1');
    const off = state(db, 'home:2', 0.999); offspace(db, 'vec_state_entries', off);
    state(db, 'home:3', 0.9999, 'excluded');
    db.transaction(() => {
      for (let i = 0; i < 40; i++) offspace(db, 'vec_state_entries', state(db, `home:${i + 10}`, 0.99));
    })();
    let trace!: SearchTrace;
    const out = await search(db, p, family, { max_results: 1, section: 'selected' }, t => { trace = t; });
    expect(out.results.map(r => r.entry_id)).toEqual(['home:1']);
    expect(trace.candidates.find(r => r.entry_id === 'home:1')?.semantic_similarity).toBeCloseTo(0.8, 5);
    if (family === 'b2c') {
      expect(trace.gathering?.eligible_vectors).toBe(1);
      expect(trace.gathering?.blocks_completed).toBe(1); // singleton physical block
    }
    // Confusable control: exactly the same retained vector becomes comparable once its provenance is admitted.
    db.query('UPDATE vector_provenance SET space_id=? WHERE vec_table=? AND vec_rowid=?').run(SPACE.spaceId, 'vec_state_entries', off);
    let admitted!: SearchTrace;
    await search(db, p, family, { max_results: 1, section: 'selected' }, t => { admitted = t; });
    expect(admitted.candidates.find(r => r.entry_id === 'home:2')?.semantic_similarity).toBeCloseTo(0.999, 5);
    expect(target).toBeGreaterThan(0);
  });

  test('B2c omits phantom provenance and excludes the unadmitted unknown cohort; a verdict admits only that cohort', async () => {
    const db = fixture(), { p } = provider();
    state(db, 'home:1'); const unknown = state(db, 'home:2', 0.99);
    db.query("UPDATE vector_provenance SET space_id='legacy-unknown@legacy',basis='legacy',input_sha256=NULL WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(unknown);
    state(db, 'home:3');
    db.query('DELETE FROM vec_state_entries WHERE rowid=3').run(); // provenance survives deliberately: phantom
    let trace!: SearchTrace;
    const first = await search(db, p, 'b2c', {}, t => { trace = t; });
    expect(first.results.map(r => r.entry_id)).toEqual(['home:1']); expect(trace.gathering?.eligible_vectors).toBe(1);
    db.query(`INSERT INTO vector_legacy_verdicts(vec_table,legacy_space_id,space_id,verdict,basis,decided_at)
      VALUES ('vec_state_entries','legacy-unknown@legacy',?,'admitted','fixture',datetime('now'))`).run(SPACE.spaceId);
    expect((await search(db, p)).results.map(r => r.entry_id)).toContain('home:2');
    db.query("UPDATE vector_legacy_verdicts SET verdict='refused'").run();
    expect((await search(db, p)).results.map(r => r.entry_id)).toEqual(['home:1']);
  });

  test('file cuts exclude provenance before filtered/unfiltered k, while words still return excluded vectors', async () => {
    const db = fixture(), { p } = provider(); file(db, 'target.md');
    for (let i = 0; i < 40; i++) offspace(db, 'vec_project_files', file(db, `crowd-${i}.md`, 0.99));
    for (const selection of [{}, { file_path_pattern: '*.md' }]) {
      const out = await executeFileSearchAsync(db, { query: QUERY, max_results: 1, ...selection }, p, 'home');
      expect(out.results.map(r => r.file_path)).toEqual(['target.md']);
    }
    const words = await executeFileSearchAsync(db, { query: 'aubergine', max_results: 50 }, p, 'home');
    expect(words.results).toHaveLength(41); expect(words.results.find(r => r.file_path === 'crowd-0.md')?.match_type).toBe('keyword');
  });

  test('session boundary/filter/overfetch compose ownership and provenance once, before k', async () => {
    const db = fixture(), { p } = provider(); session(db, 'target');
    for (let i = 0; i < 20; i++) offspace(db, 'vec_session_messages', session(db, `crowd-${i}`, 0.99));
    for (const allOwnVariant of ['boundary', 'filter', 'overfetch'] as const) {
      expect((await sessionSearchDetailed(db, db, p, { query: QUERY, limit: 1 }, undefined, { allOwnVariant })).results.map(r => r.session_id)).toEqual(['target']);
    }
    session(db, 'foreign', 0.9999, 'aubergine specimen', false); // ownership-only neighbour, not provenance-only
    expect((await sessionSearchDetailed(db, db, p, { query: QUERY, limit: 1 })).results[0]?.session_id).toBe('target');
    expect((await sessionSearchDetailed(db, db, p, { query: QUERY, limit: 1, session_id: 'target' })).results[0]?.session_id).toBe('target');
  });

  test('real orphan vectors exceed the overfetch margin but cannot displace an eligible session row', async () => {
    const db = fixture(), { p } = provider();
    const valid = session(db, 'target', 0.8, 'admitted content');
    const first = valid + 1, count = SESSION_SCOPE_OVERFETCH + 3;
    const insert = db.query('INSERT INTO vec_session_messages(rowid, content_embedding) VALUES (?, ?)');
    db.transaction(() => { for (let i = 0; i < count; i++) insert.run(first + i, unit()); })();
    // Control: physical nearest rows have no metadata or provenance, not simply a competing space.
    const nearest = db.query<{ rowid: number }, [Float32Array]>(
      'SELECT rowid FROM vec_session_messages WHERE content_embedding MATCH ? AND k = 1',
    ).get(unit())!.rowid;
    expect(nearest).toBeGreaterThanOrEqual(first);
    expect(nearest).toBeLessThan(first + count);
    for (const allOwnVariant of ['boundary', 'filter', 'overfetch'] as const) {
      const result = await sessionSearchDetailed(db, db, p, { query: 'noiseprobe', limit: 1 }, undefined, { allOwnVariant });
      expect(result.results.map(row => row.session_id)).toEqual(['target']);
    }
  });

  test('start lookup excludes stale/off-space retained vectors; no-query evaluation remains ordinary', () => {
    const db = fixture(); state(db, 'home:1'); const off = state(db, 'home:2', 0.99); offspace(db, 'vec_state_entries', off);
    const data = readSnapshotData(db, '2026-10-25T00:00:00Z');
    const evidence = readStartIndexEvidence(db, data, data.rows, [], 'home', unit(), new Map(), [], SPACE);
    expect([...evidence.cosines.keys()]).toEqual([1]); expect(evidence.queryEvaluated).toBe(true);
    const noQuery = readStartIndexEvidence(db, data, data.rows, [], 'home', null, new Map(), []);
    expect(noQuery.queryEvaluated).toBe(false); expect(noQuery).not.toHaveProperty('meaning_skipped');
  });
  test('U3 S4 row 10: merge coherence excludes ineligible vectors, with the identical admitted-vector control', async () => {
    for (const admitted of [false, true]) {
      const db = fixture(); state(db, 'home:1', 1); const other = state(db, 'home:2', 0);
      offspace(db, 'vec_state_entries', other);
      if (admitted) db.query("UPDATE vector_provenance SET space_id=? WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(SPACE.spaceId, other);
      const result = await mergeFixture(db, ['home:1', 'home:2']);
      expect(result.new_entry_id).toBeTruthy();
      if (admitted) expect(result.warning?.low_pairs).toEqual([{ entry_a: 'home:1', entry_b: 'home:2', similarity: 0 }]);
      else expect(result.warning).toBeUndefined();
    }
  });

  test('novelty never compares an ineligible context vector; admitting it restores suppression', () => {
    const db = fixture(); state(db, 'home:1', 1); const context = state(db, 'home:2', 1);
    db.query("INSERT INTO sessions(id,session_index,started_at) VALUES ('s',1,datetime('now'))").run();
    db.query("INSERT INTO injection_log(session_id,state_entry_id,injection_type,content_hash,still_in_context) VALUES ('s',?,'initial','hash',1)").run(context);
    offspace(db, 'vec_state_entries', context);
    const candidate = { id: 1, entry_id: 'home:1', type: 'observation', effective_activation: 0.9 } as any;
    const ctx = { session_id: 's' } as any, { p } = provider();
    expect(applyGates(db, [candidate], ctx, p, true)).toHaveLength(1);
    db.query("UPDATE vector_provenance SET space_id=? WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(SPACE.spaceId, context);
    expect(applyGates(db, [candidate], ctx, p, true)).toEqual([]);
  });

  test('Mode2 semantic stimulus filters provenance without enabling the default-off lane', async () => {
    const db = fixture(); state(db, 'home:1', 0.8); const off = state(db, 'home:2', 0.99); offspace(db, 'vec_state_entries', off);
    const turns = [{ turnIndex: 1, userMessage: QUERY, toolCallArgs: [], assistantProse: [], readToolOutputs: [] }];
    const { p } = provider(), ctx = { session_id: 's' } as any;
    const out = await detectStimulusFromTurns(db, turns, ctx, p, 'hybrid');
    expect(out.map(r => r.entry_id)).toEqual(['home:1']);
    const keywordOnly = await detectStimulusFromTurns(db, turns, ctx, p, 'trigger');
    expect(keywordOnly).toEqual([]);
  });
});

describe('G-FED: fresh per-project verdicts, no error mislabelling', () => {
  for (const kind of ['state', 'files', 'sessions'] as const) test(`U6 F-A ${kind}: orphan-heavy coverage is silent; real uncovered source rows still disclose`, async () => {
    const db = fixture(), { p } = provider();
    const table = kind === 'state' ? 'vec_state_entries' : kind === 'files' ? 'vec_project_files' : 'vec_session_messages';
    const column = kind === 'files' ? 'chunk_embedding' : 'content_embedding';
    const ids: number[] = [];
    for (let i = 1; i <= 20; i++) ids.push(kind === 'state' ? state(db, `home:${i}`)
      : kind === 'files' ? file(db, `target-${i}.md`) : session(db, `target-${i}`));
    for (let i = 1; i <= 40; i++) db.query(`INSERT INTO ${table}(rowid,${column}) VALUES (?,?)`).run(1000 + i, unit());
    const run = () => kind === 'state' ? search(db, p) : kind === 'files'
      ? executeFileSearchAsync(db, { query: QUERY }, p, 'home') : sessionSearchDetailed(db, db, p, { query: QUERY });
    expect(meaningUsable(db, table, SPACE)).toEqual({ usable: true, eligible: 20, total: 20 });
    expect(vectorFamilyPopulation(db, table, SPACE)).toMatchObject({ total: 20, eligible: 20, ineligible: 0, produced: 20 });
    const full = await run();
    expect(full).not.toHaveProperty('meaning_skipped'); expect(meaningCue(full)).toBeUndefined();
    for (const id of ids.slice(0, 3)) offspace(db, table, id);
    const partial = await run();
    expect(partial.meaning_skipped).toMatchObject({ partial: true });
    expect(meaningCue(partial)).toContain('covered only part');
    expect(vectorFamilyPopulation(db, table, SPACE)).toMatchObject({ total: 20, eligible: 17, ineligible: 3 });
    expect(db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n).toBe(60);
  });

  test('U3 S4 row 7: same-space, q8 and 384-dimension remotes disclose skipped meaning without failed; query once', async () => {
    const root = createIsolatedTestDir('cp106-fed-'); roots.push(root);
    const home = fixture(), fed = new Database(':memory:'); databases.push(fed);
    fed.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,path TEXT,db_relative TEXT,active INTEGER)');
    const remotes: Database[] = [];
    for (const name of ['good', 'different', 'old', 'partial', 'q8', 'small']) {
      const path = join(root, name); mkdirSync(path); const db = fixture(join(path, 'sams.db')); remotes.push(db);
      state(db, `${name}:1`, 0.8, 'selected', 'aubergine specimen'); file(db, `${name}.md`);
      fed.query('INSERT INTO projects VALUES (?,?,?,?,1)').run(name, name, path, 'sams.db');
    }
    const other = spaceFromAttribution({ ...ATTR, modelArtifactManifest: 'other-exact-files' })!;
    registerVectorSpace(remotes[1], other); remotes[1].query('UPDATE vector_table_spaces SET space_id=?').run(other.spaceId);
    remotes[2].exec('DROP TABLE vector_legacy_verdicts'); // old shape: no migration, no inferred binding admission
    const legacy = state(remotes[3], 'partial:2', 0.99);
    remotes[3].query("UPDATE vector_provenance SET space_id='legacy-unknown@legacy',basis='legacy',input_sha256=NULL WHERE vec_table='vec_state_entries' AND vec_rowid=?").run(legacy);
    remotes[3].query(`INSERT INTO vector_legacy_verdicts(vec_table,legacy_space_id,space_id,verdict,basis,decided_at)
      VALUES ('vec_state_entries','legacy-unknown@legacy',?,'refused','fixture',datetime('now'))`).run(SPACE.spaceId);
    registerVectorSpace(remotes[4], CPU); remotes[4].query('UPDATE vector_table_spaces SET space_id=?').run(CPU.spaceId);
    remotes[5].exec('DROP TABLE vec_state_entries; CREATE VIRTUAL TABLE vec_state_entries USING vec0(content_embedding float[384])');
    const { p, calls } = provider();
    const out = await hybridSearch(home, { query: 'aubergine', cross_project: true, max_results: 20 }, p, CTX, true, fed);
    expect(calls()).toBe(1);
    const sources = new Map(out.sources!.searched.map(s => [s.project, s]));
    expect(sources.get('good')).not.toHaveProperty('meaning');
    expect(sources.get('different')).toMatchObject({ search: 'keyword', meaning: { status: 'skipped', reason: 'model_files_differ' } });
    expect(sources.get('old')).toMatchObject({ search: 'keyword', meaning: { status: 'skipped', reason: 'not_migrated' } });
    expect(sources.get('partial')).toMatchObject({ search: 'hybrid', meaning: { status: 'partial', reason: 'legacy_refused' } });
    expect(sources.get('q8')).toMatchObject({ search: 'keyword', meaning: { status: 'skipped', reason: 'space_mismatch' } });
    expect(sources.get('small')).toMatchObject({ search: 'keyword', meaning: { status: 'skipped' } });
    for (const source of sources.values()) expect(source.failed ?? []).not.toContain('meaning');
    const files = await executeFileSearchAsync(home, { query: 'aubergine', cross_project: true }, p, 'home', fed);
    expect(files.sources!.searched.find(s => s.project === 'old')).toMatchObject({ search: 'keyword', meaning: { reason: 'not_migrated' } });
    expect(files.sources!.searched.find(s => s.project === 'good')).not.toHaveProperty('meaning');
  });

  test('a contrary WAL-only provenance commit is visible next call; no process-local verdict cache', async () => {
    const root = createIsolatedTestDir('cp106-wal-'); roots.push(root); const path = join(root, 'sams.db');
    const db = fixture(path); state(db, 'home:1');
    const peer = new Database(path); databases.push(peer); peer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const { p } = provider(); expect((await search(db, p)).results).toHaveLength(1);
    peer.query("DELETE FROM vector_provenance WHERE vec_table='vec_state_entries'").run();
    const out = await search(db, p); expect(out.results).toEqual([]); expect(out.meaning_skipped).toMatchObject({ reason: 'checking', scope: 'entries' });
    expect(peer.query('PRAGMA wal_checkpoint(PASSIVE)').get()).not.toBeNull();
  });

  test('partial disclosure starts at ten percent excluded, not at one missing neighbour', async () => {
    const db = fixture(), { p } = provider();
    for (let i = 1; i <= 100; i++) state(db, `home:${i}`);
    for (let i = 1; i <= 9; i++) offspace(db, 'vec_state_entries', i);
    expect(await search(db, p)).not.toHaveProperty('meaning_skipped');
    offspace(db, 'vec_state_entries', 10);
    expect((await search(db, p)).meaning_skipped).toMatchObject({ scope: 'entries', partial: true });
  });
});

describe('G-QLAT reader reports: exact-call misses, not inferred realm history', () => {
  for (const kind of ['state', 'files', 'sessions'] as const) test(`${kind}: provider without attribution is refused; healthy attributed control retains output shape`, async () => {
    const db = fixture(); state(db, 'home:1'); file(db, 'target.md'); session(db, 'target');
    const run = async (p: EmbeddingProvider): Promise<any> => kind === 'state' ? search(db, p)
      : kind === 'files' ? executeFileSearchAsync(db, { query: QUERY }, p, 'home') : sessionSearchDetailed(db, db, p, { query: QUERY });
    const healthy = await run(provider().p); expect(healthy.results).toHaveLength(1); expect(healthy).not.toHaveProperty('meaning_skipped');
    const refused = await run(provider({ attributed: false }).p);
    expect(refused.results).toEqual([]); expect(refused.meaning_skipped).toEqual({ reason: 'query_embedding_missed', detail: 'refused' });
    const noManifest = await run(provider({ attr: null }).p);
    expect(noManifest.results).toEqual([]); expect(noManifest.meaning_skipped?.detail).toBe('refused');
    const cpuOnGpu = await run(provider({ attr: { ...ATTR, binding: 'cpu/q8' } }).p);
    expect(cpuOnGpu.results).toEqual([]); expect(cpuOnGpu.meaning_skipped?.detail).toBe('refused');
  });
  for (const detail of ['timeout', 'queue_full', 'refused'] as const) test(`${detail}: realm becoming unavailable during this call cannot suppress its loss report`, async () => {
    const db = fixture(); state(db, 'home:1', 1, 'selected', QUERY);
    const { p } = provider({ miss: detail, onCall: () => { enterUnavailable('broker_unavailable', 7, 1, { brokerReason: detail === 'refused' ? 'unreachable' : detail }); } });
    const out = await search(db, p);
    expect(out.results).toHaveLength(1); expect(out.meaning_skipped).toEqual({ reason: 'query_embedding_missed', detail });
    expect(getEmbeddingAvailability().available).toBe(false); // wrapper may ALSO attach semantic_unavailable
    const again = await search(db, p);
    expect(again).not.toHaveProperty('meaning_skipped'); expect(again.semantic_unavailable?.reason).toBe('broker_unavailable');
  });
  test('abandonment is a query-only miss; delayed refusal remains free to open its own episode', async () => {
    const db = fixture(); state(db, 'home:1', 1, 'selected', QUERY);
    const out = await search(db, provider({ miss: 'service_starting' }).p);
    expect(out.meaning_skipped).toEqual({ reason: 'query_embedding_missed', detail: 'service_starting' });
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    enterUnavailable('broker_unavailable', 9, 1, { brokerReason: 'unreachable' }); // establishment settles later
    expect(getEmbeddingAvailability().available).toBe(false);
    expect((await search(db, provider({ miss: 'refused' }).p))).not.toHaveProperty('meaning_skipped');
  });
  test('100 misses in one minute produce one counted, content-free record; healthy calls and pre-existing outages add none', async () => {
    const db = fixture(); state(db, 'home:1');
    const { p } = provider({ miss: 'service_starting' });
    for (let i = 0; i < 100; i++) await search(db, p);
    (oplog as typeof oplog & { flushQueryEmbeddingMisses?: () => void }).flushQueryEmbeddingMisses?.();
    const missed = records.filter(r => r.event === 'query_embedding_missed');
    expect(missed).toHaveLength(1); expect(missed[0]).toMatchObject({ kind: 'sams_search', count: 100, detail: { service_starting: 100 } });
    expect(JSON.stringify(records)).not.toContain(QUERY);
    const count = missed.length;
    await search(db, provider().p); enterUnavailable('broker_unavailable', 9, 1);
    await search(db, p); (oplog as typeof oplog & { flushQueryEmbeddingMisses?: () => void }).flushQueryEmbeddingMisses?.();
    expect(records.filter(r => r.event === 'query_embedding_missed')).toHaveLength(count);
  });
  test('session current wrapper carries query-only loss without changing healthy array shape', async () => {
    const db = fixture(); session(db, 'target');
    const healthy = await sessionSearchWithProject(db, db, provider().p, { query: QUERY }, { scope: 'current' } as any, null);
    expect(Array.isArray(healthy)).toBe(true);
    const missed = await sessionSearchWithProject(db, db, provider({ miss: 'service_starting' }).p, { query: QUERY }, { scope: 'current' } as any, null);
    expect(missed).toMatchObject({ results: [], meaning_skipped: { reason: 'query_embedding_missed', detail: 'service_starting' } });
  });
});
