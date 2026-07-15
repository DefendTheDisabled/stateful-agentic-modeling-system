/**
 * CP-060 Rev12 candidate: proportionate structured-only assessment-key migration.
 *
 * This module is deliberately independent of the retired CP-060 Rev11 runner.
 * It does not import semantic execution, snapshots, federation, documentary
 * verification, runtime/package authority, or Full verification. Its complete
 * write surface is one exact, plan-bound session_agents.agent_id UPDATE.
 */

import { Database } from 'bun:sqlite';
import type { SQLQueryBindings } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';

export const STRUCTURED_ONLY_MIGRATION_ID =
  'cp-060-rev12-structured-only-principal-partner-to-partner-opus';
export const STRUCTURED_ONLY_FORMAT_VERSION = 1;
export const STRUCTURED_ONLY_SOURCE = 'principal-partner';
export const STRUCTURED_ONLY_TARGET = 'partner-opus';
export const STRUCTURED_ONLY_LEGACY_ROLE = 'principal-partner';
export const STRUCTURED_ONLY_TOTAL_SOURCE_ROWS = 138;

/** Production apply order. state-model is intentionally and invariantly last. */
export const STRUCTURED_ONLY_PROJECT_ORDER = [
  'opencode-pr',
  'agentic-design',
  'context-management',
  'state-model',
] as const;

export type StructuredOnlyProjectName = typeof STRUCTURED_ONLY_PROJECT_ORDER[number];

export interface ApprovedStructuredOnlyProject {
  projectName: StructuredOnlyProjectName;
  projectRoot: string;
  dbPath: string;
  projectUuid: string;
  schemaVersion: number;
  expectedSourceCount: number;
}

/** Exact paths, UUIDs, schema, and approved 138-row source cohort. */
export const APPROVED_STRUCTURED_ONLY_PROJECTS: Readonly<
  Record<StructuredOnlyProjectName, ApprovedStructuredOnlyProject>
> = {
  'opencode-pr': {
    projectName: 'opencode-pr',
    projectRoot: String.raw`C:\ai-work\DTD\opencode-pr`,
    dbPath: String.raw`C:\ai-work\DTD\opencode-pr\.state\sams.db`,
    projectUuid: '366f6a09-9684-4401-ae1b-fc4ff01a1173',
    schemaVersion: 10,
    expectedSourceCount: 22,
  },
  'agentic-design': {
    projectName: 'agentic-design',
    projectRoot: String.raw`C:\ai-work\DTD\agentic-design`,
    dbPath: String.raw`C:\ai-work\DTD\agentic-design\.state\sams.db`,
    projectUuid: '700249e4-4264-4af9-ab5b-341ef2b0e1ed',
    schemaVersion: 10,
    expectedSourceCount: 3,
  },
  'context-management': {
    projectName: 'context-management',
    projectRoot: String.raw`C:\ai-work\DTD\context-management`,
    dbPath: String.raw`C:\ai-work\DTD\context-management\.state\sams.db`,
    projectUuid: 'b51242e9-ad43-4961-9d73-3d6c3f59e466',
    schemaVersion: 10,
    expectedSourceCount: 78,
  },
  'state-model': {
    projectName: 'state-model',
    projectRoot: String.raw`C:\ai-work\DTD\state-model`,
    dbPath: String.raw`C:\ai-work\DTD\state-model\.state\sams.db`,
    projectUuid: 'ce0182a2-5f0f-46a0-b1e6-f595542ca501',
    schemaVersion: 10,
    expectedSourceCount: 35,
  },
} as const;

export const STRUCTURED_ONLY_PROTECTED_IDENTITIES = [
  STRUCTURED_ONLY_TARGET,
  'partner-gpt',
  'principal-partner-fresh',
] as const;

export const STRUCTURED_ONLY_SESSION_AGENT_FIELDS = [
  'id',
  'session_id',
  'agent_id',
  'agent_role',
  'task_type',
  'task_description',
  'quality_rating',
  'notes',
  'created_at',
] as const;

export const STRUCTURED_ONLY_NON_IDENTITY_FIELDS = [
  'id',
  'session_id',
  'agent_role',
  'task_type',
  'task_description',
  'quality_rating',
  'notes',
  'created_at',
] as const;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const hashSchema = z.string().regex(SHA256_PATTERN, 'must be a lowercase SHA-256 digest');
const absolutePathSchema = z.string().min(1).refine(isAbsolute, 'must be an absolute path');
const projectNameSchema = z.enum(STRUCTURED_ONLY_PROJECT_ORDER);
const protectedIdentitySchema = z.enum(STRUCTURED_ONLY_PROTECTED_IDENTITIES);

export const StructuredOnlySessionAgentRowSchema = z.object({
  id: z.number().int().positive(),
  session_id: z.string().min(1),
  agent_id: z.string().min(1),
  agent_role: z.string().nullable(),
  task_type: z.string().nullable(),
  task_description: z.string().nullable(),
  quality_rating: z.string().nullable(),
  notes: z.string().nullable(),
  created_at: z.string().min(1),
}).strict();

const protectedIdentityCountsSchema = z.object({
  'partner-opus': z.number().int().nonnegative(),
  'partner-gpt': z.number().int().nonnegative(),
  'principal-partner-fresh': z.number().int().nonnegative(),
}).strict();

const structuredOnlyProjectPlanSchema = z.object({
  project_name: projectNameSchema,
  project_root: absolutePathSchema,
  db_path: absolutePathSchema,
  project_uuid: z.string().uuid(),
  schema_version: z.number().int().positive(),
  expected_source_count: z.number().int().positive(),
  expected_preexisting_target_count: z.number().int().nonnegative(),
  protected_identity_counts: protectedIdentityCountsSchema,
  source_rows: z.array(StructuredOnlySessionAgentRowSchema).min(1),
  protected_rows: z.array(StructuredOnlySessionAgentRowSchema),
}).strict();

const structuredOnlyPlanPayloadSchema = z.object({
  migration_id: z.literal(STRUCTURED_ONLY_MIGRATION_ID),
  source_agent_id: z.literal(STRUCTURED_ONLY_SOURCE),
  target_agent_id: z.literal(STRUCTURED_ONLY_TARGET),
  preserved_agent_role: z.literal(STRUCTURED_ONLY_LEGACY_ROLE),
  operation_order: z.tuple([
    z.literal('opencode-pr'),
    z.literal('agentic-design'),
    z.literal('context-management'),
    z.literal('state-model'),
  ]),
  recovery_scope: z.literal('migration-and-protected-session_agents-rows'),
  total_source_count: z.literal(STRUCTURED_ONLY_TOTAL_SOURCE_ROWS),
  projects: z.array(structuredOnlyProjectPlanSchema).length(4),
}).strict();

