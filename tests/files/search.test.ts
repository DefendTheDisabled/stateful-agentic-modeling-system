/**
 * Tests for file_search Tool Implementation (§5.9)
 * Including cross-project federation fan-out (§5.4)
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { processFile } from '../../src/files/indexer.js';
import { executeFileSearch, executeFileSearchAsync } from '../../src/files/search.js';
import { searchFileProject } from '../../src/files/search-snapshot.js';
import type { FileSearchParams, FileSearchOutput } from '../../src/types.js';
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { samsDebug } from '../../src/core/debug.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, VEC0_MAX_K } from '../../src/constants.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

let db: Database;
let testDir: string;

const catSuffix = DEFAULT_FILE_CATEGORY_SUFFIXES;
const authPat = DEFAULT_FILE_AUTHORITY_PATTERNS;

function indexFile(name: string, content: string) {
  writeFileSync(join(testDir, name), content);
  processFile(db, testDir, name, catSuffix, authPat, [], null);
}

/** Helper: index a file into a specific database and directory */
function indexFileInDb(targetDb: Database, targetDir: string, name: string, content: string) {
  writeFileSync(join(targetDir, name), content);
  processFile(targetDb, targetDir, name, catSuffix, authPat, [], null);
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  testDir = createIsolatedTestDir('files-search-');
  mkdirSync(join(testDir, 'docs'), { recursive: true });
});

afterEach(() => {
  db.close();
  if (existsSync(testDir)) {
    rmSync(testDir, { recursive: true, force: true });
  }
});

// ─── Basic FTS5 Search ───────────────────────────────────────

describe('FTS5-only search (no embedding provider)', () => {
  test('returns keyword results', () => {
    indexFile('docs/scoring.md', '# Scoring Pipeline\nThe scoring pipeline computes relevance scores.');
    indexFile('docs/injection.md', '# Injection System\nThe injection system delivers content.');

    const result = executeFileSearch(db, { query: 'scoring pipeline' }, null, 'test-project');
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].file_path).toBe('docs/scoring.md');
    expect(result.results[0].match_type).toBe('keyword');
  });

  test('match_type is keyword when no vec0', () => {
    indexFile('test.md', '# Architecture\nSystem architecture design');
    const result = executeFileSearch(db, { query: 'architecture' }, null, 'test-project');
    expect(result.results.length).toBeGreaterThan(0);
    for (const r of result.results) {
      expect(r.match_type).toBe('keyword');
    }
  });
});

// ─── CP-050: file_search_max_results from config (1e) ───────

describe('CP-050: file_search_max_results from config', () => {
  test('config cap applies when per-call max_results is omitted', () => {
    for (let i = 0; i < 5; i++) {
      indexFile(`docs/match${i}.md`, `# Doc ${i}\nThe scoring pipeline relevance content number ${i}.`);
    }
    // config limit 2, no per-call max_results → capped at 2 (not the constant default 8).
    const limited = executeFileSearch(
      db, { query: 'scoring pipeline relevance' }, null, 'test-project', undefined,
      { ...CONFIG_DEFAULTS, file_search_max_results: 2 },
    );
    expect(limited.results.length).toBeLessThanOrEqual(2);
    expect(limited.total_matches).toBeGreaterThan(2); // more matched than returned → cap applied
    expect(limited.truncated).toBe(true);
  });

  test('per-call max_results overrides the config cap', () => {
    for (let i = 0; i < 5; i++) {
      indexFile(`docs/m${i}.md`, `# D ${i}\nThe scoring pipeline relevance content ${i}.`);
    }
    const r = executeFileSearch(
      db, { query: 'scoring pipeline relevance', max_results: 1 }, null, 'test-project', undefined,
      { ...CONFIG_DEFAULTS, file_search_max_results: 5 },
    );
    expect(r.results.length).toBeLessThanOrEqual(1);
  });
});

