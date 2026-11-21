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
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

let db: Database;
let testDir: string;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);

  // Create a temp directory for filesystem tests
  testDir = createIsolatedTestDir('files-manifest-');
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

/** Release item L (K-06): DTD's own authority map, as its home sams.json supplies it (no longer the public default). */
const DTD_AUTHORITY_PATTERNS: Record<string, string[]> = {
  user_authored: ['_dev-registry/**', 'sams-roadmap/**', '**/*.sams-registry.*', '*.sams-registry.*',
    '**/*.sams-roadmap.*', '*.sams-roadmap.*'],
  sams_export: ['**/*.sams-export.*', '*.sams-export.*'],
};

describe('assignWriteAuthority', () => {
  test('_dev-registry/* → user_authored under DTD\'s map; an ordinary folder under the public default', () => {
    expect(assignWriteAuthority('_dev-registry/TODO.md', DTD_AUTHORITY_PATTERNS))
      .toBe('user_authored');
    expect(assignWriteAuthority('_dev-registry/TODO.md', DEFAULT_FILE_AUTHORITY_PATTERNS))
      .toBe('project');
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
    // _dev-registry matches user_authored before any other pattern (DTD's map)
    expect(assignWriteAuthority('_dev-registry/file.sams-export.md', DTD_AUTHORITY_PATTERNS))
      .toBe('user_authored');
    // registry suffix matches user_authored before the export suffix (public default)
    expect(assignWriteAuthority('x.sams-registry.sams-export.md', DEFAULT_FILE_AUTHORITY_PATTERNS))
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

// ─── CP-049 C-04: nested-covering exclude globs + DD-7 bare state-file globs ──

describe('CP-049 C-04 — nested-covering exclude globs', () => {
  test('**/node_modules/** matches root AND nested files; old node_modules/** misses nested', () => {
    expect(matchesGlob('node_modules/foo/README.md', '**/node_modules/**')).toBe(true);
    expect(matchesGlob('sams/node_modules/x/README.md', '**/node_modules/**')).toBe(true);
    // Documents the bug C-04 fixes: the root-anchored form misses nested dirs.
    expect(matchesGlob('sams/node_modules/x/README.md', 'node_modules/**')).toBe(false);
  });

  test('**/.git/** and **/.state/** cover nested paths', () => {
    expect(matchesGlob('a/b/.git/HEAD', '**/.git/**')).toBe(true);
    expect(matchesGlob('pkg/.state/sams.db', '**/.state/**')).toBe(true);
  });

  test('DD-7: bare state-file pattern matches root only, not nested', () => {
    expect(matchesGlob('project-state.md', 'project-state.md')).toBe(true);
    expect(matchesGlob('subproj/project-state.md', 'project-state.md')).toBe(false);
  });

  test('DEFAULT_FILE_EXCLUDE_PATTERNS keeps the nested dependency/VCS safety forms and no ACF state-file names (C-04; K-06)', () => {
    for (const p of ['**/.git/**', '**/node_modules/**', '**/.state/**', '**/*.sams-export.md', '**/.env']) {
      expect(DEFAULT_FILE_EXCLUDE_PATTERNS).toContain(p);
    }
    for (const p of ACF_STATE_FILES) expect(DEFAULT_FILE_EXCLUDE_PATTERNS).not.toContain(p); // DTD's home lists them
  });
});

/** Release item L (K-06): ACF's legacy root state files, bare (DD-7), as DTD's home sams.json lists them. */
const ACF_STATE_FILES = ['project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md', 'state-archive-index.md'];

describe('CP-049 C-04 — scanFilesystem excludes nested dependency/VCS dirs (the 96-file bug)', () => {
  test('nested node_modules/.git markdown files are NOT indexed; root project files are', () => {
    mkdirSync(join(testDir, 'sams', 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(testDir, 'sams', 'node_modules', 'pkg', 'README.md'), 'dependency doc');
    mkdirSync(join(testDir, 'sub', '.git'), { recursive: true });
    writeFileSync(join(testDir, 'sub', '.git', 'notes.md'), 'vcs note');
    writeFileSync(join(testDir, 'valid.md'), '# Valid');

    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, DEFAULT_FILE_EXCLUDE_PATTERNS, []);
    expect(result.newFiles).toContain('valid.md');
    expect(result.newFiles).not.toContain('sams/node_modules/pkg/README.md');
    expect(result.newFiles).not.toContain('sub/.git/notes.md');
  });

  test('DD-7: root state file excluded; nested sub-project state file retained (with DTD\'s home exclusions)', () => {
    writeFileSync(join(testDir, 'project-state.md'), 'root state (redundant with state_entries)');
    mkdirSync(join(testDir, 'subproj'), { recursive: true });
    writeFileSync(join(testDir, 'subproj', 'project-state.md'), 'nested sub-project state');
    writeFileSync(join(testDir, 'keep.md'), '# Keep');

    const result = scanFilesystem(db, testDir,
      DEFAULT_FILE_INCLUDE_PATTERNS, [...DEFAULT_FILE_EXCLUDE_PATTERNS, ...ACF_STATE_FILES], []);
    expect(result.newFiles).toContain('keep.md');
    expect(result.newFiles).not.toContain('project-state.md');         // root excluded
    expect(result.newFiles).toContain('subproj/project-state.md');     // nested retained (DD-7)
  });
});