export const StructuredOnlyPlanArtifactSchema = z.object({
  format_version: z.literal(STRUCTURED_ONLY_FORMAT_VERSION),
  artifact_type: z.literal('structured-only-plan-preimage'),
  payload_sha256: hashSchema,
  payload: structuredOnlyPlanPayloadSchema,
}).strict();

export type StructuredOnlySessionAgentRow = z.infer<typeof StructuredOnlySessionAgentRowSchema>;
export type StructuredOnlyProjectPlan = z.infer<typeof structuredOnlyProjectPlanSchema>;
export type StructuredOnlyPlanPayload = z.infer<typeof structuredOnlyPlanPayloadSchema>;
export type StructuredOnlyPlanArtifact = z.infer<typeof StructuredOnlyPlanArtifactSchema>;
export type StructuredOnlyProjectState = 'PENDING' | 'APPLIED' | 'CONFLICT';
export type StructuredOnlyCohortState = 'PENDING' | 'PARTIAL' | 'APPLIED' | 'CONFLICT';
export type StructuredOnlyAccessMode = 'live' | 'fixture';
export type StructuredOnlyDatabasePaths = Record<StructuredOnlyProjectName, string>;

export interface StructuredOnlyPlanFile {
  artifact: StructuredOnlyPlanArtifact;
  bytes: Uint8Array;
  sha256: string;
}

export interface StructuredOnlyProjectClassification {
  project_name: StructuredOnlyProjectName;
  state: StructuredOnlyProjectState;
  source_exact_count: number;
  source_nocase_count: number;
  target_exact_count: number;
  target_nocase_count: number;
  protected_rows_verified: boolean;
  reasons: string[];
}

export interface StructuredOnlyCohortClassification {
  state: StructuredOnlyCohortState;
  projects: StructuredOnlyProjectClassification[];
  reasons: string[];
}

export interface StructuredOnlyMutationRecord {
  project_name: StructuredOnlyProjectName;
  before_state: StructuredOnlyProjectState;
  after_state: StructuredOnlyProjectState;
  outcome: 'APPLIED' | 'SKIPPED_APPLIED' | 'ROLLED_BACK' | 'SKIPPED_PENDING';
  database_changes: number;
}

export interface StructuredOnlyResultFile {
  path: string;
  sha256: string;
  value: Record<string, unknown>;
}

export interface StructuredOnlyTransactionTestHooks {
  /** Tests only: throws after UPDATE and before poststate verification/COMMIT. */
  afterUpdateBeforePostcheck?: (project: StructuredOnlyProjectName) => void;
}

export class StructuredOnlyValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StructuredOnlyValidationError';
  }
}

export class StructuredOnlyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructuredOnlyConflictError';
  }
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function normalizeRow(row: StructuredOnlySessionAgentRow): StructuredOnlySessionAgentRow {
  return {
    id: row.id,
    session_id: row.session_id,
    agent_id: row.agent_id,
    agent_role: row.agent_role,
    task_type: row.task_type,
    task_description: row.task_description,
    quality_rating: row.quality_rating,
    notes: row.notes,
    created_at: row.created_at,
  };
}

function normalizeProjectPlan(project: StructuredOnlyProjectPlan): StructuredOnlyProjectPlan {
  return {
    project_name: project.project_name,
    project_root: project.project_root,
    db_path: project.db_path,
    project_uuid: project.project_uuid,
    schema_version: project.schema_version,
    expected_source_count: project.expected_source_count,
    expected_preexisting_target_count: project.expected_preexisting_target_count,
    protected_identity_counts: {
      'partner-opus': project.protected_identity_counts['partner-opus'],
      'partner-gpt': project.protected_identity_counts['partner-gpt'],
      'principal-partner-fresh': project.protected_identity_counts['principal-partner-fresh'],
    },
    source_rows: project.source_rows.map(normalizeRow).sort((a, b) => a.id - b.id),
    protected_rows: project.protected_rows.map(normalizeRow).sort((a, b) => a.id - b.id),
  };
}

function normalizePlanPayload(payload: StructuredOnlyPlanPayload): StructuredOnlyPlanPayload {
  const byName = new Map(payload.projects.map(project => [project.project_name, project]));
  return {
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    source_agent_id: STRUCTURED_ONLY_SOURCE,
    target_agent_id: STRUCTURED_ONLY_TARGET,
    preserved_agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
    operation_order: [...STRUCTURED_ONLY_PROJECT_ORDER],
    recovery_scope: 'migration-and-protected-session_agents-rows',
    total_source_count: STRUCTURED_ONLY_TOTAL_SOURCE_ROWS,
    projects: STRUCTURED_ONLY_PROJECT_ORDER.map(name => {
      const project = byName.get(name);
      if (!project) throw new StructuredOnlyValidationError(`Plan is missing ${name}`);
      return normalizeProjectPlan(project);
    }),
  };
}

function assertJsonSafe(value: unknown, path = '$'): void {
  if (value === undefined) throw new StructuredOnlyValidationError(`${path} contains undefined`);
  if (typeof value === 'bigint') throw new StructuredOnlyValidationError(`${path} contains bigint`);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new StructuredOnlyValidationError(`${path} contains a non-finite number`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonSafe(item, `${path}[${index}]`));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) assertJsonSafe(item, `${path}.${key}`);
  }
}

export function serializeStructuredOnlyJson(value: unknown): Uint8Array {
  assertJsonSafe(value);
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

export function structuredOnlySha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeExactJson(bytes: Uint8Array, label: string): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new StructuredOnlyValidationError(`${label} is not valid UTF-8`, { cause: error });
  }
  if (text.startsWith('\uFEFF')) throw new StructuredOnlyValidationError(`${label} must not contain a BOM`);
  if (text.includes('\r')) throw new StructuredOnlyValidationError(`${label} must use LF line endings`);
  if (!text.endsWith('\n')) throw new StructuredOnlyValidationError(`${label} must end with LF`);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new StructuredOnlyValidationError(`${label} is not valid JSON`, { cause: error });
  }
}

function assertUnique(values: readonly (string | number)[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new StructuredOnlyValidationError(`${label} contains duplicates`);
  }
}

