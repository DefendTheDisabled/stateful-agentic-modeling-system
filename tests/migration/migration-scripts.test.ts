import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { segmentMarkdown } from '../../src/migration/migrator.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { writeEntry } from '../../src/write/tools.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

const SEGMENT_SCRIPT = fileURLToPath(new URL('../integration/segment-file.ts', import.meta.url));
const SEED_SCRIPT = fileURLToPath(new URL('../integration/seed-from-projectstate.ts', import.meta.url));

describe('CP-065 migration scripts', () => {
  test('batch-generator header names the actual output contract and no stale segments file', () => {
    const source = readFileSync(SEGMENT_SCRIPT, 'utf8');
    expect(source).toContain('.migration-batches/<source-basename>/all-segments.json');
    expect(source).toContain('.migration-batches/<source-basename>/batch-NN.json');
    expect(source).not.toContain('.segments.json');
  });

  test('batch generator preserves manifest path identity, every non-empty segment, exact shape, and system hash', () => {
    const root = mkdtempSync(join(tmpdir(), 'sams-cp065-segment-'));
    const manifestPath = 'legacy/state/project-state.md';
    const sourcePath = join(root, 'legacy', 'state', 'project-state.md');
    const content = [
      'Preamble observed on 2026-07-18T13:00.',
      '',
      '# Root',
      'Root body dated 2026-07-18.',
      '',
      '## Tiny',
      'x',
      '',
      '### Child',
      '   Child     content with whitespace.   ',
      '',
    ].join('\n');
    mkdirSync(join(root, 'legacy', 'state'), { recursive: true });
    writeFileSync(sourcePath, content, 'utf8');

    try {
      const child = Bun.spawnSync({
        cmd: [process.execPath, SEGMENT_SCRIPT, manifestPath],
        cwd: root,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = new TextDecoder().decode(child.stdout);
      const stderr = new TextDecoder().decode(child.stderr);
      expect(child.exitCode, `${stdout}\n${stderr}`).toBe(0);

      const outputPath = join(root, 'legacy', 'state', '.migration-batches', 'project-state', 'all-segments.json');
      const output = JSON.parse(readFileSync(outputPath, 'utf8')) as Array<Record<string, unknown>>;
      const expectedSegments = segmentMarkdown(content, manifestPath);
      expect(expectedSegments.every(segment => segment.content.trim().length > 0)).toBe(true);
      expect(output).toHaveLength(expectedSegments.length);
      expect(output.some(segment => String(segment.content).length < 30)).toBe(true);

      const exactKeys = [
        'index',
        'filePath',
        'heading',
        'hierarchy',
        'level',
        'lineRange',
        'estimatedTokens',
        'segmentType',
        'expectedContentHash',
        'content',
      ];
      for (const [index, actual] of output.entries()) {
        const expected = expectedSegments[index];
        expect(Object.keys(actual)).toEqual(exactKeys);
        expect(actual).toEqual({
          index,
          filePath: manifestPath,
          heading: expected.headingHierarchy.at(-1) ?? '(preamble)',
          hierarchy: expected.headingHierarchy,
          level: expected.level,
          lineRange: expected.lineRange,
          estimatedTokens: expected.estimatedTokens,
          segmentType: expected.segmentType,
          expectedContentHash: computeContentHash(expected.content),
          content: expected.content,
        });
      }

      expect(stdout).toContain(`Total non-empty segments retained: ${expectedSegments.length}`);
      expect(stdout).toContain('Output directory:');
      expect(stdout).not.toMatch(/meaningful|too small|skipped/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('batch expectedContentHash equals the persisted system content_hash for date and whitespace fixture', async () => {
    const content = '  Migrated on 2026-07-18T13:00.  \n\n  Multiple     spaces remain source bytes.  ';
    const expectedContentHash = computeContentHash(content);
    const { db } = createTestDb();
    seedProjectMeta(db, 'migration-script-hash-test');

    try {
      const result = await writeEntry(db, {
        type: 'observation',
        content,
        migration_source: {
          file_path: 'legacy/hash-fixture.md',
          heading_path: [],
          line_range: [1, 3],
          migrated_at: '2026-07-18T13:00:00-06:00',
          migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
        },
        skip_audn: true,
      }, null);
      const row = db.query<{ content_hash: string }, [string]>(
        `SELECT content_hash FROM state_entries WHERE entry_id = ?`,
      ).get(result.entry_id)!;
      expect(row.content_hash).toBe(expectedContentHash);
    } finally {
      try { db.close(); } catch {}
    }
  });

  test('compatibility seed uses one run UUID, keeps live guard, and has no tiny-segment filter', () => {
    const source = readFileSync(SEED_SCRIPT, 'utf8');
    expect(source.match(/randomUUID\(\)/g)).toHaveLength(1);
    expect(source.indexOf('const runId = randomUUID();')).toBeGreaterThan(-1);
    expect(source.indexOf('const runId = randomUUID();')).toBeLessThan(source.indexOf('for (const segment of segments)'));
    expect(source).toContain('writeMigrationEntry(db, segment, classification, runId, embeddingProvider)');
    expect(source).toContain("requireLiveDbConfirmation('seed-from-projectstate.ts')");
    expect(source).not.toMatch(/content\.length\s*<\s*30|too small|skipped/i);
  });
});
