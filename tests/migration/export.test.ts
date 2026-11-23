/**
 * Tests for Module 9 — Markdown Export
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { exportToMarkdown, exportToFile } from '../../src/migration/export.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getIsolatedFixturePath } from '../fixtures/isolation-paths.js';

// ─── Test fixtures ──────────────────────────────────────────

const TEST_EXPORT_DIR = getIsolatedFixturePath('export');

function cleanupExportDir(): void {
  try {
    if (existsSync(TEST_EXPORT_DIR)) {
      rmSync(TEST_EXPORT_DIR, { recursive: true, force: true });
    }
  } catch { /* best effort */ }
}

function insertTestEntries(db: Database): void {
  // Insert a variety of entries for export testing
  const entries = [
    {
      entry_id: 'export-test:1',
      type: 'constraint',
      title: 'SQLite Requirement',
      content: 'Database must use SQLite for local-first operation.',
      section: 'constraints',
      confidence: 0.95,
      epistemic_status: 'verified',
      injection_priority: 'ALWAYS_LOADED',
      foundational: 1,
      tags: '["sqlite","database","constraint"]',
    },
    {
      entry_id: 'export-test:2',
      type: 'decision',
      title: 'Decision 1: Use Bun Runtime',
      content: 'Decided to use Bun as the runtime. Rationale: native SQLite, fast startup.',
      section: 'decisions',
      confidence: 0.85,
      epistemic_status: 'asserted',
      injection_priority: 'SEARCH_AVAILABLE',
      foundational: 0,
      tags: '["bun","runtime","decision"]',
    },
    {
      entry_id: 'export-test:3',
      type: 'working_model',
      title: 'Architecture Overview',
      content: 'The system uses a 3-tier architecture: injection, scoring, storage.',
      section: 'working-model',
      confidence: 0.70,
      epistemic_status: 'hypothesis',
      injection_priority: 'SEARCH_AVAILABLE',
      foundational: 0,
      tags: '["architecture","design"]',
    },
    {
      entry_id: 'export-test:4',
      type: 'project_state',
      title: 'Phase 2 Complete',
      content: 'Phase 2 implementation is complete. All 711 tests passing.',
      section: 'project-state',
      confidence: 0.90,
      epistemic_status: 'asserted',
      injection_priority: 'SEARCH_AVAILABLE',
      foundational: 1,
      tags: '["phase-2","milestone"]',
    },
    {
      entry_id: 'export-test:5',
      type: 'todo',
      title: 'Implement Plugin',
      content: 'Module 8: Plugin integration still pending.',
      section: 'todos',
      confidence: 0.80,
      epistemic_status: 'asserted',
      injection_priority: 'SEARCH_AVAILABLE',
      foundational: 0,
      tags: '["plugin","module-8"]',
    },
  ];

  const stmt = db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      confidence, epistemic_status, injection_priority,
      foundational, tags, actor_type,
      created_at, modified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'system',
              datetime('now'), datetime('now'))
  `);

  for (const e of entries) {
    stmt.run(
      e.entry_id, e.type, e.title, e.content, e.section,
      e.confidence, e.epistemic_status, e.injection_priority,
      e.foundational, e.tags,
    );
  }
}

// ─── exportToMarkdown tests ─────────────────────────────────

describe('exportToMarkdown', () => {
  let db: Database;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    seedProjectMeta(db, 'export-test');
    insertTestEntries(db);
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('produces valid markdown output', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toBeTruthy();
    expect(md.length).toBeGreaterThan(100);
    // Should start with a heading
    expect(md).toMatch(/^#\s/);
  });

  test('includes header with generation notice', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('Generated from SAMS database');
    expect(md).toContain('NOT manually editable');
  });

  test('includes no round-trip guarantee warning', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('WARNING');
    expect(md).toContain('readable snapshot');
    expect(md).toContain('NOT designed for re-ingestion');
  });

  test('includes project ID in header', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('export-test');
  });

  test('groups entries by section', () => {
    const md = exportToMarkdown(db, 'export-test');

    // Should have section headings from TYPE_TO_SECTION
    expect(md).toContain('## Verified Facts & Constraints');
    expect(md).toContain('## Major Decisions');
    expect(md).toContain('## Working Model');
  });

  test('renders entry titles as H3', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('### SQLite Requirement');
    expect(md).toContain('### Decision 1: Use Bun Runtime');
  });

  test('includes entry content', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('Database must use SQLite');
    expect(md).toContain('3-tier architecture');
  });

  test('includes entry metadata (confidence, status)', () => {
    const md = exportToMarkdown(db, 'export-test');

    // Confidence should appear
    expect(md).toContain('Confidence:');
    // Non-asserted status should appear
    expect(md).toContain('hypothesis');
  });

  test('includes tags in metadata line', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('Tags:');
    expect(md).toContain('sqlite');
  });

  test('marks foundational entries', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('**Foundational**');
  });

  test('marks ALWAYS_LOADED tier', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('Tier: ALWAYS_LOADED');
  });

  test('includes footer with statistics', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('## Export Statistics');
    expect(md).toContain('Total entries');
    expect(md).toContain('Sections');
  });

  test('statistics show correct entry count', () => {
    const md = exportToMarkdown(db, 'export-test');

    // We inserted 5 entries
    expect(md).toContain('| Total entries | 5 |');
  });

  test('statistics include type breakdown', () => {
    const md = exportToMarkdown(db, 'export-test');

    expect(md).toContain('Type: constraint');
    expect(md).toContain('Type: decision');
  });

  test('excludes archived entries by default', () => {
    // Archive one entry
    db.run(
      `UPDATE state_entries SET invalid_at = datetime('now')
       WHERE entry_id = 'export-test:5'`
    );

    const md = exportToMarkdown(db, 'export-test');

    // Archived entry should not appear
    expect(md).not.toContain('Implement Plugin');
    // Total should be 4
    expect(md).toContain('| Total entries | 4 |');
  });

  test('includes archived entries when option set', () => {
    // Archive one entry
    db.run(
      `UPDATE state_entries SET invalid_at = datetime('now')
       WHERE entry_id = 'export-test:5'`
    );

    const md = exportToMarkdown(db, 'export-test', { includeArchived: true });

    // All 5 entries should appear
    expect(md).toContain('| Total entries | 5 |');
    // Archived entry should have indicator
    expect(md).toContain('Archived');
  });

  test('handles empty database', () => {
    // Create a fresh DB with no entries
    const emptyDb = createTestDb().db;
    seedProjectMeta(emptyDb, 'empty-test');

    const md = exportToMarkdown(emptyDb, 'empty-test');

    expect(md).toBeTruthy();
    expect(md).toContain('Generated from SAMS database');
    expect(md).toContain('| Total entries | 0 |');

    cleanupDb(emptyDb);
  });

  test('filters by type when option set', () => {
    const md = exportToMarkdown(db, 'export-test', { type: 'decision' });

    expect(md).toContain('Decision 1');
    expect(md).not.toContain('SQLite Requirement');
    expect(md).toContain('| Total entries | 1 |');
  });

  test('filters by section when option set', () => {
    const md = exportToMarkdown(db, 'export-test', { section: 'constraints' });

    expect(md).toContain('SQLite Requirement');
    expect(md).not.toContain('Architecture Overview');
    expect(md).toContain('| Total entries | 1 |');
  });

  test('quarantines retired physical rows before headings, ordering, rendering, and statistics', () => {
    db.exec(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, confidence, epistemic_status,
        injection_priority, foundational, tags, actor_type, created_at, modified_at
      ) VALUES (
        'export-test:retired', 'context_consolidated', 'RETIRED EXPORT SECRET',
        'retired export body', 'retired', 1.0, 'verified', 'ALWAYS_LOADED', 1,
        '["retired-export"]', 'system', datetime('now'), datetime('now')
      )
    `);

    const md = exportToMarkdown(db, 'export-test', { includeArchived: true });
    expect(md).not.toContain('RETIRED EXPORT SECRET');
    expect(md).not.toContain('retired export body');
    expect(md).not.toContain('Consolidated Context');
    expect(md).not.toContain('Type: context_consolidated');
    expect(md).toContain('| Total entries | 5 |');
    expect(md).toContain('Generated from SAMS database');
    expect(md).toContain('NOT designed for re-ingestion');
    expect(md).toContain('## Export Statistics');

    const activeHeadings = [
      '## Verified Facts & Constraints', '## Project State', '## Working Model',
      '## Major Decisions', '## Active TODOs',
    ];
    for (let i = 1; i < activeHeadings.length; i++) {
      expect(md.indexOf(activeHeadings[i - 1])).toBeLessThan(md.indexOf(activeHeadings[i]));
    }
  });
});