function validatePlanSemantics(payload: StructuredOnlyPlanPayload): void {
  if (JSON.stringify(payload.operation_order) !== JSON.stringify(STRUCTURED_ONLY_PROJECT_ORDER)) {
    throw new StructuredOnlyValidationError('Plan operation order is not the approved state-model-last order');
  }
  const names = payload.projects.map(project => project.project_name);
  if (JSON.stringify(names) !== JSON.stringify(STRUCTURED_ONLY_PROJECT_ORDER)) {
    throw new StructuredOnlyValidationError('Plan projects are not in exact approved operation order');
  }
  assertUnique(names, 'Plan project names');
  assertUnique(payload.projects.map(project => project.project_uuid), 'Plan project UUIDs');
  assertUnique(payload.projects.map(project => comparablePath(project.db_path)), 'Plan database paths');

  let total = 0;
  for (const project of payload.projects) {
    const approved = APPROVED_STRUCTURED_ONLY_PROJECTS[project.project_name];
    if (
      project.project_root !== approved.projectRoot ||
      project.db_path !== approved.dbPath ||
      project.project_uuid !== approved.projectUuid ||
      project.schema_version !== approved.schemaVersion ||
      project.expected_source_count !== approved.expectedSourceCount
    ) {
      throw new StructuredOnlyValidationError(
        `${project.project_name} does not match the exact approved path/UUID/schema/count`,
      );
    }
    if (project.source_rows.length !== approved.expectedSourceCount) {
      throw new StructuredOnlyValidationError(`${project.project_name} source preimage count mismatch`);
    }
    if (project.expected_preexisting_target_count !== project.protected_identity_counts['partner-opus']) {
      throw new StructuredOnlyValidationError(`${project.project_name} target baseline contradicts protected rows`);
    }
    if (project.source_rows.some(row =>
      row.agent_id !== STRUCTURED_ONLY_SOURCE || row.agent_role !== STRUCTURED_ONLY_LEGACY_ROLE
    )) {
      throw new StructuredOnlyValidationError(
        `${project.project_name} source preimages are not exact legacy assessment rows`,
      );
    }
    if (project.protected_rows.some(row =>
      !STRUCTURED_ONLY_PROTECTED_IDENTITIES.includes(
        row.agent_id as typeof STRUCTURED_ONLY_PROTECTED_IDENTITIES[number],
      )
    )) {
      throw new StructuredOnlyValidationError(`${project.project_name} has an unapproved protected identity`);
    }
    const expectedProtectedCounts = Object.fromEntries(
      STRUCTURED_ONLY_PROTECTED_IDENTITIES.map(identity => [identity, 0]),
    ) as Record<typeof STRUCTURED_ONLY_PROTECTED_IDENTITIES[number], number>;
    for (const row of project.protected_rows) {
      const identity = protectedIdentitySchema.parse(row.agent_id);
      expectedProtectedCounts[identity] += 1;
    }
    for (const identity of STRUCTURED_ONLY_PROTECTED_IDENTITIES) {
      if (expectedProtectedCounts[identity] !== project.protected_identity_counts[identity]) {
        throw new StructuredOnlyValidationError(
          `${project.project_name} protected count mismatch for ${identity}`,
        );
      }
    }
    const sourceIds = project.source_rows.map(row => row.id);
    const protectedIds = project.protected_rows.map(row => row.id);
    assertUnique(sourceIds, `${project.project_name} source row IDs`);
    assertUnique(protectedIds, `${project.project_name} protected row IDs`);
    if (protectedIds.some(id => sourceIds.includes(id))) {
      throw new StructuredOnlyValidationError(`${project.project_name} source/protected rows overlap`);
    }
    total += project.source_rows.length;
  }
  if (total !== STRUCTURED_ONLY_TOTAL_SOURCE_ROWS) {
    throw new StructuredOnlyValidationError(`Plan contains ${total} source rows instead of 138`);
  }
}

function createPlanArtifact(payloadInput: StructuredOnlyPlanPayload): StructuredOnlyPlanFile {
  const payload = normalizePlanPayload(structuredOnlyPlanPayloadSchema.parse(payloadInput));
  validatePlanSemantics(payload);
  const payloadSha256 = structuredOnlySha256(serializeStructuredOnlyJson(payload));
  const artifact = StructuredOnlyPlanArtifactSchema.parse({
    format_version: STRUCTURED_ONLY_FORMAT_VERSION,
    artifact_type: 'structured-only-plan-preimage',
    payload_sha256: payloadSha256,
    payload,
  });
  const bytes = serializeStructuredOnlyJson(artifact);
  return { artifact, bytes, sha256: structuredOnlySha256(bytes) };
}

export function parseStructuredOnlyPlan(bytes: Uint8Array): StructuredOnlyPlanFile {
  const parsed = StructuredOnlyPlanArtifactSchema.safeParse(decodeExactJson(bytes, 'structured-only plan'));
  if (!parsed.success) {
    throw new StructuredOnlyValidationError(`Structured-only plan failed strict validation: ${parsed.error.message}`);
  }
  const payload = normalizePlanPayload(parsed.data.payload);
  validatePlanSemantics(payload);
  const payloadSha256 = structuredOnlySha256(serializeStructuredOnlyJson(payload));
  if (parsed.data.payload_sha256 !== payloadSha256) {
    throw new StructuredOnlyValidationError('Structured-only plan payload digest mismatch');
  }
  const artifact = StructuredOnlyPlanArtifactSchema.parse({ ...parsed.data, payload });
  const canonicalBytes = serializeStructuredOnlyJson(artifact);
  if (!Buffer.from(canonicalBytes).equals(Buffer.from(bytes))) {
    throw new StructuredOnlyValidationError('Structured-only plan is not in canonical byte form');
  }
  return { artifact, bytes, sha256: structuredOnlySha256(bytes) };
}

function validateExistingRegularFile(path: string): string {
  if (!isAbsolute(path)) throw new StructuredOnlyValidationError(`Database path must be absolute: ${path}`);
  const absolute = resolve(path);
  let lexical;
  try {
    lexical = lstatSync(absolute);
  } catch (error) {
    throw new StructuredOnlyValidationError(`Database does not exist: ${absolute}`, { cause: error });
  }
  if (!lexical.isFile() || lexical.isSymbolicLink()) {
    throw new StructuredOnlyValidationError(`Database is not a real regular file: ${absolute}`);
  }
  const real = realpathSync.native(absolute);
  if (real !== absolute || !statSync(real).isFile()) {
    throw new StructuredOnlyValidationError(`Database path is not its exact realpath: ${absolute}`);
  }
  return real;
}

function queryAll<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T[] {
  const statement = db.prepare<T, SQLQueryBindings[]>(sql);
  try {
    return statement.all(...params);
  } finally {
    statement.finalize();
  }
}

function queryGet<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T | null {
  const statement = db.prepare<T, SQLQueryBindings[]>(sql);
  try {
    return statement.get(...params);
  } finally {
    statement.finalize();
  }
}