describe('CP-107 skinny keyword projection', () => {
  test('CP-107 S1 ranks tied keyword candidates without bodies and hydrates only the final heading-qualified winner', () => {
    indexFile('docs/a.md', '# Skip\n\nTie needle other.');
    indexFile('docs/b.md', '# Keep\n\nTie needle other.');
    indexFile('docs/c.md', '# Keep\n\nTie needle other.');
    const original = db.query.bind(db);
    const sqlRead: string[] = [];
    let hydrated = 0;
    const spy = spyOn(db, 'query').mockImplementation(((sql: string) => {
      const statement = original(sql);
      if (sql.includes('bm25(project_files_fts,')) {
        expect(sql).not.toMatch(/\bchunk_content\b/i);
        sqlRead.push('rank');
      } else if (sql.includes('pf.chunk_content')) {
        expect(db.inTransaction).toBe(true);
        expect(sql).toContain('WHERE pf.id = ?');
        const get = statement.get.bind(statement);
        statement.get = (...bindings: any[]) => { hydrated++; sqlRead.push('body'); return get(...bindings); };
      }
      return statement;
    }) as typeof db.query);
    try {
      const out = searchFileProject(db, { query: 'needle', section_heading: 'keep', max_results: 1 }, 'fixture');
      expect(out.total_matches).toBe(2);
      expect(out.results).toHaveLength(1);
      expect(out.results[0]).toMatchObject({ file_path: 'docs/b.md', match_type: 'keyword', section_heading: '# Keep' });
      expect(out.results[0]!.chunk_content).toContain('Tie needle other.');
      expect(sqlRead).toEqual(['rank', 'body']);
      expect(hydrated).toBe(1);
      expect(db.inTransaction).toBe(false);
    } finally { spy.mockRestore(); }
  });
});

// ─── Pre-Fusion Filtering ────────────────────────────────────

describe('Pre-fusion filtering', () => {
  test('file_category filter narrows results', () => {
    indexFile('normal.md', '# Important Info\nRelevant data about testing.');
    indexFile('todo.sams-registry.md', '# TODO\nRelevant data about testing.');

    // Search with todo_registry filter
    const result = executeFileSearch(db,
      { query: 'testing', file_category: 'todo_registry' }, null, 'test-project');

    // Should only return chunks from the registry file
    for (const r of result.results) {
      expect(r.file_category).toBe('todo_registry');
    }
  });

  test('file_path_pattern filter narrows results', () => {
    indexFile('docs/readme.md', '# Docs Readme\nDocumentation about testing.');
    indexFile('src.md', '# Source\nSource about testing.');

    const result = executeFileSearch(db,
      { query: 'testing', file_path_pattern: 'docs/*' }, null, 'test-project');

    for (const r of result.results) {
      expect(r.file_path.startsWith('docs/')).toBe(true);
    }
  });

  test('no matches for empty category → empty results', () => {
    indexFile('test.md', '# Content\nSome content here.');
    const result = executeFileSearch(db,
      { query: 'content', file_category: 'roadmap' }, null, 'test-project');
    expect(result.results).toHaveLength(0);
  });
});

// ─── Section Heading Filter ──────────────────────────────────

describe('section heading filter', () => {
  test('post-fusion substring match on section heading', () => {
    indexFile('multi.md', '# Design Decisions\nDecision content.\n\n# Implementation Notes\nNote content about decisions.');

    const result = executeFileSearch(db,
      { query: 'decisions', section_heading: 'Design' }, null, 'test-project');

    for (const r of result.results) {
      expect(r.section_heading?.toLowerCase()).toContain('design');
    }
  });
});

// ─── Results Fields ──────────────────────────────────────────

describe('result fields', () => {
  test('results include write_authority and file_category', () => {
    indexFile('docs/readme.md', '# Documentation\nSome documentation content.');
    const result = executeFileSearch(db, { query: 'documentation' }, null, 'test-project');

    expect(result.results.length).toBeGreaterThan(0);
    const r = result.results[0];
    expect(r.write_authority).toBeDefined();
    expect(r.file_category).toBeDefined();
    expect(r.project_id).toBe('test-project');
  });

  test('results include line_start and line_end', () => {
    indexFile('lines.md', '# Heading\nContent on line 2');
    const result = executeFileSearch(db, { query: 'content' }, null, 'test-project');
    if (result.results.length > 0) {
      expect(result.results[0].line_start).toBeDefined();
    }
  });
});

// ─── Empty / Edge Cases ──────────────────────────────────────

describe('edge cases', () => {
  test('empty query → empty results', () => {
    indexFile('test.md', '# Content\nSome content.');
    const result = executeFileSearch(db, { query: '' }, null, 'test-project');
    expect(result.results).toHaveLength(0);
  });

  test('max_results respected', () => {
    // Create many files to have multiple results
    for (let i = 0; i < 15; i++) {
      indexFile(`file${i}.md`, `# File ${i}\nUnique searchable keyword content here.`);
    }

    const result = executeFileSearch(db,
      { query: 'searchable keyword', max_results: 3 }, null, 'test-project');
    expect(result.results.length).toBeLessThanOrEqual(3);
    if (result.total_matches > 3) {
      expect(result.truncated).toBe(true);
    }
  });

  test('no indexed files → empty results', () => {
    const result = executeFileSearch(db, { query: 'anything' }, null, 'test-project');
    expect(result.results).toHaveLength(0);
  });
});

// ─── Async Variant ───────────────────────────────────────────

