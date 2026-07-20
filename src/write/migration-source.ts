import { posix, win32 } from 'node:path';
import type {
  MigrationManifestSourceFileV1,
  MigrationManifestV1,
  MigrationSource,
} from '../types.js';
import { ValidationError } from '../errors.js';

export const STATE_MIGRATION_SEGMENTATION_CONTRACT = 'state-migration-h1-h3-v1' as const;
export const MIGRATION_MANIFEST_MAX_UTF8_BYTES = 1_048_576;

const MIGRATION_SOURCE_KEYS = [
  'file_path',
  'heading_path',
  'line_range',
  'migrated_at',
  'migration_run_id',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

function fail(message: string, field = 'migration_source'): never {
  throw new ValidationError(message, field);
}

function isValidRfc3339(value: string): boolean {
  const match = RFC3339_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;

  const zone = match[7];
  if (zone !== 'Z' && zone !== 'z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }

  return Number.isFinite(Date.parse(value));
}

/**
 * Parse the deliberately generic public migration_source object into the
 * closed five-field Markdown provenance contract. The returned value is a
 * fresh ordinary object; caller prototypes, accessors, symbols, and extras do
 * not cross the validation boundary.
 */
export function parseMigrationSource(value: unknown): MigrationSource | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('must be a plain object with exactly the five documented Markdown provenance fields');
  }

  let prototype: object | null;
  let keys: PropertyKey[];
  let descriptors: PropertyDescriptorMap;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    fail('must be an inspectable plain object');
  }

  if (prototype !== Object.prototype && prototype !== null) {
    fail('must be a plain object');
  }
  if (keys.some(key => typeof key !== 'string')) {
    fail('must not contain symbol keys');
  }

  const stringKeys = keys as string[];
  for (const required of MIGRATION_SOURCE_KEYS) {
    if (!stringKeys.includes(required)) {
      fail('is required', `migration_source.${required}`);
    }
  }
  for (const key of stringKeys) {
    if (!(MIGRATION_SOURCE_KEYS as readonly string[]).includes(key)) {
      fail('is not allowed', `migration_source.${key}`);
    }
    const descriptor = descriptors[key];
    if (!descriptor || !('value' in descriptor)) {
      fail('must be a data property', `migration_source.${key}`);
    }
  }

  const rawFilePath = descriptors.file_path!.value as unknown;
  if (typeof rawFilePath !== 'string' || rawFilePath.length === 0) {
    fail('must be a non-empty string', 'migration_source.file_path');
  }
  if (rawFilePath.trim() !== rawFilePath) {
    fail('must not have leading or trailing whitespace', 'migration_source.file_path');
  }

  const rawHeadingPath = descriptors.heading_path!.value as unknown;
  if (!Array.isArray(rawHeadingPath)) {
    fail('must be an array of heading strings (empty only for a preamble)', 'migration_source.heading_path');
  }
  const headingPath: string[] = [];
  for (let index = 0; index < rawHeadingPath.length; index++) {
    const heading = rawHeadingPath[index] as unknown;
    if (typeof heading !== 'string' || heading.length === 0) {
      fail('must be a non-empty string', `migration_source.heading_path[${index}]`);
    }
    if (heading.trim() !== heading) {
      fail('must not have leading or trailing whitespace', `migration_source.heading_path[${index}]`);
    }
    headingPath.push(heading);
  }

  const rawLineRange = descriptors.line_range!.value as unknown;
  if (!Array.isArray(rawLineRange) || rawLineRange.length !== 2) {
    fail('must be a two-item [start, end] tuple', 'migration_source.line_range');
  }
  const start = rawLineRange[0] as unknown;
  const end = rawLineRange[1] as unknown;
  if (!Number.isSafeInteger(start) || (start as number) <= 0) {
    fail('must be a positive safe integer', 'migration_source.line_range[0]');
  }
  if (!Number.isSafeInteger(end) || (end as number) <= 0) {
    fail('must be a positive safe integer', 'migration_source.line_range[1]');
  }
  if ((end as number) < (start as number)) {
    fail('must be greater than or equal to the start line', 'migration_source.line_range[1]');
  }

  const rawMigratedAt = descriptors.migrated_at!.value as unknown;
  if (typeof rawMigratedAt !== 'string' || !isValidRfc3339(rawMigratedAt)) {
    fail('must be a valid RFC3339 timestamp with Z or a numeric offset', 'migration_source.migrated_at');
  }

  const rawRunId = descriptors.migration_run_id!.value as unknown;
  if (typeof rawRunId !== 'string' || !UUID_PATTERN.test(rawRunId)) {
    fail('must be a valid canonical UUID', 'migration_source.migration_run_id');
  }

  return {
    file_path: rawFilePath,
    heading_path: headingPath,
    line_range: [start as number, end as number],
    migrated_at: rawMigratedAt,
    migration_run_id: rawRunId,
  };
}