function countExactAgent(db: Database, agentId: string): number {
  return queryGet<{ count: number }>(
    db,
    'SELECT COUNT(*) AS count FROM session_agents WHERE agent_id = ? COLLATE BINARY',
    agentId,
  )?.count ?? 0;
}

function countNoCaseAgent(db: Database, agentId: string): number {
  return queryGet<{ count: number }>(
    db,
    'SELECT COUNT(*) AS count FROM session_agents WHERE agent_id = ? COLLATE NOCASE',
    agentId,
  )?.count ?? 0;
}

function loadRowsByIds(db: Database, ids: readonly number[]): StructuredOnlySessionAgentRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return queryAll<StructuredOnlySessionAgentRow>(
    db,
    `SELECT id, session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at
       FROM session_agents
      WHERE id IN (${placeholders})
      ORDER BY id`,
    ...ids,
  ).map(row => StructuredOnlySessionAgentRowSchema.parse(row));
}

function loadRowsByExactAgent(db: Database, agentId: string): StructuredOnlySessionAgentRow[] {
  return queryAll<StructuredOnlySessionAgentRow>(
    db,
    `SELECT id, session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at
       FROM session_agents
      WHERE agent_id = ? COLLATE BINARY
      ORDER BY id`,
    agentId,
  ).map(row => StructuredOnlySessionAgentRowSchema.parse(row));
}

function loadProtectedRows(db: Database): StructuredOnlySessionAgentRow[] {
  const predicates = STRUCTURED_ONLY_PROTECTED_IDENTITIES
    .map(() => 'agent_id = ? COLLATE BINARY')
    .join(' OR ');
  return queryAll<StructuredOnlySessionAgentRow>(
    db,
    `SELECT id, session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at
       FROM session_agents
      WHERE ${predicates}
      ORDER BY id`,
    ...STRUCTURED_ONLY_PROTECTED_IDENTITIES,
  ).map(row => StructuredOnlySessionAgentRowSchema.parse(row));
}

const EXPECTED_SESSION_AGENT_COLUMNS = [
  'id',
  'session_id',
  'agent_id',
  'agent_role',
  'task_type',
  'task_description',
  'quality_rating',
  'notes',
  'created_at',
] as const;

function validateProjectDatabase(db: Database, approved: ApprovedStructuredOnlyProject): void {
  const uuid = queryGet<{ value: string }>(
    db,
    "SELECT value FROM project_meta WHERE key = 'project_uuid'",
  )?.value;
  if (uuid !== approved.projectUuid) {
    throw new StructuredOnlyValidationError(
      `${approved.projectName} project UUID mismatch: expected ${approved.projectUuid}, got ${uuid ?? '<missing>'}`,
    );
  }
  const name = queryGet<{ value: string }>(
    db,
    "SELECT value FROM project_meta WHERE key = 'project_name'",
  )?.value;
  if (name !== approved.projectName) {
    throw new StructuredOnlyValidationError(
      `${approved.projectName} project name mismatch: got ${name ?? '<missing>'}`,
    );
  }
  const schemaVersion = queryGet<{ version: number | null }>(
    db,
    'SELECT MAX(version) AS version FROM schema_migrations',
  )?.version;
  if (schemaVersion !== approved.schemaVersion) {
    throw new StructuredOnlyValidationError(
      `${approved.projectName} schema version mismatch: expected ${approved.schemaVersion}, got ${schemaVersion ?? '<missing>'}`,
    );
  }
  const columns = queryAll<{ name: string }>(db, "PRAGMA table_info('session_agents')").map(row => row.name);
  if (JSON.stringify(columns) !== JSON.stringify(EXPECTED_SESSION_AGENT_COLUMNS)) {
    throw new StructuredOnlyValidationError(`${approved.projectName} session_agents schema mismatch`);
  }
}

interface OpenProjectConnection {
  db: Database;
}

function validateAccessPath(
  approved: ApprovedStructuredOnlyProject,
  suppliedPath: string,
  mode: StructuredOnlyAccessMode,
): string {
  if (mode === 'live' && suppliedPath !== approved.dbPath) {
    throw new StructuredOnlyValidationError(
      `${approved.projectName} live path must be the exact approved path ${approved.dbPath}`,
    );
  }
  const real = validateExistingRegularFile(suppliedPath);
  const approvedComparable = comparablePath(approved.dbPath);
  if (mode === 'live' && comparablePath(real) !== approvedComparable) {
    throw new StructuredOnlyValidationError(`${approved.projectName} live realpath mismatch`);
  }
  if (mode === 'fixture' && comparablePath(real) === approvedComparable) {
    throw new StructuredOnlyValidationError(`${approved.projectName} fixture path resolves to production`);
  }
  // A hard link has its own realpath but aliases the same physical database.
  // Fixture/rehearsal mode therefore admits only single-link disposable files.
  // This rejects production aliases without statting or opening production.
  if (mode === 'fixture' && statSync(real, { bigint: true }).nlink !== 1n) {
    throw new StructuredOnlyValidationError(
      `${approved.projectName} fixture database is not a single-link disposable file`,
    );
  }
  return real;
}

function openProjectConnection(input: {
  approved: ApprovedStructuredOnlyProject;
  path: string;
  mode: StructuredOnlyAccessMode;
  writable: boolean;
}): OpenProjectConnection {
  const path = validateAccessPath(input.approved, input.path, input.mode);
  let db: Database | undefined;
  try {
    db = input.writable
      ? new Database(path, { create: false, readwrite: true, strict: true })
      : new Database(path, { readonly: true, strict: true });
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    if (!input.writable) db.exec('PRAGMA query_only = ON');
    validateProjectDatabase(db, input.approved);
    return { db };
  } catch (error) {
    if (db) {
      try { db.close(true); } catch { /* preserve original failure */ }
    }
    throw error;
  }
}

function closeProjectConnection(connection: OpenProjectConnection): void {
  connection.db.close(true);
}

export function approvedStructuredOnlyLivePaths(): StructuredOnlyDatabasePaths {
  return Object.fromEntries(
    STRUCTURED_ONLY_PROJECT_ORDER.map(name => [name, APPROVED_STRUCTURED_ONLY_PROJECTS[name].dbPath]),
  ) as StructuredOnlyDatabasePaths;
}

export function structuredOnlyFixturePaths(directory: string): StructuredOnlyDatabasePaths {
  if (!isAbsolute(directory)) {
    throw new StructuredOnlyValidationError('Fixture directory must be absolute');
  }
  return Object.fromEntries(
    STRUCTURED_ONLY_PROJECT_ORDER.map(name => [name, join(directory, `${name}.db`)]),
  ) as StructuredOnlyDatabasePaths;
}