describe('executeFileSearchAsync', () => {
  test('falls back to FTS5-only without embedding provider', async () => {
    indexFile('async.md', '# Async Test\nContent for async search.');
    const result = await executeFileSearchAsync(db, { query: 'async' }, null, 'test-project');
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].match_type).toBe('keyword');
  });

  // CP-062 §10.4 preservation. The case above passes a null PROVIDER, i.e. none
  // is configured. CP-062's actual degradation mode is a provider that is
  // PRESENT and returns null: file search calls embedding before FTS, so it must
  // continue to FTS on null rather than short-circuiting or throwing.
  test('CP-062: continues FTS when a present provider returns null', async () => {
    indexFile('degraded.md', '# Degraded Test\nContent for degraded search.');
    const degraded = {
      dimensions: 768,
      modelId: 'cp062-degraded-fixture',
      embedDocument: async () => null,
      embedQuery: async () => null,
    };
    const result = await executeFileSearchAsync(db, { query: 'degraded' }, degraded, 'test-project');
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].match_type).toBe('keyword');
  });
});

// ─── CP-stm-080 Part B: filtered vector eligibility (C10) and the vec0 k limit (C12) ───
// Every fixture chunk reads "<name> aubergine specimen"; the query shares no word with it,
// so each named target can only arrive through the vector arm. A reported skip, never a
// silent pass, when sqlite-vec cannot load; running tests assert the extension, the table
// and each named vector.

const fileVecProbe = createTestDb();
const fileVectorTest = test.skipIf(!fileVecProbe.vecAvailable);
if (!fileVecProbe.vecAvailable) console.warn('CP-stm-080 Part B file vector tests skipped: sqlite-vec could not load');
cleanupDb(fileVecProbe.db);

