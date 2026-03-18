/**
 * Tests for File Manifest Manager (§3.22)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import {
  computeFileHash,
  assignFileCategory,
  assignWriteAuthority,
  inferParserType,
  matchesGlob,
  matchesAny,
  scanFilesystem,
  upsertManifest,
  deleteFromManifest,
} from '../../src/files/manifest.js';
import {
  DEFAULT_FILE_CATEGORY_SUFFIXES,
  DEFAULT_FILE_AUTHORITY_PATTERNS,
  DEFAULT_FILE_INCLUDE_PATTERNS,
  DEFAULT_FILE_EXCLUDE_PATTERNS,
} from '../../src/constants.js';

let db: Database;
let testDir: string;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  // Create a temp directory for filesystem tests
  testDir = join(process.cwd(), '.test-files-manifest-' + Date.now());
  mkdirSync(testDir, { recursive: true });
});

afterEach(() => {
  db.close();
  if (existsSync(testDir)) {
    rmSync(testDir, { recursive: true, force: true });
  }
});

// ─── computeFileHash ──────────────────────────────────────────

describe('computeFileHash', () => {
  test('produces deterministic SHA-256 hash', () => {
    const hash1 = computeFileHash('hello world');
    const hash2 = computeFileHash('hello world');
    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 hex = 64 chars
  });

  test('different content produces different hash', () => {
    const hash1 = computeFileHash('hello world');
    const hash2 = computeFileHash('hello world!');
    expect(hash1).not.toBe(hash2);
  });

  test('works with Buffer input', () => {
    const hash = computeFileHash(Buffer.from('test'));
    expect(hash).toHaveLength(64);
  });
});

// ─── assignFileCategory ───────────────────────────────────────

describe('assignFileCategory', () => {
  test('.sams-registry suffix → todo_registry', () => {
    expect(assignFileCategory('DTD-TODO_IDEAS.sams-registry.md', DEFAULT_FILE_CATEGORY_SUFFIXES))
      .toBe('todo_registry');
  });

  test('.sams-roadmap suffix → roadmap', () => {
    expect(assignFileCategory('project.sams-roadmap.md', DEFAULT_FILE_CATEGORY_SUFFIXES))
      .toBe('roadmap');
  });

  test('no suffix → project_file (default)', () => {
    expect(assignFileCategory('README.md', DEFAULT_FILE_CATEGORY_SUFFIXES))
      .toBe('project_file');
  });

  test('custom suffixes via config', () => {
    const custom = { ...DEFAULT_FILE_CATEGORY_SUFFIXES, config: '.config' };
    expect(assignFileCategory('app.config.json', custom)).toBe('config');
  });

  test('path irrelevant — only filename matters', () => {
    expect(assignFileCategory('deep/nested/path/file.sams-registry.md', DEFAULT_FILE_CATEGORY_SUFFIXES))
      .toBe('todo_registry');
  });
});

// ─── assignWriteAuthority ────────────────────────────────────

describe('assignWriteAuthority', () => {
  test('_dev-registry/* → user_authored', () => {
    expect(assignWriteAuthority('_dev-registry/TODO.md', DEFAULT_FILE_AUTHORITY_PATTERNS))
      .toBe('user_authored');
  });

  test('*.sams-export.* → sams_export', () => {
    expect(assignWriteAuthority('snapshot.sams-export.md', DEFAULT_FILE_AUTHORITY_PATTERNS))
      .toBe('sams_export');
  });

  test('unmatched → project (default)', () => {
    expect(assignWriteAuthority('src/utils.ts', DEFAULT_FILE_AUTHORITY_PATTERNS))
      .toBe('project');
  });

  test('suffix-based patterns match regardless of directory', () => {
    expect(assignWriteAuthority('any/deep/path/file.sams-registry.md', DEFAULT_FILE_AUTHORITY_PATTERNS))
      .toBe('user_authored');
  });

  test('first match wins', () => {
    // _dev-registry matches user_authored before any other pattern
    expect(assignWriteAuthority('_dev-registry/file.sams-export.md', DEFAULT_FILE_AUTHORITY_PATTERNS))
      .toBe('user_authored');
  });
});

// ─── inferParserType ──────────────────────────────────────────

describe('inferParserType', () => {
  test('.md → markdown', () => {
    expect(inferParserType('README.md', [])).toBe('markdown');
  });

  test('.txt → plaintext', () => {
    expect(inferParserType('notes.txt', [])).toBe('plaintext');
  });

  test('.ts → typescript when in code extensions', () => {
    expect(inferParserType('app.ts', ['.ts'])).toBe('typescript');
  });

  test('.ts → plaintext when NOT in code extensions', () => {
    expect(inferParserType('app.ts', [])).toBe('plaintext');
  });

  test('.tsx/.js/.jsx → typescript when opted in', () => {
    expect(inferParserType('comp.tsx', ['.tsx'])).toBe('typescript');
    expect(inferParserType('app.js', ['.js'])).toBe('typescript');
    expect(inferParserType('comp.jsx', ['.jsx'])).toBe('typescript');
  });

  test('.py → python when in code extensions', () => {
    expect(inferParserType('script.py', ['.py'])).toBe('python');
  });

  test('.py → plaintext when NOT in code extensions', () => {
    expect(inferParserType('script.py', [])).toBe('plaintext');
  });

  test('unknown extension → plaintext', () => {
    expect(inferParserType('data.json', [])).toBe('plaintext');
  });
});

// ─── matchesGlob / matchesAny ─────────────────────────────────

describe('matchesGlob', () => {
  test('matches wildcard patterns', () => {
    expect(matchesGlob('docs/README.md', '**/*.md')).toBe(true);
    expect(matchesGlob('docs/README.txt', '**/*.md')).toBe(false);
  });

  test('matches directory patterns', () => {
    expect(matchesGlob('.git/', '.git/**')).toBe(true);
  });
});

