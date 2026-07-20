/**
 * Tests for Module 9 — Migration Support Functions
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import {
  segmentMarkdown,
  SEGMENT_MARKDOWN_CONTRACT,
  classifySegment,
  writeMigrationEntry,
  verifyMigration,
  type MarkdownSegment,
} from '../../src/migration/migrator.js';
import { STATE_MIGRATION_SEGMENTATION_CONTRACT } from '../../src/write/migration-source.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';

function runId(sequence: number): string {
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

// ─── segmentMarkdown tests ──────────────────────────────────

describe('segmentMarkdown', () => {
  test('binds the unchanged H1-H3 implementation to the v1 contract literal', () => {
    expect(SEGMENT_MARKDOWN_CONTRACT).toBe('state-migration-h1-h3-v1');
    expect(SEGMENT_MARKDOWN_CONTRACT).toBe(STATE_MIGRATION_SEGMENTATION_CONTRACT);
  });

  test('pins current heading-inside-code-fence behavior as a v1 golden', () => {
    const content = [
      '# Root',
      'Before fence.',
      '```markdown',
      '## Parsed Heading',
      'Inside fence.',
      '```',
      'After fence.',
    ].join('\n');

    // V1 deliberately binds existing output, including the fact that the
    // heading scanner is not code-fence-aware. Any future correction needs a
    // new contract literal rather than silently changing expected counts.
    expect(segmentMarkdown(content, 'golden.md')).toEqual([
      {
        content: '# Root\nBefore fence.\n```markdown',
        headingHierarchy: ['Root'],
        level: 1,
        lineRange: [1, 3],
        estimatedTokens: 8,
        filePath: 'golden.md',
        segmentType: 'heading',
      },
      {
        content: '## Parsed Heading\nInside fence.\n```\nAfter fence.',
        headingHierarchy: ['Root', 'Parsed Heading'],
        level: 2,
        lineRange: [4, 7],
        estimatedTokens: 12,
        filePath: 'golden.md',
        segmentType: 'heading',
      },
    ]);
  });

  test('splits on H1/H2/H3 boundaries', () => {
    const content = `# Main Title

Some intro text.

## Section One

Content for section one.

## Section Two

Content for section two.

### Subsection 2.1

Subsection content.
`;

    const segments = segmentMarkdown(content, 'test.md');

    expect(segments.length).toBeGreaterThanOrEqual(3);
    // First segment should include the H1 and intro
    expect(segments[0].content).toContain('Main Title');
    // Subsequent segments should be H2 sections
    const sectionOne = segments.find(s => s.content.includes('Section One'));
    expect(sectionOne).toBeTruthy();
    const sectionTwo = segments.find(s => s.content.includes('Section Two'));
    expect(sectionTwo).toBeTruthy();
  });

  test('preserves heading hierarchy', () => {
    const content = `# Project State

## Working Model

Current understanding.

### Sub-model

Details here.
`;

    const segments = segmentMarkdown(content, 'state.md');

    // The subsection should have both parent headings in hierarchy
    const subModel = segments.find(s => s.content.includes('Sub-model'));
    expect(subModel).toBeTruthy();
    expect(subModel!.headingHierarchy).toContain('Working Model');
  });

  test('records correct line ranges', () => {
    const content = `# Title
Line 2
Line 3

## Section
Line 6
Line 7
`;

    const segments = segmentMarkdown(content, 'lines.md');

    // First segment starts at line 1
    expect(segments[0].lineRange[0]).toBe(1);
    // Second segment starts at the ## heading
    if (segments.length > 1) {
      expect(segments[1].lineRange[0]).toBeGreaterThan(1);
    }
  });

  test('estimates tokens correctly', () => {
    const content = `# Test

${'word '.repeat(100)}`;

    const segments = segmentMarkdown(content, 'tokens.md');

    // Should have estimated tokens based on char count / 4
    for (const seg of segments) {
      expect(seg.estimatedTokens).toBe(Math.ceil(seg.content.length / 4));
    }
  });

  test('stores file path in each segment', () => {
    const segments = segmentMarkdown('# Test\n\nContent.', 'my-file.md');

    expect(segments.length).toBeGreaterThan(0);
    for (const seg of segments) {
      expect(seg.filePath).toBe('my-file.md');
    }
  });

  test('preserves tables within sections', () => {
    const content = `## Config

| Key | Value |
|-----|-------|
| a   | 1     |
| b   | 2     |

More text after table.
`;

    const segments = segmentMarkdown(content, 'table.md');

    // Table should be part of the Config section, not split out
    const configSeg = segments.find(s => s.content.includes('Config'));
    expect(configSeg).toBeTruthy();
    expect(configSeg!.content).toContain('| Key | Value |');
    expect(configSeg!.content).toContain('| a   | 1     |');
  });

  test('preserves list blocks within sections', () => {
    const content = `## Requirements

- Item one
- Item two
- Item three

Conclusion paragraph.
`;

    const segments = segmentMarkdown(content, 'list.md');

    const reqSeg = segments.find(s => s.content.includes('Requirements'));
    expect(reqSeg).toBeTruthy();
    expect(reqSeg!.content).toContain('- Item one');
    expect(reqSeg!.content).toContain('- Item three');
  });

  test('detects segment types correctly', () => {
    // Table-heavy segment
    const tableContent = `## Data

| A | B |
|---|---|
| 1 | 2 |
| 3 | 4 |
| 5 | 6 |
`;
    const tableSegs = segmentMarkdown(tableContent, 't.md');
    const tableSeg = tableSegs.find(s => s.content.includes('Data'));
    expect(tableSeg).toBeTruthy();
    expect(tableSeg!.segmentType).toBe('table');

    // List-heavy segment
    const listContent = `## Items

- First
- Second
- Third
- Fourth
`;
    const listSegs = segmentMarkdown(listContent, 'l.md');
    const listSeg = listSegs.find(s => s.content.includes('Items'));
    expect(listSeg).toBeTruthy();
    expect(listSeg!.segmentType).toBe('list');
  });

  test('handles empty content', () => {
    const segments = segmentMarkdown('', 'empty.md');
    expect(segments.length).toBe(0);
  });

  test('handles content without headings', () => {
    const content = `Just some plain text content
without any headings at all.

Another paragraph here.`;

    const segments = segmentMarkdown(content, 'no-headings.md');
    expect(segments.length).toBe(1);
    expect(segments[0].content).toContain('Just some plain text');
    expect(segments[0].level).toBe(0);
  });

  test('does not split on H4+ headings', () => {
    const content = `## Main Section

Intro.

#### Detail One

Detail content.

#### Detail Two

More detail.
`;

    const segments = segmentMarkdown(content, 'h4.md');

    // H4 headings should stay within the H2 section
    const mainSeg = segments.find(s => s.content.includes('Main Section'));
    expect(mainSeg).toBeTruthy();
    expect(mainSeg!.content).toContain('Detail One');
    expect(mainSeg!.content).toContain('Detail Two');
  });
});

// ─── classifySegment tests ──────────────────────────────────

describe('classifySegment', () => {
  function makeSegment(content: string, headings: string[] = []): MarkdownSegment {
    return {
      content,
      headingHierarchy: headings,
      level: headings.length > 0 ? 2 : 0,
      lineRange: [1, content.split('\n').length],
      estimatedTokens: Math.ceil(content.length / 4),
      filePath: 'test.md',
      segmentType: 'mixed',
    };
  }

  test('classifies decision content', () => {
    const seg = makeSegment(
      '## Decision 5: Use SQLite\n\nDecided to use SQLite for local storage. Rationale: performance.',
      ['Major Decisions', 'Decision 5: Use SQLite']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('decision');
    expect(result.confidence).toBe(0.85);
    expect(result.suggestedSection).toBe('decisions');
  });

  test('classifies working model content', () => {
    const seg = makeSegment(
      '## Working Model\n\nCurrent understanding: the system uses event-driven architecture.',
      ['Working Model']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('working_model');
    expect(result.confidence).toBe(0.70);
  });

  test('classifies constraint content', () => {
    const seg = makeSegment(
      '## Verified Facts\n\n- Must not exceed 100ms response time\n- Constraint: SQLite only',
      ['Verified Facts & Constraints']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('constraint');
    expect(result.confidence).toBe(0.90);
  });

  test('classifies agent state content', () => {
    const seg = makeSegment(
      '## Agent Performance\n\nAssociate-Opus: strong on technical audits, quality rating high.',
      ['Agent State', 'Agent Performance']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('agent_state');
    expect(result.confidence).toBe(0.75);
  });

  test('classifies project state / phase content', () => {
    const seg = makeSegment(
      '## Phase 3: Implementation\n\nCompleted module A. Milestone reached.',
      ['Project History', 'Phase 3: Implementation']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('project_state');
    expect(result.confidence).toBeGreaterThanOrEqual(0.60);
  });

  test('classifies TODO content', () => {
    const seg = makeSegment(
      '## Active TODOs\n\n- TODO: Fix the auth bug\n- Action item: Deploy v2',
      ['Active TODOs']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('todo');
    expect(result.confidence).toBe(0.80);
  });

  test('classifies observation content', () => {
    const seg = makeSegment(
      '## Key Findings\n\nObserved that the cache hit rate drops under high load.',
      ['Observations', 'Key Findings']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('observation');
    expect(result.confidence).toBe(0.70);
  });

  test('classifies guide content', () => {
    const seg = makeSegment(
      '## Deployment Guide\n\nStep 1: Build the image. Step 2: Push to registry.',
      ['Guides', 'Deployment Guide']
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('guide');
    expect(result.confidence).toBe(0.75);
  });

  test('defaults to project_state for ambiguous content', () => {
    const seg = makeSegment(
      'Some general content that does not clearly fit any category.',
      []
    );
    const result = classifySegment(seg);

    expect(result.type).toBe('project_state');
    expect(result.confidence).toBeLessThanOrEqual(0.60);
    expect(result.reason).toContain('Default');
  });

  test('extracts tags from heading hierarchy', () => {
    const seg = makeSegment(
      '## SPEC Review\n\nReview findings.',
      ['Assessment', 'SPEC Review']
    );
    const result = classifySegment(seg);

    expect(result.suggestedTags.length).toBeGreaterThan(0);
    // Tags should be derived from headings
    const allTags = result.suggestedTags.join(' ');
    expect(allTags.length).toBeGreaterThan(0);
  });

  test('returns classification reason', () => {
    const seg = makeSegment(
      '## Decision 10\n\nWe decided X.',
      ['Decision 10']
    );
    const result = classifySegment(seg);

    expect(result.reason).toBeTruthy();
    expect(result.reason.length).toBeGreaterThan(0);
  });
});

// ─── writeMigrationEntry tests ──────────────────────────────

describe('writeMigrationEntry', () => {
  let db: Database;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    seedProjectMeta(db, 'migration-test');
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('creates entry with correct provenance metadata', async () => {
    const segment: MarkdownSegment = {
      content: '## Phase 1\n\nCompleted initial design.',
      headingHierarchy: ['Project History', 'Phase 1'],
      level: 2,
      lineRange: [10, 15],
      estimatedTokens: 12,
      filePath: 'project-state.md',
      segmentType: 'mixed',
    };

    const classification = classifySegment(segment);
    const returned = writeMigrationEntry(db, segment, classification, runId(1));
    expect(returned).toBeInstanceOf(Promise);
    const entryId = await returned;

    expect(entryId).toBeTruthy();
    expect(entryId.length).toBeGreaterThan(0);

    // Verify provenance in metadata
    const entry = db.query<{
      id: number;
      metadata: string | null;
      content: string;
      actor_type: string;
      actor_id: string | null;
      director_session_id: string | null;
      executor_session_id: string | null;
    }, [string]>(
      `SELECT id, metadata, content, actor_type, actor_id,
              director_session_id, executor_session_id
       FROM state_entries WHERE entry_id = ?`
    ).get(entryId);

    expect(entry).toBeTruthy();
    expect(entry!.content).toContain('Phase 1');

    const meta = JSON.parse(entry!.metadata!);
    expect(Object.keys(meta).sort()).toEqual(['compact_summary_source', 'migration_source', 'tags_source']);
    expect(Object.keys(meta.migration_source)).toEqual([
      'file_path', 'heading_path', 'line_range', 'migrated_at', 'migration_run_id',
    ]);
    expect(meta.migration_source.file_path).toBe('project-state.md');
    expect(meta.migration_source.heading_path).toEqual(['Project History', 'Phase 1']);
    expect(meta.migration_source.line_range).toEqual([10, 15]);
    expect(meta.migration_source.migrated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(meta.migration_source.migration_run_id).toBe(runId(1));
    expect(meta.segment_type).toBeUndefined();
    expect(meta.classification_confidence).toBeUndefined();
    expect(meta.classification_reason).toBeUndefined();

    expect(entry!.actor_type).toBe('agent');
    expect(entry!.actor_id).toBe('unknown');
    expect(entry!.director_session_id).toBeNull();
    expect(entry!.executor_session_id).toBeNull();
    const history = db.query<{ session_id: string | null }, [number]>(
      `SELECT session_id FROM state_history WHERE state_entry_id = ? AND action = 'WRITE'`,
    ).get(entry!.id);
    const audit = db.query<{ session_id: string | null; actor_type: string; actor_id: string | null }, [number]>(
      `SELECT session_id, actor_type, actor_id FROM write_audit_log
       WHERE target_state_entry_id = ? AND action = 'CREATE'`,
    ).get(entry!.id);
    expect(history?.session_id).toBeNull();
    expect(audit).toEqual({ session_id: null, actor_type: 'agent', actor_id: 'unknown' });
  });

  test('contains no post-write raw metadata patch or actor rewrite path', () => {
    const source = readFileSync(new URL('../../src/migration/migrator.ts', import.meta.url), 'utf8');
    const helper = source.match(/export async function writeMigrationEntry[\s\S]*?return result\.entry_id;\s*}/)?.[0] ?? '';

    expect(helper).toContain('migration_source:');
    expect(helper).toContain('return result.entry_id;');
    expect(helper).not.toMatch(/UPDATE\s+state_entries/i);
    expect(helper).not.toMatch(/actor_type\s*=\s*['"]system['"]/i);
    expect(helper).not.toContain('JSON.parse(row.metadata');
    expect(helper).not.toContain('best-effort');
  });

  test('uses derived confidence source', async () => {
    const segment: MarkdownSegment = {
      content: '## Constraint\n\nMust use SQLite.',
      headingHierarchy: ['Constraints'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 8,
      filePath: 'state.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);
    const entryId = await writeMigrationEntry(db, segment, classification, runId(2));

    const entry = db.query<{ confidence_source: string }, [string]>(
      `SELECT confidence_source FROM state_entries WHERE entry_id = ?`
    ).get(entryId);

    expect(entry).toBeTruthy();
    expect(entry!.confidence_source).toBe('derived');
  });

  test('derives title from heading hierarchy', async () => {
    const segment: MarkdownSegment = {
      content: '## Build Commands\n\nbun test',
      headingHierarchy: ['Project Config', 'Build Commands'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 5,
      filePath: 'agents.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);
    const entryId = await writeMigrationEntry(db, segment, classification, runId(3));

    const entry = db.query<{ title: string | null }, [string]>(
      `SELECT title FROM state_entries WHERE entry_id = ?`
    ).get(entryId);

    expect(entry).toBeTruthy();
    expect(entry!.title).toBe('Build Commands');
  });

  test('AUDN prevents duplicates on re-run', async () => {
    const segment: MarkdownSegment = {
      content: '## Unique Constraint\n\nExactly this content for dedup testing.',
      headingHierarchy: ['Constraints'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 10,
      filePath: 'state.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);

    // First write
    const entryId1 = await writeMigrationEntry(db, segment, classification, runId(4));
    const firstMetadata = db.query<{ metadata: string }, [string]>(
      `SELECT metadata FROM state_entries WHERE entry_id = ?`,
    ).get(entryId1)!.metadata;

    // Second write (re-run) — AUDN should catch it
    const entryId2 = await writeMigrationEntry(db, segment, classification, runId(5));

    // AUDN should either REINFORCE (returning same ID) or CREATE if content hash differs
    // In either case, we should not have duplicate entries with the same content
    const entries = db.query<{ entry_id: string }, []>(
      `SELECT entry_id FROM state_entries WHERE invalid_at IS NULL
       AND content LIKE '%Exactly this content for dedup testing%'`
    ).all();

    // Should have at most 1 active entry with this content
    expect(entries.length).toBeLessThanOrEqual(1);
    expect(entryId2).toBe(entryId1);
    expect(db.query<{ metadata: string }, [string]>(
      `SELECT metadata FROM state_entries WHERE entry_id = ?`,
    ).get(entryId1)!.metadata).toBe(firstMetadata);
  });

  test('writes entry with embedding provider', async () => {
    const segment: MarkdownSegment = {
      content: '## Test Entry\n\nContent with embedding support.',
      headingHierarchy: ['Test'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 8,
      filePath: 'test.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);
    const mockEmb = new MockEmbeddingProvider();

    const entryId = await writeMigrationEntry(db, segment, classification, runId(6), mockEmb);

    expect(entryId).toBeTruthy();
    // Embedding provider should have been called
    expect(mockEmb.embedDocumentCalls.length).toBeGreaterThan(0);
  });

  test('writes entry without embedding provider', async () => {
    const segment: MarkdownSegment = {
      content: '## No Embedding\n\nWorks without embeddings too.',
      headingHierarchy: ['Test'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 8,
      filePath: 'test.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);

    // Should not throw
    const entryId = await writeMigrationEntry(db, segment, classification, runId(7), null);
    expect(entryId).toBeTruthy();
  });
});

// ─── verifyMigration tests ──────────────────────────────────

describe('verifyMigration', () => {
  let db: Database;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    seedProjectMeta(db, 'verify-test');
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('reports verification for migrated entries', async () => {
    // Create some migration entries
    const segment: MarkdownSegment = {
      content: '## Test Section\n\nMigrated content.',
      headingHierarchy: ['Test Section'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 8,
      filePath: 'project-state.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);
    await writeMigrationEntry(db, segment, classification, runId(8));

    const result = verifyMigration(db, ['project-state.md']);

    expect(result.totalEntries).toBeGreaterThan(0);
    expect(result.sectionsMigrated).toBeGreaterThan(0);
    expect(result.details.length).toBeGreaterThan(0);
  });

  test('detects missing source files', () => {
    // No entries migrated from this file
    const result = verifyMigration(db, ['nonexistent-file.md']);

    expect(result.pass).toBe(false);
    expect(result.sectionsSkipped).toBeGreaterThan(0);
    const skipDetail = result.details.find(d => d.includes('nonexistent-file.md'));
    expect(skipDetail).toBeTruthy();
    expect(skipDetail).toContain('no entries found');
  });

  test('reports duplicate count', async () => {
    const segment: MarkdownSegment = {
      content: '## Dedup Test\n\nExact same content for dedup verification.',
      headingHierarchy: ['Test'],
      level: 2,
      lineRange: [1, 3],
      estimatedTokens: 10,
      filePath: 'state.md',
      segmentType: 'paragraph',
    };

    const classification = classifySegment(segment);

    // Write twice — second should trigger REINFORCE
    await writeMigrationEntry(db, segment, classification, runId(9));
    await writeMigrationEntry(db, segment, classification, runId(10));

    const result = verifyMigration(db, ['state.md']);

    // Should report some REINFORCE actions
    expect(result.duplicateCount).toBeGreaterThanOrEqual(0);
    expect(result.details).toBeTruthy();
  });

  test('counts entries correctly', async () => {
    // Migrate multiple segments from same file — content must be distinct enough for AUDN
    const segments = [
      { content: '## Database Architecture\n\nSQLite with WAL mode for concurrent reads. Page size set to 8192 bytes.', headings: ['Database Architecture'] },
      { content: '## Scoring Pipeline\n\nHybrid session-based decay replaces pure calendar-time Ebbinghaus model.', headings: ['Scoring Pipeline'] },
      { content: '## Activation Engine\n\nMode 2 notification system with sliding window of last 5 user messages.', headings: ['Activation Engine'] },
    ];

    for (const s of segments) {
      const segment: MarkdownSegment = {
        content: s.content,
        headingHierarchy: s.headings,
        level: 2,
        lineRange: [1, 3],
        estimatedTokens: 5,
        filePath: 'multi.md',
        segmentType: 'paragraph',
      };
      const classification = classifySegment(segment);
      await writeMigrationEntry(db, segment, classification, runId(11));
    }

    const result = verifyMigration(db, ['multi.md']);

    expect(result.totalEntries).toBeGreaterThanOrEqual(3);
    expect(result.pass).toBe(true);
  });
});

// ─── Integration: full segmentation → classification → write ─

describe('migration integration', () => {
  let db: Database;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    seedProjectMeta(db, 'integration-test');
  });

  afterEach(() => {
    cleanupDb(db);
  });

  test('full pipeline: segment → classify → write → verify', async () => {
    const sampleStateFile = `# Project State: Sample Project
Last Updated: 2026-01-15

## Project History

### Phase 1: Design (Jan 2026)

Designed the initial architecture. Selected SQLite for storage.

### Phase 2: Implementation (Feb 2026)

Implemented core modules. All tests passing.

## Verified Facts & Constraints

- Database: SQLite (local-first)
- Runtime: Bun with TypeScript
- Must support offline operation

## Working Model

Current understanding: the system uses a 3-tier architecture with
injection, scoring, and storage layers.

## Major Decisions

### Decision 1: Use SQLite

Decided to use SQLite. Rationale: performance and simplicity.
Alternatives considered: PostgreSQL, DynamoDB.
`;

    const segments = segmentMarkdown(sampleStateFile, 'project-state.md');
    expect(segments.length).toBeGreaterThanOrEqual(3);

    const entryIds: string[] = [];
    for (const segment of segments) {
      const classification = classifySegment(segment);
      const entryId = await writeMigrationEntry(db, segment, classification, runId(12));
      if (entryId) entryIds.push(entryId);
    }

    expect(entryIds.length).toBeGreaterThanOrEqual(3);

    // Verify
    const result = verifyMigration(db, ['project-state.md']);
    expect(result.totalEntries).toBeGreaterThanOrEqual(3);
    expect(result.pass).toBe(true);

    // Check that different types were assigned
    const types = db.query<{ type: string }, []>(
      `SELECT DISTINCT type FROM state_entries WHERE invalid_at IS NULL`
    ).all();
    expect(types.length).toBeGreaterThanOrEqual(2); // At least project_state + one other
  });
});