describe('CP-stm-080 Part B: file_search vector eligibility (C10) and k limit (C12)', () => {
  let vdb: Database;
  let provider: MockEmbeddingProvider;
  const QUERY = 'unshared vocabulary';

  function unitVector(cosine: number): Float32Array {
    const vector = new Float32Array(768);
    vector[0] = cosine;
    vector[1] = Math.sqrt(1 - cosine * cosine);
    expect(Array.from(vector).reduce((sum, x) => sum + x * x, 0)).toBeCloseTo(1, 6);
    return vector;
  }

  function addFile(path: string, category = 'project_file'): number {
    return vdb.query<{ id: number }, [string, string, string]>(`
      INSERT INTO project_file_manifest (file_path, file_hash, file_mtime, file_size, parser_type,
        file_category, write_authority, index_status)
      VALUES (?, ?, 0, 0, 'markdown', ?, 'project', 'indexed') RETURNING id
    `).get(path, `hash:${path}`, category)!.id;
  }

  /** One chunk named by its section heading; its vector, when given, is stored and asserted. */
  function addChunk(fileId: number, name: string, vector?: Float32Array): number {
    const id = vdb.query<{ id: number }, [number, string, string, string, string]>(`
      INSERT INTO project_files (file_id, section_key, section_hash, chunk_index, chunk_content,
        line_start, line_end, section_heading, embedding_status)
      VALUES (?, ?, ?, 0, ?, 1, 2, ?, 'complete') RETURNING id
    `).get(fileId, name, `h:${name}`, `${name} aubergine specimen`, name)!.id;
    if (vector) {
      vdb.query('INSERT INTO vec_project_files(rowid, chunk_embedding) VALUES (?, ?)').run(id, vector);
      attestTestVectors(vdb, 'vec_project_files', [id]);
      expect(vdb.query('SELECT rowid FROM vec_project_files WHERE rowid = ?').get(id)).toEqual({ rowid: id });
    }
    return id;
  }

  /** `count` chunks nearer to the query than any in-scope target (cosine 0.99 and down). */
  function addNearChunks(fileId: number, prefix: string, count: number): void {
    for (let i = 0; i < count; i++) addChunk(fileId, `${prefix}-${i}`, unitVector(0.99 - i / 1000));
  }

  async function search(params: Partial<FileSearchParams>): Promise<FileSearchOutput> {
    provider.registerQueryEmbedding(QUERY, unitVector(1));
    return executeFileSearchAsync(vdb, { query: QUERY, ...params }, provider, 'cp080-files');
  }

  const headings = (output: FileSearchOutput) => output.results.map(row => row.section_heading);

  /**
   * CP-stm-111 hard-name guard: the first source binding of every file read query is ONE JSON array of the manifest
   * ids whose path fails the hard-name policy ('[]' when none). It is a single binding at any manifest cardinality;
   * the filter values and then k follow it.
   */
  const NO_HARD_NAME_REJECTS = '[]';

  /** An empty page that was actually searched: CP-stm-111 adds the file_index qualification, and this block's SQL-written manifests are legacy-layout rows. */
  const searchedEmptyPage = () => ({ results: [], total_matches: 0, truncated: false, file_index: expect.objectContaining({ legacy_layout: true }) });

  /** Wraps vdb's statement constructors so a matched statement's .all is recorded once, whichever
   *  one SAMS reaches: on Bun 1.3.14 query builds its statement through prepare; on Bun 1.4 it
   *  does not, so a prepare-only spy sees nothing there. */
  function recordStatements(match: (sql: string) => boolean, record: (sql: string, args: any[]) => void) {
    const prepare = vdb.prepare.bind(vdb), query = vdb.query.bind(vdb);
    let nested = 0;
    const wrap = (sql: string, statement: any) => !match(sql) ? statement : { all: (...args: any[]) => {
      record(sql, args);
      return statement.all(...args);
    } } as any;
    const prepareSpy = spyOn(vdb, 'prepare').mockImplementation(((sql: string) =>
      nested ? prepare(sql) : wrap(sql, prepare(sql))) as any);
    const querySpy = spyOn(vdb, 'query').mockImplementation(((sql: string) => {
      nested += 1;
      try { return wrap(sql, query(sql)); } finally { nested -= 1; }
    }) as any);
    return () => { querySpy.mockRestore(); prepareSpy.mockRestore(); };
  }

  /** Records each vector query's SQL and its non-embedding bindings: the hard-name guard, the filter values, then k (last). */
  function spyVectorQueries() {
    const calls: { sql: string; args: unknown[] }[] = [];
    // omit vector + CP106 table/space/binding-label bindings (CP-stm-106 G1: 3d5d270 added the binding guard, 2.4.4)
    const restore = recordStatements(sql => sql.includes('chunk_embedding MATCH'), (sql, args) => calls.push({ sql, args: args.slice(4) }));
    return { calls, restore };
  }

  const fileWarnings = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.filter(([scope]) => scope === 'files');

  beforeEach(() => {
    const created = createTestDb();
    vdb = created.db;
    provider = new MockEmbeddingProvider();
    expect(created.vecAvailable).toBe(true);
    expect(vdb.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    expect(vdb.query('SELECT name FROM sqlite_master WHERE name = ?').get('vec_project_files'))
      .toEqual({ name: 'vec_project_files' });
  });

  afterEach(() => { cleanupDb(vdb); });

  fileVectorTest('C10: a path filter takes its nearest chunks within the filtered files, with k = 3 × max_results', async () => {
    addNearChunks(addFile('outside/near.md'), 'outside-near', 14); // > old physical k = 6 × 2
    const inside = addFile('inside/target.md');
    addChunk(inside, 'inside-target', unitVector(0.5));
    addChunk(inside, 'inside-second', unitVector(0.4));
    const vectors = spyVectorQueries();
    try {
      const scoped = await search({ file_path_pattern: 'inside/*', max_results: 2 });
      expect(headings(scoped)).toEqual(['inside-target', 'inside-second']);
      expect(scoped.results.map(row => row.match_type)).toEqual(['semantic', 'semantic']);
      expect(scoped.results.every(row => row.file_path === 'inside/target.md')).toBe(true);
      expect(vectors.calls).toHaveLength(1);
      expect(vectors.calls[0].sql).toContain('SELECT pf.id FROM project_files pf WHERE pf.file_id IN (SELECT m.id');
      expect(vectors.calls[0].sql).toContain('vector_provenance');
      expect(vectors.calls[0].args).toEqual([NO_HARD_NAME_REJECTS, 'inside/*', 6]); // guard, filter value, then k = overfetch, no ×2 cushion
    } finally { vectors.restore(); }
  });

  fileVectorTest('C10 preservation: an unfiltered search still prefers the nearer chunks, with its unchanged ×2 budget', async () => {
    addNearChunks(addFile('outside/near.md'), 'outside-near', 14);
    addChunk(addFile('inside/target.md'), 'inside-target', unitVector(0.5));
    const vectors = spyVectorQueries();
    try {
      const unscoped = await search({ max_results: 2 });
      expect(headings(unscoped)).toEqual(['outside-near-0', 'outside-near-1']);
      expect(headings(unscoped)).not.toContain('inside-target');
      expect(unscoped.results.map(row => row.match_type)).toEqual(['semantic', 'semantic']);
      expect(vectors.calls).toHaveLength(1);
      expect(vectors.calls[0].sql).toContain('vector_provenance');
      expect(vectors.calls[0].args).toEqual([NO_HARD_NAME_REJECTS, 12]); // guard, then 6 × max_results, as before
    } finally { vectors.restore(); }
  });

  test('CP-stm-082 B3: an unfiltered k=12 credits only the first six vector-only candidates, not just the final two', async () => {
    expect(vdb.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    addNearChunks(addFile('slice/near.md'), 'slice-near', 14);
    const vectors = spyVectorQueries();
    try {
      const out = await search({ max_results: 2 });
      expect(vectors.calls.at(-1)!.args).toEqual([NO_HARD_NAME_REJECTS, 12]);
      expect(headings(out)).toEqual(['slice-near-0', 'slice-near-1']);
      expect(out.results.every(row => row.match_type === 'semantic')).toBe(true);
      expect(out.total_matches).toBe(6); // Removing rawVec.slice(0, overfetch) makes this 12.
      expect(out.truncated).toBe(true);
    } finally { vectors.restore(); }
  });

  test('CP-stm-082 B4: 65,534 matching manifests use constant filter bindings in sync FTS and async hybrid', async () => {
    expect(vdb.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    let firstFile = 0;
    const insert = vdb.prepare(`INSERT INTO project_file_manifest
      (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
      VALUES (?, ?, 0, 0, 'markdown', 'spec', 'user_authored', 'indexed') RETURNING id`);
    vdb.transaction(() => {
      for (let i = 0; i < 65534; i++) {
        const row = insert.get(`bulk/${i}.md`, `hash-${i}`) as { id: number };
        if (i === 0) firstFile = row.id;
      }
    })();
    expect(vdb.query('SELECT COUNT(*) AS n FROM project_file_manifest').get()).toEqual({ n: 65534 });
    const keywordId = addChunk(firstFile, 'large-keyword');
    vdb.query('UPDATE project_files SET chunk_content = ? WHERE id = ?').run('unshared vocabulary', keywordId);
    addChunk(firstFile, 'large-semantic', unitVector(0.5));
    const outside = addFile('other/outside.md');
    addChunk(outside, 'outside-nearer', unitVector(0.99));

    const calls: { sql: string; args: unknown[] }[] = [];
    const restore = recordStatements(sql => sql.includes('project_files_fts MATCH') || sql.includes('chunk_embedding MATCH'),
      (sql, args) => calls.push({ sql, args }));
    try {
      const filters: FileSearchParams = { query: QUERY, file_category: 'spec', file_path_pattern: 'bulk/*', max_results: 2 };
      const keyword = executeFileSearch(vdb, filters, null, 'large-files');
      expect(headings(keyword)).toEqual(['large-keyword']);
      expect(keyword.results[0]).toMatchObject({
        file_path: 'bulk/0.md', line_start: 1, line_end: 2, write_authority: 'user_authored', match_type: 'keyword',
      });
      const hybrid = await search(filters);
      expect(headings(hybrid).sort()).toEqual(['large-keyword', 'large-semantic']);
      expect(headings(hybrid)).not.toContain('outside-nearer');
      expect(hybrid.results.every(row => row.write_authority === 'user_authored')).toBe(true);
      const fts = calls.filter(call => call.sql.includes('project_files_fts MATCH'));
      expect(fts).toHaveLength(2);
      for (const call of fts) {
        expect(call.args).toEqual(['unshared OR vocabulary', NO_HARD_NAME_REJECTS, 'spec', 'bulk/*', 6]);
        expect(call.sql).toContain('SELECT m.id FROM project_file_manifest m WHERE');
      }
      const vector = calls.filter(call => call.sql.includes('chunk_embedding MATCH'));
      expect(vector).toHaveLength(1);
      expect(vector[0].args.slice(4)).toEqual([NO_HARD_NAME_REJECTS, 'spec', 'bulk/*', 6]); // after vector, table, spaces, binding labels
      expect(vector[0].sql).toContain('WITH nearest AS MATERIALIZED (');
      expect(vector[0].sql).toContain('SELECT pf.id FROM project_files pf WHERE pf.file_id IN (SELECT m.id');
      expect(vector[0].sql).toContain('vector_provenance');
    } finally { restore(); }
  });

  test('CP-stm-082 B4: no matching manifest returns before embedding; a matched manifest without chunks still embeds and queries', async () => {
    addFile('empty/matched.md', 'spec');
    const vectors = spyVectorQueries();
    try {
      const absent = await search({ file_category: 'spec', file_path_pattern: 'absent/*', max_results: 2 });
      expect(absent).toEqual({ results: [], total_matches: 0, truncated: false });
      expect(provider.embedQueryCalls).toEqual([]);
      expect(vectors.calls).toEqual([]);
      const empty = await search({ file_category: 'spec', file_path_pattern: 'empty/*', max_results: 2 });
      expect(empty).toEqual(searchedEmptyPage()); // unlike the early return above, a searched page carries the file_index qualification
      expect(provider.embedQueryCalls).toEqual([QUERY]);
      expect(vectors.calls).toHaveLength(1);
    } finally { vectors.restore(); }
  });

  fileVectorTest('C10: a selective category filter takes its nearest chunks within that category', async () => {
    addNearChunks(addFile('docs/near.md'), 'project-near', 14);
    addChunk(addFile('docs/spec-target.md', 'spec'), 'spec-target', unitVector(0.5));
    const scoped = await search({ file_category: 'spec', max_results: 2 });
    expect(headings(scoped)).toEqual(['spec-target']);
    expect(scoped.results[0]).toMatchObject({ match_type: 'semantic', file_category: 'spec' });
  });

  fileVectorTest('C10: a path and category intersection excludes nearer chunks failing either filter', async () => {
    addNearChunks(addFile('inside/wrong-category.md'), 'wrong-category', 14);
    addNearChunks(addFile('outside/wrong-path.md', 'spec'), 'wrong-path', 14);
    addChunk(addFile('inside/target.md', 'spec'), 'intersection-target', unitVector(0.5));
    const scoped = await search({ file_path_pattern: 'inside/*', file_category: 'spec', max_results: 2 });
    expect(headings(scoped)).toEqual(['intersection-target']);
    expect(scoped.results[0]).toMatchObject({
      match_type: 'semantic', file_path: 'inside/target.md', file_category: 'spec',
    });
  });

  fileVectorTest('C10/DD17: a singleton eligible set returns its chunk through the subquery form', async () => {
    addNearChunks(addFile('outside/near.md'), 'outside-near', 14);
    const only = addFile('inside/only.md');
    addChunk(only, 'singleton-target', unitVector(0.5));
    const vectors = spyVectorQueries();
    try {
      const scoped = await search({ file_path_pattern: 'inside/only.md', max_results: 2 });
      expect(headings(scoped)).toEqual(['singleton-target']);
      expect(scoped.results[0].match_type).toBe('semantic');
      expect(vectors.calls).toHaveLength(1);
      expect(vectors.calls[0].sql).toContain('SELECT pf.id FROM project_files pf WHERE pf.file_id IN (SELECT m.id');
      expect(vectors.calls[0].sql).toContain('vector_provenance');
      expect(vectors.calls[0].args).toEqual([NO_HARD_NAME_REJECTS, 'inside/only.md', 6]);
    } finally { vectors.restore(); }
  });

  fileVectorTest('C10: an empty eligible set (a matched file without chunks) runs the vector query and returns nothing, without error', async () => {
    addNearChunks(addFile('outside/near.md'), 'outside-near', 14);
    addFile('inside/empty.md');
    const vectors = spyVectorQueries();
    const warn = spyOn(samsDebug, 'warn');
    try {
      const scoped = await search({ file_path_pattern: 'inside/*', max_results: 2 });
      expect(scoped).toEqual(searchedEmptyPage());
      expect(vectors.calls).toHaveLength(1); // not an early return
      expect(fileWarnings(warn)).toEqual([]);
    } finally { vectors.restore(); warn.mockRestore(); }
  });

  fileVectorTest('C12: a corpus smaller than k keeps its semantic target above the 4096 limit; k is clamped and warned only when it binds', async () => {
    expect(VEC0_MAX_K).toBe(4096);
    const fileId = addFile('docs/small.md');
    addChunk(fileId, 'small-target', unitVector(0.5));
    addChunk(fileId, 'small-other', unitVector(0.2));
    expect(vdb.query('SELECT COUNT(*) AS n FROM vec_project_files').get()).toEqual({ n: 2 });
    const vectors = spyVectorQueries();
    const warn = spyOn(samsDebug, 'warn');
    try {
      const below = await search({ max_results: 682 });
      expect(vectors.calls.at(-1)!.args).toEqual([NO_HARD_NAME_REJECTS, 4092]);
      expect(headings(below)).toEqual(['small-target', 'small-other']);
      expect(fileWarnings(warn)).toEqual([]);

      const above = await search({ max_results: 683 });
      expect(vectors.calls.at(-1)!.args).toEqual([NO_HARD_NAME_REJECTS, 4096]); // 6 × 683 = 4098, clamped
      expect(headings(above)).toEqual(['small-target', 'small-other']);
      expect(above.results.map(row => row.match_type)).toEqual(['semantic', 'semantic']);
      expect(fileWarnings(warn)).toEqual([['files', 'vec0 KNN budget clamped to sqlite-vec limit', { budget: 4098, k: 4096 }]]);

      const scopedBelow = await search({ file_path_pattern: 'docs/*', max_results: 1365 });
      expect(vectors.calls.at(-1)!.args).toEqual([NO_HARD_NAME_REJECTS, 'docs/*', 4095]);
      expect(headings(scopedBelow)).toEqual(['small-target', 'small-other']);
      expect(fileWarnings(warn)).toHaveLength(1);

      const scopedAbove = await search({ file_path_pattern: 'docs/*', max_results: 1366 });
      expect(vectors.calls.at(-1)!.args).toEqual([NO_HARD_NAME_REJECTS, 'docs/*', 4096]); // 3 × 1366 = 4098, clamped
      expect(headings(scopedAbove)).toEqual(['small-target', 'small-other']);
      expect(fileWarnings(warn)).toEqual([
        ['files', 'vec0 KNN budget clamped to sqlite-vec limit', { budget: 4098, k: 4096 }],
        ['files', 'vec0 KNN budget clamped to sqlite-vec limit', { budget: 4098, k: 4096 }],
      ]);
    } finally { vectors.restore(); warn.mockRestore(); }
  });
});

// ─── Cross-Project Federation Fan-Out (§5.4, §5.9) ──────────

describe('cross-project federation fan-out', () => {
  let fedDir: string;
  let fedDb: Database;
  let remoteDir: string;
  let remoteDb: Database;
  let remoteDbPath: string;

  beforeEach(() => {
    // Set up a federation database and remote project
    fedDir = createIsolatedTestDir('files-fed-');
    mkdirSync(join(fedDir, '.sams'), { recursive: true });
    fedDb = openFederation(fedDir);

    // Create remote project directory and sams.db
    remoteDir = createIsolatedTestDir('files-remote-');
    const remoteStateDir = join(remoteDir, '.state');
    mkdirSync(remoteStateDir, { recursive: true });
    remoteDbPath = join(remoteStateDir, 'sams.db');

    remoteDb = new Database(remoteDbPath, { create: true });
    remoteDb.exec('PRAGMA journal_mode = WAL');
    remoteDb.exec('PRAGMA foreign_keys = ON');
    applySchema(remoteDb);

    // Register both projects in federation
    registerProject(fedDb, 'local-project', testDir, 'Local Project');
    registerProject(fedDb, 'remote-project', remoteDir, 'Remote Project');
  });

  afterEach(() => {
    // Checkpoint WAL to release file locks before closing (Windows EBUSY fix)
    try { remoteDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    try { fedDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    remoteDb.close();
    fedDb.close();
    // Small delay for Windows file lock release
    Bun.sleepSync(50);
    try { if (existsSync(remoteDir)) rmSync(remoteDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { if (existsSync(fedDir)) rmSync(fedDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('local-only when cross_project=false', () => {
    indexFile('docs/local.md', '# Local Data\nImportant local scoring information.');
    indexFileInDb(remoteDb, remoteDir, 'remote.md', '# Remote Data\nImportant remote scoring information.');

    const result = executeFileSearch(db,
      { query: 'scoring information', cross_project: false },
      null, 'local-project', fedDb);

    // Only local results
    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });

  test('cross_project=true includes remote project results', () => {
    indexFile('docs/local.md', '# Local Query\nSearchable content about algorithms.');
    indexFileInDb(remoteDb, remoteDir, 'remote.md', '# Remote Query\nSearchable content about algorithms.');

    const result = executeFileSearch(db,
      { query: 'algorithms', cross_project: true },
      null, 'local-project', fedDb);

    // Should have results from both projects
    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has('local-project')).toBe(true);
    expect(projectIds.has('remote-project')).toBe(true);
  });

  test('CP-stm-083: cross-project keyword scores have no multiplier', () => {
    indexFile('docs/local.md', '# Activation Engine\nActivation engine computes relevance.');
    indexFileInDb(remoteDb, remoteDir, 'remote.md', '# Activation Engine\nActivation engine computes relevance.');

    // Get local-only result for baseline score
    const localOnly = executeFileSearch(db,
      { query: 'activation engine' }, null, 'local-project');

    // Get cross-project results
    const crossProject = executeFileSearch(db,
      { query: 'activation engine', cross_project: true },
      null, 'local-project', fedDb);

    const localResult = crossProject.results.find(r => r.project_id === 'local-project');
    const remoteResult = crossProject.results.find(r => r.project_id === 'remote-project');

    expect(localResult).toBeDefined();
    expect(remoteResult).toBeDefined();

    // Local result score unchanged (multiplier 1.0)
    if (localOnly.results.length > 0 && localResult) {
      expect(localResult.score).toBeCloseTo(localOnly.results[0].score, 4);
    }

    // Both projects run the same single keyword list on identical fixture files.
    if (localResult && remoteResult) {
      // Remote score should be approximately 0.75 × local score
      expect(remoteResult.score).toBe(localResult.score);
    }
  });

  test('graceful degradation: cross_project=true without federationDb', () => {
    indexFile('docs/local.md', '# Test\nSome searchable content.');

    // No federation DB → should return local results only
    const result = executeFileSearch(db,
      { query: 'searchable', cross_project: true },
      null, 'local-project', null);

    // Should still work — returns local results
    expect(result.results.length).toBeGreaterThan(0);
    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });

  test('graceful degradation: cross_project=true with undefined federationDb', () => {
    indexFile('docs/local.md', '# Test\nSome searchable content.');

    // undefined federation DB → should return local results only
    const result = executeFileSearch(db,
      { query: 'searchable', cross_project: true },
      null, 'local-project', undefined);

    expect(result.results.length).toBeGreaterThan(0);
    for (const r of result.results) {
      expect(r.project_id).toBe('local-project');
    }
  });

  test('skips remote projects with missing databases', () => {
    indexFile('docs/local.md', '# Content\nSearch content here.');

    // Register a project that doesn't exist on disk
    registerProject(fedDb, 'ghost-project', '/nonexistent/path', 'Ghost Project');

    const result = executeFileSearch(db,
      { query: 'search content', cross_project: true },
      null, 'local-project', fedDb);

    // Should still return local results without error
    expect(result.results.length).toBeGreaterThan(0);
    // No ghost-project results
    const ghostResults = result.results.filter(r => r.project_id === 'ghost-project');
    expect(ghostResults).toHaveLength(0);
  });

  test('async variant supports cross-project', async () => {
    indexFile('docs/local.md', '# Async Cross\nAsync cross-project content.');
    indexFileInDb(remoteDb, remoteDir, 'remote.md', '# Async Cross\nAsync cross-project content.');

    const result = await executeFileSearchAsync(db,
      { query: 'async cross-project', cross_project: true },
      null, 'local-project', fedDb);

    const projectIds = new Set(result.results.map(r => r.project_id));
    expect(projectIds.has('local-project')).toBe(true);
    expect(projectIds.has('remote-project')).toBe(true);
  });

  test('results sorted by score descending across projects', () => {
    indexFile('docs/local.md', '# Relevance\nHighly relevant content about algorithms.');
    indexFileInDb(remoteDb, remoteDir, 'remote.md', '# Relevance\nHighly relevant content about algorithms.');

    const result = executeFileSearch(db,
      { query: 'relevant algorithms', cross_project: true },
      null, 'local-project', fedDb);

    // Verify results are sorted by score descending
    for (let i = 1; i < result.results.length; i++) {
      expect(result.results[i].score).toBeLessThanOrEqual(result.results[i - 1].score);
    }
  });

  test('max_results limits total cross-project results', () => {
    // Create multiple files in both projects
    for (let i = 0; i < 5; i++) {
      indexFile(`file${i}.md`, `# File ${i}\nUnique searchable keyword content.`);
      indexFileInDb(remoteDb, remoteDir, `file${i}.md`, `# File ${i}\nUnique searchable keyword content.`);
    }

    const result = executeFileSearch(db,
      { query: 'searchable keyword', cross_project: true, max_results: 3 },
      null, 'local-project', fedDb);

    expect(result.results.length).toBeLessThanOrEqual(3);
  });

  // F8 (audit H-01): with file_search_max_results > 8 and NO per-call max_results, a remote
  // project must be able to contribute > 8 results. Before the F3 fix the remote per-project
  // search was capped at the constant (8); this test fails-before / passes-after.
  test('config file_search_max_results > 8 lets a remote project contribute > 8 results', () => {
    // 12 distinct matching files in the REMOTE project; local has none.
    for (let i = 0; i < 12; i++) {
      indexFileInDb(remoteDb, remoteDir, `widget${i}.md`, `# Widget ${i}\nThe widget catalog entry number ${i} with searchable widget catalog content.`);
    }
    const result = executeFileSearch(
      db,
      { query: 'widget catalog', cross_project: true }, // NO per-call max_results → config governs
      null, 'local-project', fedDb,
      { ...CONFIG_DEFAULTS, file_search_max_results: 12 },
    );
    // All results come from the remote project; > 8 proves the remote search honored the
    // config cap (12) rather than the old constant (8).
    expect(result.results.length).toBeGreaterThan(8);
    expect(result.results.every(r => r.project_id === 'remote-project')).toBe(true);
  });
});
