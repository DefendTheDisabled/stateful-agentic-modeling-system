/** CP-stm-106 G-PERF follow-up: maintained coverage leaves no prepared statement behind on the caller's connection.
 * Bun keeps a connection's first 20 distinct `db.query` statements and finalizes only those on close; a later one is
 * finalized by garbage collection alone, and until then the closed connection keeps its database file open. 30239c9
 * prepared coverage's statements through `db.query`, which took a cross-project search's per-call connection past 20:
 * after the search the other project's sams.db could not be renamed (Windows EBUSY; temporary-connection-lifecycle).
 * - every statement the coverage module prepares is finalized before its call returns, on each path (build, replay,
 *   reference, a failing read) and for each exported entry point;
 * - on Windows, a per-call connection whose statement cache is already full releases its file once closed;
 * - a per-call search lease (openSearchProject) finalizes every statement prepared on it when it closes, so a remote
 *   search whose route prepares more than 20 distinct texts (meaning arm, word coverage, filter, presentation) also
 *   leaves the other project's file renamable.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database, type Statement } from 'bun:sqlite';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { spaceFromAttribution, storeVector, eligibleRowidsSql } from '../../src/embedding/vector-space.js';
import { coverage, coverageLogTriggerDefinitions, installCoverageLogTriggers, missingCoverageLogTriggers, observeCoverage,
  referenceCoverageCounts } from '../../src/embedding/vector-coverage.js';
import { openSearchProject, type SearchProject } from '../../src/core/search-scope.js';
import { installSearchCoverage } from '../../src/core/search-coverage-schema.js';
import { hybridSearch } from '../../src/read/search.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { fixture as homeFixture, federationFixture, seed as seedEntry, vector, UUID, OTHER, meta } from '../fixtures/cp084.js';
import { attestTestVectors, TEST_VECTOR_ATTRIBUTION } from '../fixtures/cp106-vectors.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { recordStatements } from '../fixtures/statement-recorder.js';

const ATTR = { binding: 'webgpu/fp16', modelArtifactManifest: 'cp106-model-a', tokenizerArtifactManifest: 'cp106-tokenizer-a' };
const SPACE = spaceFromAttribution(ATTR)!;
const TABLES = ['vec_state_entries', 'vec_project_files', 'vec_session_messages'] as const;
const SOURCE = { vec_state_entries: 'state_entries', vec_project_files: 'project_files', vec_session_messages: 'session_message_embeddings' } as const;
const unit = (seed: number) => { const v = new Float32Array(768); v[seed % 768] = 0.6; v[(seed * 7 + 1) % 768] = 0.8; return v; };
const windows = process.platform === 'win32' ? test : test.skip;
const open: Database[] = [];
afterEach(() => { observeCoverage(null); for (const db of open.splice(0)) db.close(); Bun.gc(true); });

function connect(path: string): Database {
  const db = new Database(path, { create: true }); open.push(db);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000');
  expect(loadExtensions(db).vecLoaded).toBe(true);
  return db;
}
let seed = 1;
const make = {
  vec_state_entries(db: Database): number {
    const content = `coverage statements state ${seed++}`;
    const rowid = Number(db.query(`INSERT INTO state_entries (entry_id,type,title,content,section,actor_type,confidence,epistemic_status,storage_strength,tags,injection_priority)
      VALUES (?,'observation','t',?,'s','agent',0.9,'verified',1,'[]','SEARCH_AVAILABLE')`).run(`home:${seed}`, content).lastInsertRowid);
    expect(storeVector(db, { table: 'vec_state_entries', rowid, sourceText: content, vector: unit(seed), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
    return rowid;
  },
  vec_project_files(db: Database): number {
    const content = `coverage statements file ${seed++}`;
    const fileId = Number(db.query(`INSERT INTO project_file_manifest (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
      VALUES (?,'f',0,0,'markdown','project_file','project','indexed')`).run(`f${seed}.md`).lastInsertRowid);
    const rowid = Number(db.query(`INSERT INTO project_files (file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end)
      VALUES (?,'s','h',0,?,'h',1,2)`).run(fileId, content).lastInsertRowid);
    expect(storeVector(db, { table: 'vec_project_files', rowid, sourceText: content, vector: unit(seed), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
    return rowid;
  },
  vec_session_messages(db: Database): number {
    const content = `coverage statements session ${seed++}`, id = `ses_statements_${seed}`;
    const rowid = Number(db.query(`INSERT INTO session_message_embeddings (session_id,message_index,chunk_index,role,content_hash,content_preview)
      VALUES (?,1,0,'user','h',?)`).run(id, content).lastInsertRowid);
    db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,?,1,0,?)').run(rowid, id, content);
    certifyTestSessions(db, [id]);
    expect(storeVector(db, { table: 'vec_session_messages', rowid, sourceText: content, vector: unit(seed), attribution: ATTR, path: 'scalar' })).toEqual({ stored: true });
    return rowid;
  },
} as const;
/** A file database with two vectors in each family; the writer stays open unless closed by the caller. */
function fixture(): { path: string; a: Database } {
  const dir = createIsolatedTestDir('cp106-coverage-statements'); mkdirSync(dir, { recursive: true });
  const path = join(dir, 'sams.db'), a = connect(path);
  initializeProjectDatabase(a); applyVecSchema(a);
  for (const [key, value] of Object.entries({ project_id: 'home', project_name: 'home', project_uuid: 'home', session_counter: '25' })) {
    a.query('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }
  for (const table of TABLES) { make[table](a); make[table](a); }
  return { path, a };
}

/** Statements prepared on `db` while `run` executes (through `prepare` or `query`), and whether `run` threw. */
function prepared(db: Database, run: () => unknown): { statements: Statement[]; failure: unknown } {
  const recorder = recordStatements(conn => conn === db);
  let failure: unknown;
  try { run(); } catch (error) { failure = error; } finally { recorder.restore(); }
  return { statements: recorder.statements, failure };
}
function expectFinalized(label: string, statements: Statement[]): void {
  expect(statements.length).toBeGreaterThan(0); // the path really prepared something
  expect({ label, unfinalized: statements.filter(s => !(s as any).isFinalized).length }).toEqual({ label, unfinalized: 0 });
}
const ids = (db: Database, table: string) => eligibleRowidsSql(db, table, SPACE);
/** The callers' read snapshot, opened by exec: Bun's 	ransaction() prepares its own control statements on the connection. */
function inSnapshot<T>(db: Database, run: () => T): T { db.exec('BEGIN'); try { return run(); } finally { db.exec('COMMIT'); } }

describe('CP-106 coverage finalizes every statement it prepares before returning', () => {
  test('build, replay and reference paths, every family and exported entry point', () => {
    const { path, a } = fixture();
    const events: string[] = [];
    observeCoverage((event, table) => events.push(`${event}:${table}`));
    for (const table of TABLES) {
      // A fresh connection per family: Bun's cache would hide a second prepare of the same text.
      const b = connect(path);
      const own = ids(b, table); // the caller's eligibility read is not this module's
      events.length = 0;
      const built = prepared(b, () => inSnapshot(b, () => coverage(b, table, own)));
      expect(built.failure).toBeUndefined(); expect(events).toEqual([`built:${table}`]);
      expectFinalized(`${table} build`, built.statements);
      make[table](a); // another connection's write: the next call replays the log and re-reads chunks
      const fresh = ids(b, table);
      events.length = 0;
      const replayed = prepared(b, () => inSnapshot(b, () => coverage(b, table, fresh)));
      expect(replayed.failure).toBeUndefined(); expect(events).toEqual([`replayed:${table}`]);
      expectFinalized(`${table} replay`, replayed.statements);
      expectFinalized(`${table} referenceCoverageCounts`, prepared(b, () => referenceCoverageCounts(b, table, fresh)).statements);
      // A missing source trigger: this family answers by the reference computation.
      a.exec(`DROP TRIGGER vcl_${table === 'vec_state_entries' ? 'state' : table === 'vec_project_files' ? 'files' : 'sessions'}_insert`);
      const later = ids(b, table);
      events.length = 0;
      const reference = prepared(b, () => inSnapshot(b, () => coverage(b, table, later)));
      expect(reference.failure).toBeUndefined(); expect(events).toEqual([`reference:${table}`]);
      expectFinalized(`${table} reference path`, reference.statements);
      expectFinalized(`${table} missingCoverageLogTriggers`, prepared(b, () => missingCoverageLogTriggers(b)).statements);
      expectFinalized(`${table} installCoverageLogTriggers`, prepared(b, () => installCoverageLogTriggers(b)).statements);
      expect(missingCoverageLogTriggers(a)).toEqual([]);
      expectFinalized(`${table} coverageLogTriggerDefinitions`, prepared(b, () => coverageLogTriggerDefinitions(b)).statements);
    }
  });

  test('a read failing inside coverage finalizes what it prepared and leaves no savepoint', () => {
    const { path } = fixture();
    const b = connect(path), own = ids(b, 'vec_project_files');
    const fault = new Error('fixture coverage read failure'), original = Database.prototype.prepare, statements: Statement[] = [];
    // One spy both records b's statements and makes the chunk read fail.
    const spy = spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database, sql: string, ...rest: any[]) {
      const statement = (original as any).call(this, sql, ...rest) as Statement;
      if (this !== b) return statement;
      statements.push(statement);
      if (!/FROM vec_project_files_chunks$/.test(sql.trim())) return statement;
      return new Proxy(statement, { get(target, key) {
        if (key === 'values') return () => { throw fault; };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } as any);
    let failure: unknown;
    try { coverage(b, 'vec_project_files', own); } catch (error) { failure = error; } finally { spy.mockRestore(); }
    const result = { failure, statements };
    expect(result.failure).toBe(fault);
    expectFinalized('failing read', result.statements);
    expect(b.inTransaction).toBe(false);
  });
});

describe('Windows: a per-call connection releases its file after coverage', () => {
  function renameAndRestore(path: string): void { renameSync(path, `${path}.moved`); renameSync(`${path}.moved`, path); }
  /** Bun 1.3.14 caches a connection's first 20 distinct `db.query` texts and finalizes only those on close. Bun 1.4.2
   * and 1.4.4 still cache 20 texts, but close() also finalizes the query statements the cache evicted, leaving raw
   * `prepare` statements as the only ones close() does not finalize; there the coverage checks below guard that
   * remaining case. The version test is calibrated on those three Buns only. */
  const CLOSE_LEAVES_EVICTED_QUERIES = Bun.version.startsWith('1.3.');
  /** Fills the rest of `db`'s 20-statement query cache without leaving an uncached statement: from here on every
   * distinct `db.query` text is one only garbage collection finalizes. On 1.4.2 and 1.4.4 close() finalizes those
   * too, so there is nothing to fill. */
  function fillQueryCache(db: Database): void {
    if (!CLOSE_LEAVES_EVICTED_QUERIES) return;
    for (let i = 0; ; i++) {
      const sql = `SELECT ${i} AS filler`, first = db.query(sql), again = db.query(sql);
      if (first !== again) { first.finalize(); again.finalize(); return; } // not cached: the cache is full
      if (i > 100) throw new Error('query cache never filled');
    }
  }
  for (const table of TABLES) {
    windows(`${table}: coverage on a full-cache read-only connection leaves the closed file renamable`, () => {
      const { path, a } = fixture();
      a.close(); Bun.gc(true);
      renameAndRestore(path); // positive control: setup holds nothing
      const b = new Database(path, { readonly: true });
      try {
        expect(loadExtensions(b).vecLoaded).toBe(true);
        const own = ids(b, table);
        fillQueryCache(b);
        const events: string[] = [];
        observeCoverage(event => events.push(event));
        const result = inSnapshot(b, () => coverage(b, table, own));
        expect(events).toEqual(['built']); expect(result.total).toBe(2);
      } finally { b.close(); }
      // Deliberately synchronous: no GC between close and rename.
      expect(() => renameAndRestore(path)).not.toThrow();
    });
  }
  windows('instrument calibration: one uncached statement keeps the closed file busy until finalized', () => {
    const { path, a } = fixture();
    a.close(); Bun.gc(true);
    const b = new Database(path, { readonly: true });
    fillQueryCache(b);
    // A statement close() leaves to garbage collection: past the full cache on Bun 1.3, a raw prepare on later Buns.
    const leakedSql = 'SELECT count(*) FROM state_entries';
    const leaked = CLOSE_LEAVES_EVICTED_QUERIES ? b.query(leakedSql) : b.prepare(leakedSql);
    expect(leaked.get()).toBeDefined();
    b.close();
    let failure: unknown;
    try { renameAndRestore(path); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ code: 'EBUSY' });
    leaked.finalize();
    expect(() => renameAndRestore(path)).not.toThrow();
  });
});

describe('per-call search leases finalize every statement prepared on them when they close', () => {
  function renameAndRestore(path: string): void { renameSync(path, `${path}.moved`); renameSync(`${path}.moved`, path); }
  /** A lease on a fixture file that 25 distinct query texts, a direct prepare and a transaction have used. */
  function usedLease(): { path: string; db: Database; recorded: Statement[]; raw: Statement } {
    const { path, a } = fixture();
    a.close(); Bun.gc(true);
    // Installed before the lease opens: watchStatements binds the lease's own prepare/query at open.
    const recorder = recordStatements(conn => conn.filename === path), recorded = recorder.statements;
    try {
      const lease = openSearchProject({ path: join(path, '..'), db_relative: 'sams.db' } as SearchProject)!;
      for (let i = 0; i < 25; i++) lease.db.query(`SELECT ${i} AS n FROM state_entries LIMIT 1`).all();
      const raw = lease.db.prepare('SELECT count(*) AS n FROM project_files');
      raw.get();
      lease.db.transaction(() => lease.db.query('SELECT 1 AS one').get())();
      return { path, db: lease.db, recorded, raw };
    } finally { recorder.restore(); }
  }
  test('every recorded statement is finalized by close (any platform)', () => {
    const { db, recorded, raw } = usedLease();
    expect(recorded.length).toBeGreaterThan(20);
    expect(recorded).toContain(raw); // the raw prepare, which close() alone would not finalize, is among them
    db.close();
    expect(recorded.filter(s => !(s as any).isFinalized).length).toBe(0);
  });
  windows('the closed lease leaves its file renamable without garbage collection', () => {
    const { path, db } = usedLease();
    db.close();
    expect(() => renameAndRestore(path)).not.toThrow();
  });
  windows('remote semantic state search with word coverage, a type filter and presentation releases the other file', async () => {
    const local = homeFixture().db, fed = federationFixture(), remote = fed.project('other', OTHER);
    try {
      meta(remote.db, 'session_counter', '100');
      seedEntry(remote.db, 1, { entry_id: `${OTHER}:1`, content: 'lease route original', type: 'observation' });
      const row = remote.db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(`${OTHER}:1`)!;
      remote.db.run("UPDATE state_entries SET embedding_status='complete' WHERE id=?", [row.id]);
      remote.db.run('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)', [row.id, vector()]);
      attestTestVectors(remote.db, 'vec_state_entries', [row.id]);
      installSearchCoverage(remote.db);
      remote.db.close(); Bun.gc(true);
      renameAndRestore(remote.dbPath); // positive control: setup holds nothing
      const stub: EmbeddingProvider = { dimensions: 768, modelId: EMBEDDING_MODEL_ID,
        async embedDocument() { throw new Error('unused'); }, async embedQuery() { return vector(); },
        async embedQueryAttributed(text: string) {
          return { vector: await this.embedQuery(text), binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION };
        } };
      const context = { session_index: 7, current_phase: null, project_id: 'own-name', project_uuid: UUID };
      const result = await hybridSearch(local, { query: 'zzqx unmatched', cross_project: true, project_ids: ['other'], type: 'observation' },
        stub, context, true, fed.fed, undefined, undefined, undefined, undefined, new Map());
      // Deliberately synchronous: no GC between the search and the rename.
      expect(() => renameAndRestore(remote.dbPath)).not.toThrow();
      expect(result.results.map(r => r.entry_id)).toEqual([`${OTHER}:1`]); // reached through the meaning arm
    } finally { Bun.gc(true); local.close(); fed.fed.close(); }
  });
});