function resolveDatabasePaths(
  mode: StructuredOnlyAccessMode,
  paths?: StructuredOnlyDatabasePaths,
): StructuredOnlyDatabasePaths {
  if (mode === 'live') {
    if (paths !== undefined) {
      for (const name of STRUCTURED_ONLY_PROJECT_ORDER) {
        if (paths[name] !== APPROVED_STRUCTURED_ONLY_PROJECTS[name].dbPath) {
          throw new StructuredOnlyValidationError(`${name} live path override is forbidden`);
        }
      }
    }
    return approvedStructuredOnlyLivePaths();
  }
  if (!paths) throw new StructuredOnlyValidationError('Fixture mode requires four explicit fixture paths');
  return paths;
}

function assertNoCaseVariants(db: Database, agentId: string, projectName: string): number {
  const exact = countExactAgent(db, agentId);
  const noCase = countNoCaseAgent(db, agentId);
  if (exact !== noCase) {
    throw new StructuredOnlyConflictError(`${projectName} has a case variant of ${agentId}`);
  }
  return exact;
}

function inspectProjectPreimage(
  approved: ApprovedStructuredOnlyProject,
  path: string,
  mode: StructuredOnlyAccessMode,
): StructuredOnlyProjectPlan {
  const connection = openProjectConnection({ approved, path, mode, writable: false });
  try {
    const sourceCount = assertNoCaseVariants(connection.db, STRUCTURED_ONLY_SOURCE, approved.projectName);
    if (sourceCount !== approved.expectedSourceCount) {
      throw new StructuredOnlyConflictError(
        `${approved.projectName} source count drift: expected ${approved.expectedSourceCount}, got ${sourceCount}`,
      );
    }
    const protectedCounts = {
      'partner-opus': assertNoCaseVariants(connection.db, 'partner-opus', approved.projectName),
      'partner-gpt': assertNoCaseVariants(connection.db, 'partner-gpt', approved.projectName),
      'principal-partner-fresh': assertNoCaseVariants(
        connection.db,
        'principal-partner-fresh',
        approved.projectName,
      ),
    };
    const sourceRows = loadRowsByExactAgent(connection.db, STRUCTURED_ONLY_SOURCE);
    if (sourceRows.some(row => row.agent_role !== STRUCTURED_ONLY_LEGACY_ROLE)) {
      throw new StructuredOnlyConflictError(
        `${approved.projectName} source cohort contains a non-legacy agent_role`,
      );
    }
    const protectedRows = loadProtectedRows(connection.db);
    return normalizeProjectPlan({
      project_name: approved.projectName,
      project_root: approved.projectRoot,
      db_path: approved.dbPath,
      project_uuid: approved.projectUuid,
      schema_version: approved.schemaVersion,
      expected_source_count: approved.expectedSourceCount,
      expected_preexisting_target_count: protectedCounts['partner-opus'],
      protected_identity_counts: protectedCounts,
      source_rows: sourceRows,
      protected_rows: protectedRows,
    });
  } finally {
    closeProjectConnection(connection);
  }
}

/** Fresh, fail-closed inspection. It reads only project metadata and session_agents. */
export function inspectStructuredOnlyCohort(input: {
  mode: StructuredOnlyAccessMode;
  paths?: StructuredOnlyDatabasePaths;
}): StructuredOnlyProjectPlan[] {
  const paths = resolveDatabasePaths(input.mode, input.paths);
  return STRUCTURED_ONLY_PROJECT_ORDER.map(name =>
    inspectProjectPreimage(APPROVED_STRUCTURED_ONLY_PROJECTS[name], paths[name], input.mode)
  );
}

/**
 * Build the compact row-level recovery artifact. It backs up every migration
 * row and every exact Partner-Opus, Partner-GPT, and Fresh protected row. A
 * page-level or whole-database backup is intentionally not required because
 * the sole write changes one column on exact planned IDs.
 */
export function buildStructuredOnlyPlan(input: {
  mode: StructuredOnlyAccessMode;
  paths?: StructuredOnlyDatabasePaths;
}): StructuredOnlyPlanFile {
  const projects = inspectStructuredOnlyCohort(input);
  return createPlanArtifact({
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    source_agent_id: STRUCTURED_ONLY_SOURCE,
    target_agent_id: STRUCTURED_ONLY_TARGET,
    preserved_agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
    operation_order: [...STRUCTURED_ONLY_PROJECT_ORDER],
    recovery_scope: 'migration-and-protected-session_agents-rows',
    total_source_count: STRUCTURED_ONLY_TOTAL_SOURCE_ROWS,
    projects,
  });
}

function rowFieldDrift(
  actual: StructuredOnlySessionAgentRow,
  expected: StructuredOnlySessionAgentRow,
  fields: readonly (keyof StructuredOnlySessionAgentRow)[],
): string[] {
  return fields.filter(field => actual[field] !== expected[field]).map(field => String(field));
}