const MIGRATION_MANIFEST_KEYS = [
  'version',
  'migration_run_id',
  'started_at',
  'source_kind',
  'segmentation_contract',
  'source_files',
] as const;

const MIGRATION_MANIFEST_SOURCE_FILE_KEYS = [
  'file_path',
  'sha256',
  'expected_segments',
] as const;

const LOWERCASE_SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface CanonicalMigrationManifestV1 {
  manifest: MigrationManifestV1;
  canonical_json: string;
}

function failManifest(message: string, field = 'migration_manifest'): never {
  throw new ValidationError(message, field);
}

function readClosedDataObject(
  value: unknown,
  expectedKeys: readonly string[],
  field: string,
): PropertyDescriptorMap {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    failManifest('must be a plain object with exactly the documented fields', field);
  }

  let prototype: object | null;
  let keys: PropertyKey[];
  let descriptors: PropertyDescriptorMap;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    failManifest('must be an inspectable plain object', field);
  }

  if (prototype !== Object.prototype && prototype !== null) {
    failManifest('must be a plain object', field);
  }
  if (keys.some(key => typeof key !== 'string')) {
    failManifest('must not contain symbol keys', field);
  }

  const stringKeys = keys as string[];
  for (const required of expectedKeys) {
    if (!stringKeys.includes(required)) {
      failManifest('is required', `${field}.${required}`);
    }
  }
  for (const key of stringKeys) {
    if (!expectedKeys.includes(key)) {
      failManifest('is not allowed', `${field}.${key}`);
    }
    const descriptor = descriptors[key];
    if (!descriptor || !('value' in descriptor)) {
      failManifest('must be a data property', `${field}.${key}`);
    }
  }
  return descriptors;
}

function readPlainSourceArray(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    failManifest('must be a non-empty plain array', 'migration_manifest.source_files');
  }
  if (value.length === 0) {
    failManifest('must contain at least one source file', 'migration_manifest.source_files');
  }

  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string')) {
    failManifest('must not contain symbol keys', 'migration_manifest.source_files');
  }
  for (const key of keys as string[]) {
    if (key === 'length') continue;
    if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) {
      failManifest('must not contain extra properties', `migration_manifest.source_files.${key}`);
    }
  }

  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor)) {
      failManifest('must not be sparse or contain accessors', `migration_manifest.source_files[${index}]`);
    }
    copy.push(descriptor.value);
  }
  return copy;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Validate and deterministically serialize MigrationManifestV1. This is the
 * single serialization source used by both the preflight emitter and sams_sql
 * validation. The returned object/array are fresh ordinary values.
 */
