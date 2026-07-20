import { describe, expect, test } from 'bun:test';
import { ValidationError } from '../../src/errors.js';
import {
  MIGRATION_MANIFEST_MAX_UTF8_BYTES,
  STATE_MIGRATION_SEGMENTATION_CONTRACT,
  canonicalizeMigrationManifestV1,
  parseCanonicalMigrationManifestV1Json,
  parseMigrationSource,
} from '../../src/write/migration-source.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
    started_at: '2026-07-19T18:29:00-06:00',
    source_kind: 'markdown_state_files',
    segmentation_contract: STATE_MIGRATION_SEGMENTATION_CONTRACT,
    source_files: [
      { file_path: 'project-state.md', sha256: HASH_A, expected_segments: 3 },
    ],
    ...overrides,
  };
}

describe('MigrationManifestV1 shared canonicalizer (CP-066)', () => {
  test('accepts the exact contract and returns fresh canonical values', () => {
    const input = manifest();
    const result = canonicalizeMigrationManifestV1(input);

    expect(result.manifest).not.toBe(input);
    expect(result.manifest.source_files).not.toBe(input.source_files);
    expect(result.canonical_json).toBe(JSON.stringify(result.manifest));
    expect(parseCanonicalMigrationManifestV1Json(result.canonical_json)).toEqual(result);
  });

  test('sorts source_files by locale-independent ordinal path comparison', () => {
    const result = canonicalizeMigrationManifestV1(manifest({
      source_files: [
        { file_path: 'z/state.md', sha256: HASH_B, expected_segments: 1 },
        { file_path: 'A/state.md', sha256: HASH_A, expected_segments: 2 },
      ],
    }));
    expect(result.manifest.source_files.map(source => source.file_path)).toEqual([
      'A/state.md',
      'z/state.md',
    ]);
    expect(parseCanonicalMigrationManifestV1Json(result.canonical_json).canonical_json).toBe(result.canonical_json);
  });

  test('rejects non-object, array, custom-prototype, symbol, and accessor top-level values', () => {
    for (const value of [null, 'x', 1, [], Object.create({ inherited: true })]) {
      expect(() => canonicalizeMigrationManifestV1(value)).toThrow(ValidationError);
    }

    const symbolValue = manifest();
    Object.defineProperty(symbolValue, Symbol('extra'), { value: true });
    expect(() => canonicalizeMigrationManifestV1(symbolValue)).toThrow(/symbol/i);

    const accessorValue = manifest();
    Object.defineProperty(accessorValue, 'version', { get: () => 1, enumerable: true });
    expect(() => canonicalizeMigrationManifestV1(accessorValue)).toThrow(/data property/i);
  });

  test('rejects missing and extra top-level or source-item fields', () => {
    const missing = manifest();
    delete missing.started_at;
    expect(() => canonicalizeMigrationManifestV1(missing)).toThrow(/started_at/);
    expect(() => canonicalizeMigrationManifestV1(manifest({ extra: true }))).toThrow(/extra/);
    expect(() => canonicalizeMigrationManifestV1(manifest({
      source_files: [{ file_path: 'x.md', sha256: HASH_A, expected_segments: 1, extra: true }],
    }))).toThrow(/extra/);
  });

  test('rejects invalid version, UUID, timestamp, source kind, and segmentation literal', () => {
    const cases = [
      { version: 2 },
      { migration_run_id: 'not-a-uuid' },
      { started_at: '2026-07-19' },
      { source_kind: 'session_history' },
      { segmentation_contract: 'future-contract' },
    ];
    for (const overrides of cases) {
      expect(() => canonicalizeMigrationManifestV1(manifest(overrides))).toThrow(ValidationError);
    }
  });

  test('rejects empty sources and a zero aggregate', () => {
    expect(() => canonicalizeMigrationManifestV1(manifest({ source_files: [] }))).toThrow(/at least one/i);
    expect(() => canonicalizeMigrationManifestV1(manifest({
      source_files: [{ file_path: 'empty.md', sha256: HASH_A, expected_segments: 0 }],
    }))).toThrow(/greater than zero/i);
  });

  test('accepts a zero-segment source when the aggregate remains positive', () => {
    const result = canonicalizeMigrationManifestV1(manifest({
      source_files: [
        { file_path: 'empty.md', sha256: HASH_A, expected_segments: 0 },
        { file_path: 'populated.md', sha256: HASH_B, expected_segments: 1 },
      ],
    }));
    expect(result.manifest.source_files).toEqual([
      { file_path: 'empty.md', sha256: HASH_A, expected_segments: 0 },
      { file_path: 'populated.md', sha256: HASH_B, expected_segments: 1 },
    ]);
    expect(parseCanonicalMigrationManifestV1Json(result.canonical_json)).toEqual(result);
  });

  test('rejects sparse/custom arrays and duplicate exact file identities', () => {
    const sparse = new Array(2);
    sparse[0] = { file_path: 'one.md', sha256: HASH_A, expected_segments: 1 };
    expect(() => canonicalizeMigrationManifestV1(manifest({ source_files: sparse }))).toThrow(/sparse/i);

    const custom = [{ file_path: 'one.md', sha256: HASH_A, expected_segments: 1 }];
    Object.setPrototypeOf(custom, Object.create(Array.prototype));
    expect(() => canonicalizeMigrationManifestV1(manifest({ source_files: custom }))).toThrow(/plain array/i);

    expect(() => canonicalizeMigrationManifestV1(manifest({
      source_files: [
        { file_path: 'same.md', sha256: HASH_A, expected_segments: 1 },
        { file_path: 'same.md', sha256: HASH_B, expected_segments: 1 },
      ],
    }))).toThrow(/unique/i);
  });

  test('rejects blank, trim-padded, POSIX-absolute, and Windows-absolute paths', () => {
    for (const file_path of ['', ' padded.md ', '/absolute.md', 'C:\\absolute.md', '\\\\server\\share\\state.md']) {
      expect(() => canonicalizeMigrationManifestV1(manifest({
        source_files: [{ file_path, sha256: HASH_A, expected_segments: 1 }],
      }))).toThrow(ValidationError);
    }
  });

  test('rejects malformed SHA-256 values', () => {
    for (const sha256 of ['a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 42]) {
      expect(() => canonicalizeMigrationManifestV1(manifest({
        source_files: [{ file_path: 'x.md', sha256, expected_segments: 1 }],
      }))).toThrow(/sha256/);
    }
  });

  test('rejects negative, fractional, unsafe, and aggregate-overflow segment counts', () => {
    for (const expected_segments of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => canonicalizeMigrationManifestV1(manifest({
        source_files: [{ file_path: 'x.md', sha256: HASH_A, expected_segments }],
      }))).toThrow(/expected_segments/);
    }

    expect(() => canonicalizeMigrationManifestV1(manifest({
      source_files: [
        { file_path: 'one.md', sha256: HASH_A, expected_segments: Number.MAX_SAFE_INTEGER },
        { file_path: 'two.md', sha256: HASH_B, expected_segments: 1 },
      ],
    }))).toThrow(/overflow/i);
  });

  test('rejects noncanonical whitespace, key order, source order, and duplicate JSON keys', () => {
    const canonical = canonicalizeMigrationManifestV1(manifest()).canonical_json;
    expect(() => parseCanonicalMigrationManifestV1Json(` ${canonical}`)).toThrow(/canonical/i);

    const reorderedKeys = JSON.stringify({
      migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
      version: 1,
      started_at: '2026-07-19T18:29:00-06:00',
      source_kind: 'markdown_state_files',
      segmentation_contract: STATE_MIGRATION_SEGMENTATION_CONTRACT,
      source_files: [{ file_path: 'project-state.md', sha256: HASH_A, expected_segments: 3 }],
    });
    expect(() => parseCanonicalMigrationManifestV1Json(reorderedKeys)).toThrow(/canonical/i);

    const unsorted = JSON.stringify(manifest({
      source_files: [
        { file_path: 'z.md', sha256: HASH_B, expected_segments: 1 },
        { file_path: 'a.md', sha256: HASH_A, expected_segments: 1 },
      ],
    }));
    expect(() => parseCanonicalMigrationManifestV1Json(unsorted)).toThrow(/canonical/i);

    const duplicateVersion = canonical.replace('{"version":1,', '{"version":1,"version":1,');
    expect(() => parseCanonicalMigrationManifestV1Json(duplicateVersion)).toThrow(/canonical/i);
  });

  test('rejects invalid JSON, non-string input, and oversized input before parsing', () => {
    expect(() => parseCanonicalMigrationManifestV1Json('{')).toThrow(/valid JSON/i);
    expect(() => parseCanonicalMigrationManifestV1Json({})).toThrow(/JSON string/i);
    expect(() => parseCanonicalMigrationManifestV1Json(' '.repeat(MIGRATION_MANIFEST_MAX_UTF8_BYTES + 1))).toThrow(/exceeds/i);
  });

  test('factoring shared UUID/time primitives does not change parseMigrationSource behavior', () => {
    const source = {
      file_path: 'project-state.md',
      heading_path: ['Project History'],
      line_range: [1, 5] as [number, number],
      migrated_at: '2026-07-19T18:29:00-06:00',
      migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
    };
    expect(parseMigrationSource(source)).toEqual(source);
    expect(() => parseMigrationSource({ ...source, migrated_at: '2026-07-19' })).toThrow(/migrated_at/);
    expect(() => parseMigrationSource({ ...source, migration_run_id: 'bad' })).toThrow(/migration_run_id/);
  });
});