function classifyOpenProject(
  db: Database,
  project: StructuredOnlyProjectPlan,
): StructuredOnlyProjectClassification {
  const reasons: string[] = [];
  const sourceExact = countExactAgent(db, STRUCTURED_ONLY_SOURCE);
  const sourceNoCase = countNoCaseAgent(db, STRUCTURED_ONLY_SOURCE);
  const targetExact = countExactAgent(db, STRUCTURED_ONLY_TARGET);
  const targetNoCase = countNoCaseAgent(db, STRUCTURED_ONLY_TARGET);
  if (sourceExact !== sourceNoCase) reasons.push('source identity has case variants');
  if (targetExact !== targetNoCase) reasons.push('target identity has case variants');

  for (const identity of ['partner-gpt', 'principal-partner-fresh'] as const) {
    const exact = countExactAgent(db, identity);
    const noCase = countNoCaseAgent(db, identity);
    const expected = project.protected_identity_counts[identity];
    if (exact !== noCase) reasons.push(`${identity} has case variants`);
    if (exact !== expected) reasons.push(`${identity} count drifted: expected ${expected}, got ${exact}`);
  }

  const plannedRows = loadRowsByIds(db, project.source_rows.map(row => row.id));
  const expectedById = new Map(project.source_rows.map(row => [row.id, row]));
  if (plannedRows.length !== project.source_rows.length) reasons.push('one or more planned rows are missing');
  const pendingRows = plannedRows.length === project.source_rows.length && plannedRows.every(row => {
    const expected = expectedById.get(row.id);
    return expected !== undefined && rowFieldDrift(
      row,
      expected,
      STRUCTURED_ONLY_SESSION_AGENT_FIELDS,
    ).length === 0;
  });
  const appliedRows = plannedRows.length === project.source_rows.length && plannedRows.every(row => {
    const expected = expectedById.get(row.id);
    return expected !== undefined && row.agent_id === STRUCTURED_ONLY_TARGET && rowFieldDrift(
      row,
      expected,
      STRUCTURED_ONLY_NON_IDENTITY_FIELDS,
    ).length === 0;
  });

  const observedProtected = loadRowsByIds(db, project.protected_rows.map(row => row.id));
  const expectedProtectedById = new Map(project.protected_rows.map(row => [row.id, row]));
  let protectedRowsVerified = observedProtected.length === project.protected_rows.length;
  if (!protectedRowsVerified) reasons.push('one or more protected rows are missing');
  for (const row of observedProtected) {
    const expected = expectedProtectedById.get(row.id);
    if (!expected) {
      protectedRowsVerified = false;
      reasons.push(`unexpected protected row ${row.id}`);
      continue;
    }
    for (const field of rowFieldDrift(row, expected, STRUCTURED_ONLY_SESSION_AGENT_FIELDS)) {
      protectedRowsVerified = false;
      reasons.push(`protected row ${row.id} drifted field ${field}`);
    }
  }

  const pendingCounts =
    sourceExact === project.expected_source_count &&
    sourceNoCase === project.expected_source_count &&
    targetExact === project.expected_preexisting_target_count &&
    targetNoCase === project.expected_preexisting_target_count;
  const appliedTargetCount = project.expected_preexisting_target_count + project.expected_source_count;
  const appliedCounts =
    sourceExact === 0 &&
    sourceNoCase === 0 &&
    targetExact === appliedTargetCount &&
    targetNoCase === appliedTargetCount;

  let state: StructuredOnlyProjectState = 'CONFLICT';
  if (reasons.length === 0 && protectedRowsVerified && pendingRows && pendingCounts) {
    state = 'PENDING';
  } else if (reasons.length === 0 && protectedRowsVerified && appliedRows && appliedCounts) {
    state = 'APPLIED';
  } else {
    if (!pendingRows && !appliedRows) reasons.push('planned rows are mixed, missing, or drifted');
    if (!pendingCounts && !appliedCounts) reasons.push('source/target count formulas do not match');
  }

  return {
    project_name: project.project_name,
    state,
    source_exact_count: sourceExact,
    source_nocase_count: sourceNoCase,
    target_exact_count: targetExact,
    target_nocase_count: targetNoCase,
    protected_rows_verified: protectedRowsVerified,
    reasons: [...new Set(reasons)],
  };
}

function classifyCohortState(
  projects: readonly StructuredOnlyProjectClassification[],
): { state: StructuredOnlyCohortState; reasons: string[] } {
  if (projects.some(project => project.state === 'CONFLICT')) {
    return { state: 'CONFLICT', reasons: ['one or more projects are individually CONFLICT'] };
  }
  if (projects.every(project => project.state === 'PENDING')) return { state: 'PENDING', reasons: [] };
  if (projects.every(project => project.state === 'APPLIED')) return { state: 'APPLIED', reasons: [] };

  // A valid interrupted apply or reverse-order rollback is always an APPLIED
  // prefix followed by a PENDING suffix. Rejecting any other topology makes the
  // state-model-last operation order a checked invariant, not just a loop order.
  let seenPending = false;
  for (const project of projects) {
    if (project.state === 'PENDING') seenPending = true;
    if (project.state === 'APPLIED' && seenPending) {
      return {
        state: 'CONFLICT',
        reasons: ['project states violate the approved APPLIED-prefix/PENDING-suffix order'],
      };
    }
  }
  return { state: 'PARTIAL', reasons: [] };
}

function authoritativePlan(
  plan: StructuredOnlyPlanFile,
  approvedPlanSha256: string,
): StructuredOnlyPlanFile {
  if (!SHA256_PATTERN.test(approvedPlanSha256)) {
    throw new StructuredOnlyValidationError('Approved structured-only plan digest mismatch');
  }
  const reparsed = parseStructuredOnlyPlan(plan.bytes);
  if (
    reparsed.sha256 !== approvedPlanSha256 ||
    plan.sha256 !== approvedPlanSha256 ||
    !Buffer.from(serializeStructuredOnlyJson(plan.artifact)).equals(Buffer.from(reparsed.bytes))
  ) {
    throw new StructuredOnlyValidationError(
      'Approved structured-only plan bytes, digest, and in-memory artifact diverge',
    );
  }
  return reparsed;
}

export function classifyStructuredOnlyCohort(input: {
  plan: StructuredOnlyPlanFile;
  approvedPlanSha256: string;
  mode: StructuredOnlyAccessMode;
  paths?: StructuredOnlyDatabasePaths;
}): StructuredOnlyCohortClassification {
  const plan = authoritativePlan(input.plan, input.approvedPlanSha256);
  const paths = resolveDatabasePaths(input.mode, input.paths);
  const projects = plan.artifact.payload.projects.map(project => {
    const approved = APPROVED_STRUCTURED_ONLY_PROJECTS[project.project_name];
    const connection = openProjectConnection({
      approved,
      path: paths[project.project_name],
      mode: input.mode,
      writable: false,
    });
    try {
      return classifyOpenProject(connection.db, project);
    } finally {
      closeProjectConnection(connection);
    }
  });
  const cohort = classifyCohortState(projects);
  return { state: cohort.state, projects, reasons: cohort.reasons };
}

function totalDatabaseChanges(db: Database): number {
  return queryGet<{ count: number }>(db, 'SELECT total_changes() AS count')?.count ?? 0;
}

