/**
 * Tests for file_search Tool Implementation (§5.9)
 * Including cross-project federation fan-out (§5.4)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { processFile } from '../../src/files/indexer.js';
import { executeFileSearch, executeFileSearchAsync } from '../../src/files/search.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, FILE_CROSS_PROJECT_MULTIPLIER } from '../../src/constants.js';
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

  test('cross-project results have 0.75 score multiplier', () => {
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

    // Remote score = local_score × 0.75
    // Both files have identical content so they should have similar base scores
    if (localResult && remoteResult) {
      // Remote should have lower score due to multiplier
      expect(remoteResult.score).toBeLessThan(localResult.score);
      // Remote score should be approximately 0.75 × local score
      expect(remoteResult.score).toBeCloseTo(localResult.score * FILE_CROSS_PROJECT_MULTIPLIER, 2);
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
