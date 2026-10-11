import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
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
import { parseCanonicalMigrationManifestV1Json } from '../../src/write/migration-source.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

const SEGMENT_SCRIPT = fileURLToPath(new URL('../integration/segment-file.ts', import.meta.url));
const SEED_SCRIPT = fileURLToPath(new URL('../integration/seed-from-projectstate.ts', import.meta.url));
const RUN_ID = '123e4567-e89b-42d3-a456-426614174000';
const STARTED_AT = '2026-07-19T18:29:00-06:00';

function runSegmentScript(cwd: string, args: string[], stdin?: Uint8Array) {
  const child = Bun.spawnSync({
    cmd: [process.execPath, SEGMENT_SCRIPT, ...args],
    cwd,
    stdin: stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: child.exitCode,
    stdout: new TextDecoder().decode(child.stdout),
    stderr: new TextDecoder().decode(child.stderr),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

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

  test('CP-066 aggregate preflight emits one canonical stdout string from raw BOM/CRLF bytes and writes no batches', () => {
    const root = mkdtempSync(join(tmpdir(), 'sams-cp066-preflight-'));
    const bomIdentity = 'a-bom.md';
    const emptyIdentity = 'm-empty.md';
    const crlfIdentity = 'z-crlf.md';
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('# BOM\nBody\n', 'utf8'),
    ]);
    const crlfBytes = Buffer.from('# CRLF\r\nBody\r\n', 'utf8');
    writeFileSync(join(root, bomIdentity), bomBytes);
    writeFileSync(join(root, emptyIdentity), Buffer.alloc(0));
    writeFileSync(join(root, crlfIdentity), crlfBytes);

    try {
      const result = runSegmentScript(root, [
        'preflight-manifest',
        '--root', root,
        '--run-id', RUN_ID,
        '--started-at', STARTED_AT,
        '--file', crlfIdentity,
        '--file', bomIdentity,
        '--file', emptyIdentity,
      ]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout.endsWith('\n')).toBe(false);
      expect(result.stderr).toContain('Preflight verified 3 source file(s).');

      const canonical = parseCanonicalMigrationManifestV1Json(result.stdout);
      expect(result.stdout).toBe(canonical.canonical_json);
      expect(canonical.manifest.source_files.map(source => source.file_path)).toEqual([
        bomIdentity,
        emptyIdentity,
        crlfIdentity,
      ]);
      const fatal = new TextDecoder('utf-8', { fatal: true });
      expect(canonical.manifest.source_files).toEqual([
        {
          file_path: bomIdentity,
          sha256: sha256(bomBytes),
          expected_segments: segmentMarkdown(fatal.decode(bomBytes), bomIdentity).length,
        },
        {
          file_path: emptyIdentity,
          sha256: sha256(Buffer.alloc(0)),
          expected_segments: 0,
        },
        {
          file_path: crlfIdentity,
          sha256: sha256(crlfBytes),
          expected_segments: segmentMarkdown(fatal.decode(crlfBytes), crlfIdentity).length,
        },
      ]);
      expect(sha256(crlfBytes)).not.toBe(sha256(Buffer.from('# CRLF\nBody\n', 'utf8')));
      expect(existsSync(join(root, '.migration-batches'))).toBe(false);

      const materialized = runSegmentScript(root, [
        'materialize-manifest',
        '--root', root,
        '--manifest-json', '-',
        '--file', bomIdentity,
      ], Buffer.from(result.stdout, 'utf8'));
      expect(materialized.exitCode, materialized.stderr).toBe(0);
      const bomOutput = JSON.parse(readFileSync(
        join(root, '.migration-batches', 'a-bom', 'all-segments.json'),
        'utf8',
      )) as Array<{ content: string }>;
      expect(bomOutput[0].content).toBe('# BOM\nBody');
      expect(bomOutput[0].content.charCodeAt(0)).not.toBe(0xfeff);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('CP-066 preflight rejects invalid UTF-8 and zero aggregate before manifest or batch output', () => {
    const root = mkdtempSync(join(tmpdir(), 'sams-cp066-invalid-'));
    writeFileSync(join(root, 'invalid.md'), Buffer.from([0xc3, 0x28]));
    writeFileSync(join(root, 'empty.md'), Buffer.alloc(0));

    try {
      for (const [identity, expectedError] of [
        ['invalid.md', 'not valid UTF-8'],
        ['empty.md', 'Aggregate expected_segments must be greater than zero'],
      ] as const) {
        const result = runSegmentScript(root, [
          'preflight-manifest',
          '--root', root,
          '--run-id', RUN_ID,
          '--started-at', STARTED_AT,
          '--file', identity,
        ]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain(expectedError);
      }
      expect(existsSync(join(root, '.migration-batches'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('CP-066 preflight enforces project-relative containment and duplicate-realpath rejection', () => {
    const outer = mkdtempSync(join(tmpdir(), 'sams-cp066-paths-'));
    const root = join(outer, 'project');
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'source.md'), '# Source\nBody\n', 'utf8');
    writeFileSync(join(outer, 'outside.md'), '# Outside\nBody\n', 'utf8');

    const common = ['--root', root, '--run-id', RUN_ID, '--started-at', STARTED_AT];
    try {
      const alias = runSegmentScript(root, [
        'preflight-manifest', ...common,
        '--file', 'docs/source.md',
        '--file', 'docs/./source.md',
      ]);
      expect(alias.exitCode).not.toBe(0);
      expect(alias.stderr).toContain('resolve to the same file');

      const escape = runSegmentScript(root, [
        'preflight-manifest', ...common,
        '--file', '../outside.md',
      ]);
      expect(escape.exitCode).not.toBe(0);
      expect(escape.stderr).toContain('outside project root');

      const absolute = runSegmentScript(root, [
        'preflight-manifest', ...common,
        '--file', join(root, 'docs', 'source.md'),
      ]);
      expect(absolute.exitCode).not.toBe(0);
      expect(absolute.stderr).toContain('project-relative');
      expect(existsSync(join(root, 'docs', '.migration-batches'))).toBe(false);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test('CP-066 manifest materialization preserves identity and stops on post-preflight mutation before batches', () => {
    const root = mkdtempSync(join(tmpdir(), 'sams-cp066-materialize-'));
    const identity = 'nested/state.md';
    const sourcePath = join(root, 'nested', 'state.md');
    const outputDir = join(root, 'nested', '.migration-batches', 'state');
    mkdirSync(join(root, 'nested'), { recursive: true });
    writeFileSync(sourcePath, '# State\nOriginal.\n\n## Child\nExact.\n', 'utf8');

    try {
      const preflight = runSegmentScript(root, [
        'preflight-manifest',
        '--root', root,
        '--run-id', RUN_ID,
        '--started-at', STARTED_AT,
        '--file', identity,
      ]);
      expect(preflight.exitCode, preflight.stderr).toBe(0);

      const materialized = runSegmentScript(root, [
        'materialize-manifest',
        '--root', root,
        '--manifest-json', '-',
        '--file', identity,
      ], Buffer.from(preflight.stdout, 'utf8'));
      expect(materialized.exitCode, materialized.stderr).toBe(0);
      const output = JSON.parse(readFileSync(join(outputDir, 'all-segments.json'), 'utf8')) as Array<{ filePath: string }>;
      expect(output.length).toBe(2);
      expect(output.every(segment => segment.filePath === identity)).toBe(true);

      rmSync(outputDir, { recursive: true, force: true });
      writeFileSync(sourcePath, '# State\nMUTATED.\n\n## Child\nExact.\n', 'utf8');
      const mutated = runSegmentScript(root, [
        'materialize-manifest',
        '--root', root,
        '--manifest-json', preflight.stdout,
        '--file', identity,
      ]);
      expect(mutated.exitCode).not.toBe(0);
      expect(mutated.stderr).toContain('differs from accepted manifest');
      expect(existsSync(outputDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('compatibility seed uses one run UUID, keeps live guard, and has no tiny-segment filter', () => {
    const source = readFileSync(SEED_SCRIPT, 'utf8');
    expect(source).toContain('LEGACY/COMPATIBILITY DIRECT WRITER');
    expect(source).toMatch(/not\s+\*\s+the operational path for a new manifest-backed Markdown migration/);
    expect(source.match(/randomUUID\(\)/g)).toHaveLength(1);
    expect(source.indexOf('const runId = randomUUID();')).toBeGreaterThan(-1);
    expect(source.indexOf('const runId = randomUUID();')).toBeLessThan(source.indexOf('for (const segment of segments)'));
    expect(source).toContain('writeMigrationEntry(db, segment, classification, runId, null)');
    expect(source).not.toContain('MockEmbeddingProvider');
    expect(source).toContain("requireLiveDbConfirmation('seed-from-projectstate.ts')");
    expect(source).not.toMatch(/content\.length\s*<\s*30|too small|skipped/i);
    expect(source).not.toMatch(/migration_manifest.*(?:required|gate)/i);
  });
});