function mutateProject(input: {
  project: StructuredOnlyProjectPlan;
  path: string;
  mode: StructuredOnlyAccessMode;
  direction: 'apply' | 'rollback';
  testHooks?: StructuredOnlyTransactionTestHooks;
}): StructuredOnlyMutationRecord {
  const approved = APPROVED_STRUCTURED_ONLY_PROJECTS[input.project.project_name];
  const connection = openProjectConnection({
    approved,
    path: input.path,
    mode: input.mode,
    writable: true,
  });
  let inTransaction = false;
  try {
    connection.db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    validateProjectDatabase(connection.db, approved);
    const before = classifyOpenProject(connection.db, input.project);
    if (before.state === 'CONFLICT') {
      throw new StructuredOnlyConflictError(
        `${input.project.project_name} is CONFLICT: ${before.reasons.join('; ')}`,
      );
    }

    const noOpState = input.direction === 'apply' ? 'APPLIED' : 'PENDING';
    if (before.state === noOpState) {
      connection.db.exec('COMMIT');
      inTransaction = false;
      return {
        project_name: input.project.project_name,
        before_state: before.state,
        after_state: before.state,
        outcome: input.direction === 'apply' ? 'SKIPPED_APPLIED' : 'SKIPPED_PENDING',
        database_changes: 0,
      };
    }

    const from = input.direction === 'apply' ? STRUCTURED_ONLY_SOURCE : STRUCTURED_ONLY_TARGET;
    const to = input.direction === 'apply' ? STRUCTURED_ONLY_TARGET : STRUCTURED_ONLY_SOURCE;
    const ids = input.project.source_rows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const totalChangesBefore = totalDatabaseChanges(connection.db);
    const statement = connection.db.prepare(
      `UPDATE session_agents
          SET agent_id = ?
        WHERE agent_id = ? COLLATE BINARY
          AND id IN (${placeholders})`,
    );
    let changes: number;
    try {
      changes = statement.run(to, from, ...ids).changes;
    } finally {
      statement.finalize();
    }
    if (changes !== input.project.expected_source_count) {
      throw new StructuredOnlyConflictError(
        `${input.project.project_name} changed ${changes} rows instead of ${input.project.expected_source_count}`,
      );
    }
    const totalChangesDelta = totalDatabaseChanges(connection.db) - totalChangesBefore;
    if (totalChangesDelta !== input.project.expected_source_count) {
      throw new StructuredOnlyConflictError(
        `${input.project.project_name} caused ${totalChangesDelta} total database changes instead of ` +
        `${input.project.expected_source_count}; trigger/cascade side effects are forbidden`,
      );
    }

    input.testHooks?.afterUpdateBeforePostcheck?.(input.project.project_name);

    const after = classifyOpenProject(connection.db, input.project);
    const expectedAfter = input.direction === 'apply' ? 'APPLIED' : 'PENDING';
    if (after.state !== expectedAfter) {
      throw new StructuredOnlyConflictError(
        `${input.project.project_name} post-${input.direction} is ${after.state}: ${after.reasons.join('; ')}`,
      );
    }
    connection.db.exec('COMMIT');
    inTransaction = false;
    return {
      project_name: input.project.project_name,
      before_state: before.state,
      after_state: after.state,
      outcome: input.direction === 'apply' ? 'APPLIED' : 'ROLLED_BACK',
      database_changes: changes,
    };
  } catch (error) {
    if (inTransaction) {
      try { connection.db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
    }
    throw error;
  } finally {
    closeProjectConnection(connection);
  }
}

function validateArtifactDestination(path: string): string {
  if (!isAbsolute(path)) throw new StructuredOnlyValidationError('Artifact path must be absolute');
  const finalPath = resolve(path);
  if (existsSync(finalPath)) throw new StructuredOnlyValidationError(`Artifact already exists: ${finalPath}`);
  const parent = dirname(finalPath);
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(parent) !== parent) {
    throw new StructuredOnlyValidationError(`Artifact parent is not an exact real directory: ${parent}`);
  }
  return finalPath;
}