export function canonicalizeMigrationManifestV1(value: unknown): CanonicalMigrationManifestV1 {
  const descriptors = readClosedDataObject(value, MIGRATION_MANIFEST_KEYS, 'migration_manifest');

  const version = descriptors.version!.value as unknown;
  if (!Number.isSafeInteger(version) || version !== 1) {
    failManifest('must be the safe integer 1', 'migration_manifest.version');
  }

  const migrationRunId = descriptors.migration_run_id!.value as unknown;
  if (typeof migrationRunId !== 'string' || !UUID_PATTERN.test(migrationRunId)) {
    failManifest('must be a valid canonical UUID', 'migration_manifest.migration_run_id');
  }

  const startedAt = descriptors.started_at!.value as unknown;
  if (typeof startedAt !== 'string' || !isValidRfc3339(startedAt)) {
    failManifest('must be a valid RFC3339 timestamp with Z or a numeric offset', 'migration_manifest.started_at');
  }

  const sourceKind = descriptors.source_kind!.value as unknown;
  if (sourceKind !== 'markdown_state_files') {
    failManifest('must equal "markdown_state_files"', 'migration_manifest.source_kind');
  }

  const segmentationContract = descriptors.segmentation_contract!.value as unknown;
  if (segmentationContract !== STATE_MIGRATION_SEGMENTATION_CONTRACT) {
    failManifest(
      `must equal "${STATE_MIGRATION_SEGMENTATION_CONTRACT}"`,
      'migration_manifest.segmentation_contract',
    );
  }

  const rawSources = readPlainSourceArray(descriptors.source_files!.value);
  const sourceFiles: MigrationManifestSourceFileV1[] = [];
  const exactPaths = new Set<string>();
  let aggregateSegments = 0;

  for (let index = 0; index < rawSources.length; index++) {
    const field = `migration_manifest.source_files[${index}]`;
    const sourceDescriptors = readClosedDataObject(
      rawSources[index],
      MIGRATION_MANIFEST_SOURCE_FILE_KEYS,
      field,
    );

    const filePath = sourceDescriptors.file_path!.value as unknown;
    if (typeof filePath !== 'string' || filePath.length === 0) {
      failManifest('must be a non-empty string', `${field}.file_path`);
    }
    if (filePath.trim() !== filePath) {
      failManifest('must not have leading or trailing whitespace', `${field}.file_path`);
    }
    if (posix.isAbsolute(filePath) || win32.isAbsolute(filePath)) {
      failManifest('must be project-relative, not absolute', `${field}.file_path`);
    }
    if (exactPaths.has(filePath)) {
      failManifest('must be unique by exact string identity', `${field}.file_path`);
    }
    exactPaths.add(filePath);

    const sha256 = sourceDescriptors.sha256!.value as unknown;
    if (typeof sha256 !== 'string' || !LOWERCASE_SHA256_PATTERN.test(sha256)) {
      failManifest('must be exactly 64 lowercase hexadecimal characters', `${field}.sha256`);
    }

    const expectedSegments = sourceDescriptors.expected_segments!.value as unknown;
    if (!Number.isSafeInteger(expectedSegments) || (expectedSegments as number) < 0) {
      failManifest('must be a non-negative safe integer', `${field}.expected_segments`);
    }
    if (aggregateSegments > Number.MAX_SAFE_INTEGER - (expectedSegments as number)) {
      failManifest('would overflow the safe aggregate segment count', `${field}.expected_segments`);
    }
    aggregateSegments += expectedSegments as number;

    sourceFiles.push({
      file_path: filePath,
      sha256,
      expected_segments: expectedSegments as number,
    });
  }

  if (aggregateSegments <= 0) {
    failManifest('aggregate expected_segments must be greater than zero', 'migration_manifest.source_files');
  }

  sourceFiles.sort((a, b) => a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0);
  const manifest: MigrationManifestV1 = {
    version: 1,
    migration_run_id: migrationRunId,
    started_at: startedAt,
    source_kind: 'markdown_state_files',
    segmentation_contract: STATE_MIGRATION_SEGMENTATION_CONTRACT,
    source_files: sourceFiles,
  };
  const canonicalJson = JSON.stringify(manifest);
  if (utf8ByteLength(canonicalJson) > MIGRATION_MANIFEST_MAX_UTF8_BYTES) {
    failManifest(
      `canonical UTF-8 encoding exceeds ${MIGRATION_MANIFEST_MAX_UTF8_BYTES} bytes`,
      'migration_manifest',
    );
  }

  return { manifest, canonical_json: canonicalJson };
}

/** Parse JSON and require byte-for-byte equality with the shared canonical form. */
export function parseCanonicalMigrationManifestV1Json(value: unknown): CanonicalMigrationManifestV1 {
  if (typeof value !== 'string') {
    failManifest('must be a canonical JSON string', 'migration_manifest');
  }
  if (utf8ByteLength(value) > MIGRATION_MANIFEST_MAX_UTF8_BYTES) {
    failManifest(
      `UTF-8 input exceeds ${MIGRATION_MANIFEST_MAX_UTF8_BYTES} bytes`,
      'migration_manifest',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    failManifest('must contain valid JSON', 'migration_manifest');
  }
  const canonical = canonicalizeMigrationManifestV1(parsed);
  if (value !== canonical.canonical_json) {
    failManifest(
      'must exactly equal the canonical compact serialization (field order, source order, and whitespace)',
      'migration_manifest',
    );
  }
  return canonical;
}