// ─── exportToFile tests ─────────────────────────────────────

describe('exportToFile', () => {
  let db: Database;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    seedProjectMeta(db, 'file-export-test');
    // Set project_path for file export
    db.run(
      `INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_path', ?)`,
      [TEST_EXPORT_DIR]
    );
    insertTestEntries(db);
    cleanupExportDir();
  });

  afterEach(() => {
    cleanupDb(db);
    cleanupExportDir();
  });

  test('creates file with .sams-export.md suffix', () => {
    const filePath = exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    expect(filePath).toContain('.sams-export.md');
    expect(existsSync(filePath)).toBe(true);
  });

  test('filename includes project ID', () => {
    const filePath = exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    expect(filePath).toContain('file-export-test');
  });

  test('filename includes timestamp', () => {
    const filePath = exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    // Timestamp pattern: YYYY-MM-DD_HH-MM-SS
    expect(filePath).toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  test('creates output directory if needed', () => {
    const customDir = join(TEST_EXPORT_DIR, 'custom', 'nested');

    const filePath = exportToFile(db, 'file-export-test', customDir);

    expect(existsSync(customDir)).toBe(true);
    expect(existsSync(filePath)).toBe(true);
  });

  test('file contains valid markdown export', async () => {
    const filePath = exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    expect(existsSync(filePath)).toBe(true);
    // Awaited, so the read finishes before afterEach removes the folder. Left unawaited, it could settle after
    // the cleanup and surface as an unhandled ENOENT between later tests (seen in a Linux Full, Nov 23).
    const content = await Bun.file(filePath).text();
    expect(content).toContain('Generated from SAMS database');
  });

  test('updates last_export_at in project_meta', () => {
    exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    const lastExport = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'last_export_at'`
    ).get();

    expect(lastExport).toBeTruthy();
    expect(lastExport!.value).toBeTruthy();
  });

  test('uses .state/export/ as default when no outputDir given', () => {
    // Set up project path
    const projDir = join(TEST_EXPORT_DIR, 'proj-default');
    mkdirSync(projDir, { recursive: true });
    db.run(
      `UPDATE project_meta SET value = ? WHERE key = 'project_path'`,
      [projDir]
    );

    const filePath = exportToFile(db, 'file-export-test');

    expect(filePath).toContain('.state');
    expect(filePath).toContain('export');
    expect(filePath).toContain('.sams-export.md');
  });

  test('multiple exports create separate files', () => {
    const filePath1 = exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    // Small delay to ensure different timestamp
    const filePath2 = exportToFile(db, 'file-export-test', TEST_EXPORT_DIR);

    // Both files should exist (timestamps may differ)
    expect(existsSync(filePath1)).toBe(true);
    expect(existsSync(filePath2)).toBe(true);
  });
});