/** Atomic create-only publication: fsynced temp + atomic hard-link, never overwrite. */
export function writeStructuredOnlyArtifactCreateOnly(path: string, value: unknown): StructuredOnlyResultFile {
  const finalPath = validateArtifactDestination(path);
  const bytes = serializeStructuredOnlyJson(value);
  const tempPath = join(dirname(finalPath), `.${randomUUID()}.structured-only.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx');
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    linkSync(tempPath, finalPath);
    unlinkSync(tempPath);
    return {
      path: finalPath,
      sha256: structuredOnlySha256(bytes),
      value: value as Record<string, unknown>,
    };
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve original failure */ }
    }
    try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch { /* preserve original failure */ }
    throw error;
  }
}

export function writeStructuredOnlyPlanCreateOnly(
  path: string,
  plan: StructuredOnlyPlanFile,
): StructuredOnlyResultFile {
  const parsed = parseStructuredOnlyPlan(plan.bytes);
  if (parsed.sha256 !== plan.sha256) throw new StructuredOnlyValidationError('Plan object digest mismatch');
  return writeStructuredOnlyArtifactCreateOnly(path, parsed.artifact);
}

export function readStructuredOnlyPlanFile(path: string): StructuredOnlyPlanFile {
  return parseStructuredOnlyPlan(readFileSync(validateExistingRegularFile(path)));
}

function resultArtifact(payload: Record<string, unknown>): Record<string, unknown> {
  const payloadBytes = serializeStructuredOnlyJson(payload);
  return {
    format_version: STRUCTURED_ONLY_FORMAT_VERSION,
    artifact_type: 'structured-only-result',
    payload_sha256: structuredOnlySha256(payloadBytes),
    payload,
  };
}

function assertLiveWriterPauseGate(mode: StructuredOnlyAccessMode, writersPaused: boolean): void {
  if (mode === 'live' && !writersPaused) {
    throw new StructuredOnlyValidationError(
      'Live operation requires explicit targeted writer pause acknowledgement',
    );
  }
}

function assertNoConflict(classification: StructuredOnlyCohortClassification, operation: string): void {
  const conflicts = classification.projects.filter(project => project.state === 'CONFLICT');
  if (conflicts.length > 0) {
    throw new StructuredOnlyConflictError(
      `${operation} stopped on CONFLICT: ${conflicts.map(project =>
        `${project.project_name}(${project.reasons.join('; ')})`
      ).join(', ')}`,
    );
  }
  if (classification.state === 'CONFLICT') {
    throw new StructuredOnlyConflictError(
      `${operation} stopped on cohort CONFLICT: ${classification.reasons.join('; ')}`,
    );
  }
}

export function applyStructuredOnlyCohort(input: {
  plan: StructuredOnlyPlanFile;
  approvedPlanSha256: string;
  mode: StructuredOnlyAccessMode;
  paths?: StructuredOnlyDatabasePaths;
  writersPaused: boolean;
  resultPath: string;
  testHooks?: StructuredOnlyTransactionTestHooks;
}): StructuredOnlyResultFile {
  const plan = authoritativePlan(input.plan, input.approvedPlanSha256);
  assertLiveWriterPauseGate(input.mode, input.writersPaused);
  validateArtifactDestination(input.resultPath); // Must fail before any database write.
  const paths = resolveDatabasePaths(input.mode, input.paths);
  const authorityInput = { ...input, plan };
  const preflight = classifyStructuredOnlyCohort(authorityInput);
  assertNoConflict(preflight, 'apply');
  const records = plan.artifact.payload.projects.map(project =>
    mutateProject({
      project,
      path: paths[project.project_name],
      mode: input.mode,
      direction: 'apply',
      testHooks: input.testHooks,
    })
  );
  const poststate = classifyStructuredOnlyCohort(authorityInput);
  if (poststate.state !== 'APPLIED') {
    throw new StructuredOnlyConflictError(`Apply poststate is ${poststate.state}, expected APPLIED`);
  }
  return writeStructuredOnlyArtifactCreateOnly(input.resultPath, resultArtifact({
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    operation: 'apply',
    recorded_at: new Date().toISOString(),
    plan_sha256: input.approvedPlanSha256,
    live: input.mode === 'live',
    targeted_writers_paused: input.mode === 'live' ? true : null,
    operation_order: [...STRUCTURED_ONLY_PROJECT_ORDER],
    records,
    poststate,
  }));
}

export function rollbackStructuredOnlyCohort(input: {
  plan: StructuredOnlyPlanFile;
  approvedPlanSha256: string;
  mode: StructuredOnlyAccessMode;
  paths?: StructuredOnlyDatabasePaths;
  writersPaused: boolean;
  resultPath: string;
  testHooks?: StructuredOnlyTransactionTestHooks;
}): StructuredOnlyResultFile {
  const plan = authoritativePlan(input.plan, input.approvedPlanSha256);
  assertLiveWriterPauseGate(input.mode, input.writersPaused);
  validateArtifactDestination(input.resultPath);
  const paths = resolveDatabasePaths(input.mode, input.paths);
  const authorityInput = { ...input, plan };
  const preflight = classifyStructuredOnlyCohort(authorityInput);
  assertNoConflict(preflight, 'rollback');
  const projects = [...plan.artifact.payload.projects].reverse();
  const records = projects.map(project =>
    mutateProject({
      project,
      path: paths[project.project_name],
      mode: input.mode,
      direction: 'rollback',
      testHooks: input.testHooks,
    })
  );
  const poststate = classifyStructuredOnlyCohort(authorityInput);
  if (poststate.state !== 'PENDING') {
    throw new StructuredOnlyConflictError(`Rollback poststate is ${poststate.state}, expected PENDING`);
  }
  return writeStructuredOnlyArtifactCreateOnly(input.resultPath, resultArtifact({
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    operation: 'rollback',
    recorded_at: new Date().toISOString(),
    plan_sha256: input.approvedPlanSha256,
    live: input.mode === 'live',
    targeted_writers_paused: input.mode === 'live' ? true : null,
    operation_order: [...STRUCTURED_ONLY_PROJECT_ORDER].reverse(),
    records,
    poststate,
  }));
}

export function verifyStructuredOnlyCohort(input: {
  plan: StructuredOnlyPlanFile;
  approvedPlanSha256: string;
  mode: StructuredOnlyAccessMode;
  paths?: StructuredOnlyDatabasePaths;
  expectedState: 'PENDING' | 'APPLIED';
  writersPaused: boolean;
  resultPath?: string;
}): { passed: boolean; classification: StructuredOnlyCohortClassification; result?: StructuredOnlyResultFile } {
  if (input.resultPath) validateArtifactDestination(input.resultPath);
  assertLiveWriterPauseGate(input.mode, input.writersPaused);
  const plan = authoritativePlan(input.plan, input.approvedPlanSha256);
  const classification = classifyStructuredOnlyCohort({ ...input, plan });
  const passed = classification.state === input.expectedState;
  const value = resultArtifact({
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    operation: 'verify',
    recorded_at: new Date().toISOString(),
    plan_sha256: input.approvedPlanSha256,
    expected_state: input.expectedState,
    targeted_writers_paused: input.mode === 'live' ? true : null,
    passed,
    classification,
  });
  return {
    passed,
    classification,
    result: input.resultPath
      ? writeStructuredOnlyArtifactCreateOnly(input.resultPath, value)
      : undefined,
  };
}

/**
 * Disposable-copy rehearsal: apply -> verify -> rollback -> verify -> reapply.
 * The supplied fixture paths can never resolve to an approved production DB.
 */
export function rehearseStructuredOnlyCohort(input: {
  plan: StructuredOnlyPlanFile;
  approvedPlanSha256: string;
  paths: StructuredOnlyDatabasePaths;
  resultPath: string;
}): StructuredOnlyResultFile {
  const plan = authoritativePlan(input.plan, input.approvedPlanSha256);
  validateArtifactDestination(input.resultPath);
  const base = {
    plan,
    approvedPlanSha256: input.approvedPlanSha256,
    mode: 'fixture' as const,
    paths: input.paths,
  };
  const initial = classifyStructuredOnlyCohort(base);
  if (initial.state !== 'PENDING') {
    throw new StructuredOnlyConflictError(`Rehearsal initial state is ${initial.state}, expected PENDING`);
  }
  const applyRecords = plan.artifact.payload.projects.map(project =>
    mutateProject({ project, path: input.paths[project.project_name], mode: 'fixture', direction: 'apply' })
  );
  const applied = classifyStructuredOnlyCohort(base);
  if (applied.state !== 'APPLIED') throw new StructuredOnlyConflictError('Rehearsal apply verification failed');
  const rollbackRecords = [...plan.artifact.payload.projects].reverse().map(project =>
    mutateProject({ project, path: input.paths[project.project_name], mode: 'fixture', direction: 'rollback' })
  );
  const rolledBack = classifyStructuredOnlyCohort(base);
  if (rolledBack.state !== 'PENDING') throw new StructuredOnlyConflictError('Rehearsal rollback verification failed');
  const reapplyRecords = plan.artifact.payload.projects.map(project =>
    mutateProject({ project, path: input.paths[project.project_name], mode: 'fixture', direction: 'apply' })
  );
  const reapplied = classifyStructuredOnlyCohort(base);
  if (reapplied.state !== 'APPLIED') throw new StructuredOnlyConflictError('Rehearsal reapply verification failed');
  return writeStructuredOnlyArtifactCreateOnly(input.resultPath, resultArtifact({
    migration_id: STRUCTURED_ONLY_MIGRATION_ID,
    operation: 'rehearse',
    recorded_at: new Date().toISOString(),
    plan_sha256: input.approvedPlanSha256,
    production_access: false,
    operation_order: [...STRUCTURED_ONLY_PROJECT_ORDER],
    lifecycle: {
      initial,
      apply_records: applyRecords,
      applied,
      rollback_records: rollbackRecords,
      rolled_back: rolledBack,
      reapply_records: reapplyRecords,
      reapplied,
    },
    passed: true,
  }));
}