describe('matchesAny', () => {
  test('returns true if any pattern matches', () => {
    expect(matchesAny('docs/file.md', ['**/*.md', '**/*.txt'])).toBe(true);
  });

  test('returns false if no pattern matches', () => {
    expect(matchesAny('app.js', ['**/*.md', '**/*.txt'])).toBe(false);
  });
});

// ─── scanFilesystem ──────────────────────────────────────────

describe('scanFilesystem', () => {
  test('detects new files', () => {
    writeFileSync(join(testDir, 'new.md'), '# New File\n');
    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(result.newFiles).toContain('new.md');
    expect(result.changedFiles).toHaveLength(0);
    expect(result.deletedFiles).toHaveLength(0);
  });

  test('detects deleted files (manifest entry with no filesystem match)', () => {
    // Insert a manifest entry for a file that doesn't exist on disk
    db.prepare(`INSERT INTO project_file_manifest
      (file_path, file_hash, file_mtime, file_size, parser_type, file_category, write_authority, index_status)
      VALUES ('deleted.md', 'abc123', 0, 100, 'markdown', 'project_file', 'project', 'indexed')`
    ).run();

    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(result.deletedFiles).toContain('deleted.md');
  });

  test('skips excluded patterns', () => {
    mkdirSync(join(testDir, '.git'), { recursive: true });
    writeFileSync(join(testDir, '.git', 'config'), 'git stuff');
    mkdirSync(join(testDir, 'node_modules'), { recursive: true });
    writeFileSync(join(testDir, 'node_modules', 'pkg.md'), 'module');
    writeFileSync(join(testDir, 'valid.md'), '# Valid');

    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(result.newFiles).toContain('valid.md');
    expect(result.newFiles).not.toContain('.git/config');
    expect(result.newFiles).not.toContain('node_modules/pkg.md');
  });

  test('skips .sams-export files', () => {
    writeFileSync(join(testDir, 'export.sams-export.md'), 'export data');
    writeFileSync(join(testDir, 'valid.md'), '# Valid');

    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(result.newFiles).toContain('valid.md');
    expect(result.newFiles).not.toContain('export.sams-export.md');
  });

  test('detects nested files', () => {
    mkdirSync(join(testDir, 'docs', 'sub'), { recursive: true });
    writeFileSync(join(testDir, 'docs', 'sub', 'nested.md'), '# Nested');

    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(result.newFiles).toContain('docs/sub/nested.md');
  });
});

// ─── upsertManifest ──────────────────────────────────────────

describe('upsertManifest', () => {
  test('creates new manifest row', () => {
    const id = upsertManifest(db, 'test.md', '# Test', { mtimeMs: 1000000, size: 6 },
      DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, []);
    expect(id).toBeGreaterThan(0);

    const row = db.prepare('SELECT * FROM project_file_manifest WHERE id = ?').get(id) as any;
    expect(row.file_path).toBe('test.md');
    expect(row.parser_type).toBe('markdown');
    expect(row.file_category).toBe('project_file');
    expect(row.write_authority).toBe('project');
    expect(row.index_status).toBe('pending');
  });

  test('updates existing row (marks dirty)', () => {
    const id1 = upsertManifest(db, 'test.md', '# Test v1', { mtimeMs: 1000000, size: 10 },
      DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, []);
    const id2 = upsertManifest(db, 'test.md', '# Test v2', { mtimeMs: 2000000, size: 10 },
      DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, []);

    expect(id1).toBe(id2); // Same row updated
    const row = db.prepare('SELECT * FROM project_file_manifest WHERE id = ?').get(id1) as any;
    expect(row.index_status).toBe('dirty');
  });

  test('assigns category for registry files', () => {
    const id = upsertManifest(db, 'todo.sams-registry.md', '# TODO', { mtimeMs: 1000, size: 6 },
      DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, []);
    const row = db.prepare('SELECT * FROM project_file_manifest WHERE id = ?').get(id) as any;
    expect(row.file_category).toBe('todo_registry');
  });
});

// ─── deleteFromManifest ──────────────────────────────────────

describe('deleteFromManifest', () => {
  test('deletes manifest entry', () => {
    const id = upsertManifest(db, 'gone.md', '# Gone', { mtimeMs: 1000, size: 6 },
      DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, []);
    expect(db.prepare('SELECT COUNT(*) as cnt FROM project_file_manifest').get()).toEqual({ cnt: 1 });

    deleteFromManifest(db, 'gone.md');
    expect(db.prepare('SELECT COUNT(*) as cnt FROM project_file_manifest').get()).toEqual({ cnt: 0 });
  });

  test('cascade deletes chunks', () => {
    const fileId = upsertManifest(db, 'del.md', '# Delete', { mtimeMs: 1000, size: 8 },
      DEFAULT_FILE_CATEGORY_SUFFIXES, DEFAULT_FILE_AUTHORITY_PATTERNS, []);
    // Insert a chunk
    db.prepare(`INSERT INTO project_files
      (file_id, section_key, section_hash, chunk_index, chunk_content, embedding_status)
      VALUES (?, 'heading', 'hash', 0, 'content', 'pending')`).run(fileId);

    expect((db.prepare('SELECT COUNT(*) as cnt FROM project_files').get() as any).cnt).toBe(1);
    deleteFromManifest(db, 'del.md');
    expect((db.prepare('SELECT COUNT(*) as cnt FROM project_files').get() as any).cnt).toBe(0);
  });
});
