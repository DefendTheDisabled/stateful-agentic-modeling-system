import type { MigrationSource } from '../types.js';
import { ValidationError } from '../errors.js';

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
