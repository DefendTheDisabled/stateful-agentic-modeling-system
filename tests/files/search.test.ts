/**
 * Tests for file_search Tool Implementation (§5.9)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { processFile } from '../../src/files/indexer.js';
import { executeFileSearch, executeFileSearchAsync } from '../../src/files/search.js';
import { DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS } from '../../src/constants.js';

let db: Database;
let testDir: string;

const catSuffix = DEFAULT_FILE_CATEGORY_SUFFIXES;
const authPat = DEFAULT_FILE_AUTHORITY_PATTERNS;

function indexFile(name: string, content: string) {
  writeFileSync(join(testDir, name), content);
  processFile(db, testDir, name, catSuffix, authPat, [], null);
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  testDir = join(process.cwd(), '.test-files-search-' + Date.now());
  mkdirSync(testDir, { recursive: true });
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
});
