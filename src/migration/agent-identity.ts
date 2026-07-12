/**
 * CP-060 structured agent-assessment identity migration core.
 *
 * This module is intentionally isolated from SAMS startup, normal schema
 * migration, backup rotation, federation registration, and semantic writes.
 * It consumes only user-approved exact-byte authority artifacts and databases
 * opened through the existing-only exact-snapshot opener.
 */

import { Database } from 'bun:sqlite';
import type { SQLQueryBindings } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { computeContentHash } from '../injection/anti-feedback.js';
import {
  closeExactSnapshotConnection,
  inspectOpenDatabaseForExactSnapshot,
  openExistingDatabaseForExactSnapshot,
  openExistingDatabaseReadOnlyForVerification,
  validateExistingRegularFileRealpath,
} from './exact-snapshot.js';
import type { ExactSnapshotConnection } from './exact-snapshot.js';

export const AGENT_IDENTITY_MIGRATION_ID = 'cp-060-principal-partner-to-partner-opus';
export const AGENT_IDENTITY_TARGETS_FORMAT_VERSION = 2;
export const AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION = 1;
export const AGENT_IDENTITY_PLAN_FORMAT_VERSION = 1;
export const AGENT_IDENTITY_RESULT_FORMAT_VERSION = 1;
export const AGENT_IDENTITY_SOURCE = 'principal-partner';
export const AGENT_IDENTITY_TARGET = 'partner-opus';
export const AGENT_IDENTITY_REPRESENTATIVE = 'context-management';

export const APPROVED_AGENT_IDENTITY_PROJECTS = [
  'agentic-design',
  'context-management',
  'opencode-pr',
  'state-model',
] as const;

export const APPROVED_SEMANTIC_SESSION_PERFORMANCE_SUFFIXES = {
  'state-model': [43, 190, 299, 319, 374, 471, 486],
  'opencode-pr': [150, 206, 242, 402],
  'context-management': [211, 261, 327, 331, 347, 423, 441, 525, 635, 665, 728],
  'agentic-design': [],
} as const satisfies Record<ApprovedAgentIdentityProject, readonly number[]>;

export const APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES = {
  'state-model': 247,
  'context-management': 121,
} as const;

export const APPROVED_SEMANTIC_INVALIDATED_OPENCODE_SUFFIXES = [236, 239] as const;

export type ApprovedAgentIdentityProject = typeof APPROVED_AGENT_IDENTITY_PROJECTS[number];

export const SESSION_AGENTS_PREIMAGE_FIELDS = [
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

export const SESSION_AGENTS_NON_IDENTITY_FIELDS = [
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
const HIGH_QUALITY_RATINGS = new Set(['exceptional', 'excellent', 'high']);

const absolutePathSchema = z.string().min(1).refine(isAbsolute, 'path must be absolute');
const hashSchema = z.string().regex(SHA256_PATTERN, 'must be a lowercase SHA-256 digest');
const countRecordSchema = z.record(z.string().min(1), z.number().int().nonnegative());

const targetProjectSchema = z.object({
  project_name: z.string().min(1),
  project_root: absolutePathSchema,
  db_path: absolutePathSchema,
  project_uuid: z.string().uuid(),
  expected_schema_version: z.number().int().positive(),
  expected_source_count: z.number().int().positive(),
  expected_preexisting_target_count: z.number().int().nonnegative(),
  protected_exact_agent_ids: countRecordSchema,
  must_be_absent_agent_ids: countRecordSchema,
}).strict();

export const TargetsManifestSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_TARGETS_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  source_agent_id: z.literal(AGENT_IDENTITY_SOURCE),
  target_agent_id: z.literal(AGENT_IDENTITY_TARGET),
  federation_db_path: absolutePathSchema,
  representative_rehearsal_project: z.literal(AGENT_IDENTITY_REPRESENTATIVE),
  projects: z.array(targetProjectSchema).length(4),
  approval: z.object({
    approved_by: z.string().min(1),
    approved_at: z.string().min(1),
    decision_ref: z.literal('CP-060 DD-01 through DD-06'),
  }).strict(),
}).strict();

const projectSnapshotSchema = z.object({
  project_name: z.string().min(1),
  project_uuid: z.string().uuid(),
  source_path: absolutePathSchema,
  snapshot_path: absolutePathSchema,
  snapshot_sha256: hashSchema,
  schema_version: z.number().int().positive(),
  source_exact_count: z.number().int().nonnegative(),
  source_case_insensitive_count: z.number().int().nonnegative(),
}).strict();

const federationSnapshotSchema = z.object({
  source_path: absolutePathSchema,
  snapshot_path: absolutePathSchema,
  snapshot_sha256: hashSchema,
  schema_version: z.number().int().nonnegative(),
}).strict();

export const SnapshotsManifestSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  targets_sha256: hashSchema,
  projects: z.array(projectSnapshotSchema).length(4),
  federation: federationSnapshotSchema,
}).strict();

export const SessionAgentPreimageSchema = z.object({
  id: z.number().int().positive(),
  session_id: z.string().min(1),
  agent_id: z.literal(AGENT_IDENTITY_SOURCE),
  agent_role: z.string().nullable(),
  task_type: z.string().nullable(),
  task_description: z.string().nullable(),
  quality_rating: z.string().nullable(),
  notes: z.string().nullable(),
  created_at: z.string().min(1),
}).strict();

export const AgentTaskAffinityProjectionSchema = z.object({
  agent_id: z.literal(AGENT_IDENTITY_TARGET),
  task_type: z.string().nullable(),
  task_count: z.number().int().nonnegative(),
  high_quality_count: z.number().int().nonnegative(),
  quality_ratio: z.number().min(0).max(1),
  last_performed: z.string(),
}).strict();

export const RawProvenanceProjectionSchema = z.object({
  name: z.string().min(1),
  scope: z.literal('identity_fields'),
  verification_mode: z.literal('immediate_exact'),
  columns: z.array(z.string().min(1)).min(1),
  row_count: z.number().int().nonnegative(),
  sha256: hashSchema,
}).strict();

const structuredProjectPlanSchema = z.object({
  project_name: z.string().min(1),
  project_root: absolutePathSchema,
  db_path: absolutePathSchema,
  project_uuid: z.string().uuid(),
  expected_schema_version: z.number().int().positive(),
  expected_source_count: z.number().int().positive(),
  expected_source_case_insensitive_count: z.number().int().positive(),
  expected_preexisting_target_count: z.number().int().nonnegative(),
  protected_exact_agent_ids: countRecordSchema,
  must_be_absent_agent_ids: countRecordSchema,
  snapshot_path: absolutePathSchema,
  snapshot_sha256: hashSchema,
  rows: z.array(SessionAgentPreimageSchema).min(1),
  expected_agent_task_affinity: z.array(AgentTaskAffinityProjectionSchema),
  raw_provenance: z.array(RawProvenanceProjectionSchema),
}).strict();

export const StructuredPlanSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_PLAN_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  source_agent_id: z.literal(AGENT_IDENTITY_SOURCE),
  target_agent_id: z.literal(AGENT_IDENTITY_TARGET),
  targets_sha256: hashSchema,
  snapshots_sha256: hashSchema,
  representative_rehearsal_project: z.literal(AGENT_IDENTITY_REPRESENTATIVE),
  federation_snapshot: federationSnapshotSchema,
  projects: z.array(structuredProjectPlanSchema).length(4),
}).strict();

const projectStateSchema = z.enum(['PENDING', 'APPLIED', 'CONFLICT']);
const rollbackStateSchema = z.enum([
  'TARGET_APPLIED',
  'SOURCE_PREIMAGE',
  'SOURCE_DRIFTED',
  'CONFLICT',
]);
const attemptResultBase = {
  format_version: z.literal(AGENT_IDENTITY_RESULT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  attempt_id: z.string().regex(/^[A-Za-z0-9-]+$/u),
  recorded_at: z.string().datetime({ offset: true }),
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_uuid: z.string().uuid(),
  plan_sha256: hashSchema,
  snapshot_sha256: hashSchema,
} as const;

const appliedAttemptSchema = z.object({
  ...attemptResultBase,
  operation: z.literal('apply'),
  outcome: z.literal('APPLIED'),
  before_state: z.literal('PENDING'),
  after_state: z.literal('APPLIED'),
  database_changes: z.number().int().positive(),
  reapply_eligible: z.literal(false),
}).strict();
const alreadyAppliedAttemptSchema = z.object({
  ...attemptResultBase,
  operation: z.literal('apply'),
  outcome: z.literal('ALREADY_APPLIED'),
  before_state: z.literal('APPLIED'),
  after_state: z.literal('APPLIED'),
  database_changes: z.literal(0),
  reapply_eligible: z.literal(false),
}).strict();
const recoveredCommitAttemptSchema = z.object({
  ...attemptResultBase,
  operation: z.literal('apply'),
  outcome: z.literal('RECOVERED_COMMIT'),
  before_state: z.literal('APPLIED'),
  after_state: z.literal('APPLIED'),
  database_changes: z.literal(0),
  reapply_eligible: z.literal(false),
}).strict();
const rolledBackAttemptSchema = z.object({
  ...attemptResultBase,
  operation: z.literal('rollback'),
  outcome: z.literal('ROLLED_BACK'),
  before_state: z.literal('TARGET_APPLIED'),
  after_state: z.enum(['SOURCE_PREIMAGE', 'SOURCE_DRIFTED']),
  database_changes: z.number().int().positive(),
  reapply_eligible: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.reapply_eligible !== (value.after_state === 'SOURCE_PREIMAGE')) {
    context.addIssue({ code: 'custom', message: 'rollback reapply eligibility contradicts after_state' });
  }
});
const alreadyRolledBackAttemptSchema = z.object({
  ...attemptResultBase,
  operation: z.literal('rollback'),
  outcome: z.literal('ALREADY_ROLLED_BACK'),
  before_state: z.enum(['SOURCE_PREIMAGE', 'SOURCE_DRIFTED']),
  after_state: z.enum(['SOURCE_PREIMAGE', 'SOURCE_DRIFTED']),
  database_changes: z.literal(0),
  reapply_eligible: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.before_state !== value.after_state) {
    context.addIssue({ code: 'custom', message: 'no-op rollback states must match' });
  }
  if (value.reapply_eligible !== (value.after_state === 'SOURCE_PREIMAGE')) {
    context.addIssue({ code: 'custom', message: 'rollback reapply eligibility contradicts after_state' });
  }
});

export const StructuredAttemptResultSchema = z.discriminatedUnion('outcome', [
  appliedAttemptSchema,
  alreadyAppliedAttemptSchema,
  recoveredCommitAttemptSchema,
  rolledBackAttemptSchema,
  alreadyRolledBackAttemptSchema,
]);

export type TargetsManifest = z.infer<typeof TargetsManifestSchema>;
export type TargetProject = z.infer<typeof targetProjectSchema>;
export type SnapshotsManifest = z.infer<typeof SnapshotsManifestSchema>;
export type ProjectSnapshot = z.infer<typeof projectSnapshotSchema>;
export type SessionAgentPreimage = z.infer<typeof SessionAgentPreimageSchema>;
export type AgentTaskAffinityProjection = z.infer<typeof AgentTaskAffinityProjectionSchema>;
export type RawProvenanceProjection = z.infer<typeof RawProvenanceProjectionSchema>;
export type StructuredProjectPlan = z.infer<typeof structuredProjectPlanSchema>;
export type StructuredPlan = z.infer<typeof StructuredPlanSchema>;
export type ProjectIdentityState = z.infer<typeof projectStateSchema>;
export type RollbackIdentityState = z.infer<typeof rollbackStateSchema>;
export type StructuredAttemptResult = z.infer<typeof StructuredAttemptResultSchema>;

export type CohortIdentityState = 'pending' | 'partial' | 'complete' | 'conflict';

export interface ExactJsonArtifact<T> {
  bytes: Uint8Array;
  sha256: string;
  value: T;
}

export interface StructuredPlanArtifact {
  plan: StructuredPlan;
  bytes: Uint8Array;
  sha256: string;
}

export interface ProjectClassification {
  state: ProjectIdentityState;
  sourceExactCount: number;
  sourceCaseInsensitiveCount: number;
  targetExactCount: number;
  targetCaseInsensitiveCount: number;
  plannedRowCount: number;
  reasons: string[];
}

export interface ApplyTransactionResult {
  beforeState: ProjectIdentityState;
  afterState: ProjectIdentityState;
  databaseChanges: number;
}

export interface RollbackClassification {
  state: RollbackIdentityState;
  sourceExactCount: number;
  sourceCaseInsensitiveCount: number;
  targetExactCount: number;
  targetCaseInsensitiveCount: number;
  reasons: string[];
}

export interface RollbackTransactionResult {
  beforeState: RollbackIdentityState;
  afterState: RollbackIdentityState;
  databaseChanges: number;
  reapplyEligible: boolean;
}

export interface AuthorityArtifacts {
  planBytes: Uint8Array;
  approvedPlanSha256: string;
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
}

export interface ApplyProjectIdentityOptions extends AuthorityArtifacts {
  projectName: string;
  resultDirectory: string;
  rollbackResultDirectory: string;
}

export interface RollbackProjectIdentityOptions extends AuthorityArtifacts {
  projectName: string;
  resultDirectory: string;
}

export interface RecordedAttempt {
  result: StructuredAttemptResult;
  path: string;
}

export interface StructuredVerificationResult {
  passed: boolean;
  projectName: string;
  identityState: ProjectIdentityState;
  violations: string[];
  classification: ProjectClassification;
  affinity: AgentTaskAffinityProjection[];
  rawProvenance: RawProvenanceProjection[];
}

export class AgentIdentityValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentIdentityValidationError';
  }
}

export class AgentIdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentIdentityConflictError';
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function sortCountRecord(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => compareText(a, b)),
  );
}

function assertJsonSafe(value: unknown, path = '$'): void {
  if (value === undefined) throw new AgentIdentityValidationError(`${path} contains undefined`);
  if (typeof value === 'bigint') throw new AgentIdentityValidationError(`${path} contains bigint`);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new AgentIdentityValidationError(`${path} contains a non-finite number`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonSafe(item, `${path}[${index}]`));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) assertJsonSafe(item, `${path}.${key}`);
  }
}

export function serializeDeterministicJson(value: unknown): Uint8Array {
  assertJsonSafe(value);
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

export function sha256ExactBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256ExactFile(path: string): string {
  return sha256ExactBytes(readFileSync(path));
}

function assertPinnedSnapshotFile(path: string, expectedSha256: string, label: string): void {
  const exactPath = validateExistingRegularFileRealpath(path);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(`${exactPath}${suffix}`)) {
      throw new AgentIdentityValidationError(`${label} has forbidden SQLite sidecar ${suffix}`);
    }
  }
  if (sha256ExactFile(exactPath) !== expectedSha256) {
    throw new AgentIdentityValidationError(`${label} hash mismatch`);
  }
}

function decodeExactUtf8Json(bytes: Uint8Array, label: string): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new AgentIdentityValidationError(`${label} is not valid UTF-8`, { cause: error });
  }
  if (text.startsWith('\uFEFF')) throw new AgentIdentityValidationError(`${label} must not contain a BOM`);
  if (text.includes('\r')) throw new AgentIdentityValidationError(`${label} must use LF line endings`);
  if (!text.endsWith('\n')) throw new AgentIdentityValidationError(`${label} must end with LF`);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new AgentIdentityValidationError(`${label} is not valid JSON`, { cause: error });
  }
}

function parseExactJson<T>(bytes: Uint8Array, schema: z.ZodType<T>, label: string): ExactJsonArtifact<T> {
  const parsed = schema.safeParse(decodeExactUtf8Json(bytes, label));
  if (!parsed.success) {
    throw new AgentIdentityValidationError(`${label} failed strict validation: ${parsed.error.message}`);
  }
  return { bytes, sha256: sha256ExactBytes(bytes), value: parsed.data };
}

function assertExactKeySet(record: Record<string, number>, expected: Record<string, number>, label: string): void {
  if (JSON.stringify(sortCountRecord(record)) !== JSON.stringify(sortCountRecord(expected))) {
    throw new AgentIdentityValidationError(`${label} does not match the approved exact guard set`);
  }
}

function validateTargetsSemantics(manifest: TargetsManifest): void {
  const names = manifest.projects.map(project => project.project_name).sort(compareText);
  if (JSON.stringify(names) !== JSON.stringify([...APPROVED_AGENT_IDENTITY_PROJECTS])) {
    throw new AgentIdentityValidationError('targets.json must contain exactly the four approved projects');
  }
  const unique = (values: string[], label: string): void => {
    if (new Set(values).size !== values.length) {
      throw new AgentIdentityValidationError(`targets.json contains duplicate ${label}`);
    }
  };
  unique(manifest.projects.map(project => project.project_name), 'project names');
  unique(manifest.projects.map(project => project.project_uuid), 'project UUIDs');
  unique(manifest.projects.map(project => comparablePath(project.project_root)), 'project roots');
  unique(manifest.projects.map(project => comparablePath(project.db_path)), 'database paths');

  if (manifest.projects.some(project => project.project_name === manifest.representative_rehearsal_project) === false) {
    throw new AgentIdentityValidationError('representative project is not in the approved project cohort');
  }
  const allDbPaths = new Set(manifest.projects.map(project => comparablePath(project.db_path)));
  if (allDbPaths.has(comparablePath(manifest.federation_db_path))) {
    throw new AgentIdentityValidationError('federation path duplicates a project database path');
  }

  for (const project of manifest.projects) {
    const expectedDbPath = comparablePath(join(project.project_root, '.state', 'sams.db'));
    if (comparablePath(project.db_path) !== expectedDbPath) {
      throw new AgentIdentityValidationError(
        `${project.project_name} db_path is not the approved project-root .state/sams.db path`,
      );
    }
    assertExactKeySet(
      project.must_be_absent_agent_ids,
      { 'partner-gpt': 0 },
      `${project.project_name}.must_be_absent_agent_ids`,
    );
    const expectedProtected: Record<string, number> = project.project_name === AGENT_IDENTITY_REPRESENTATIVE
      ? { 'principal-partner-fresh': 1 }
      : {};
    assertExactKeySet(
      project.protected_exact_agent_ids,
      expectedProtected,
      `${project.project_name}.protected_exact_agent_ids`,
    );
  }
}

export function parseTargetsManifest(bytes: Uint8Array): ExactJsonArtifact<TargetsManifest> {
  const artifact = parseExactJson(bytes, TargetsManifestSchema, 'targets.json');
  validateTargetsSemantics(artifact.value);
  return artifact;
}

function validateSnapshotsSemantics(manifest: SnapshotsManifest): void {
  const names = manifest.projects.map(project => project.project_name).sort(compareText);
  if (JSON.stringify(names) !== JSON.stringify([...APPROVED_AGENT_IDENTITY_PROJECTS])) {
    throw new AgentIdentityValidationError('snapshots.json must contain exactly the four approved projects');
  }
  if (new Set(manifest.projects.map(project => project.project_name)).size !== 4) {
    throw new AgentIdentityValidationError('snapshots.json contains duplicate project names');
  }
  if (new Set(manifest.projects.map(project => project.project_uuid)).size !== 4) {
    throw new AgentIdentityValidationError('snapshots.json contains duplicate project UUIDs');
  }
  const paths = [
    ...manifest.projects.flatMap(project => [project.source_path, project.snapshot_path]),
    manifest.federation.source_path,
    manifest.federation.snapshot_path,
  ].map(comparablePath);
  if (new Set(paths).size !== paths.length) {
    throw new AgentIdentityValidationError('snapshots.json contains duplicate source/snapshot paths');
  }
}

export function parseSnapshotsManifest(bytes: Uint8Array): ExactJsonArtifact<SnapshotsManifest> {
  const artifact = parseExactJson(bytes, SnapshotsManifestSchema, 'snapshots.json');
  validateSnapshotsSemantics(artifact.value);
  return artifact;
}

function normalizePreimage(row: SessionAgentPreimage): SessionAgentPreimage {
  return {
    id: row.id,
    session_id: row.session_id,
    agent_id: AGENT_IDENTITY_SOURCE,
    agent_role: row.agent_role,
    task_type: row.task_type,
    task_description: row.task_description,
    quality_rating: row.quality_rating,
    notes: row.notes,
    created_at: row.created_at,
  };
}

function normalizeAffinity(row: AgentTaskAffinityProjection): AgentTaskAffinityProjection {
  return {
    agent_id: AGENT_IDENTITY_TARGET,
    task_type: row.task_type,
    task_count: row.task_count,
    high_quality_count: row.high_quality_count,
    quality_ratio: row.quality_ratio,
    last_performed: row.last_performed,
  };
}

function normalizeRawProjection(row: RawProvenanceProjection): RawProvenanceProjection {
  return {
    name: row.name,
    scope: 'identity_fields',
    verification_mode: 'immediate_exact',
    columns: [...row.columns],
    row_count: row.row_count,
    sha256: row.sha256,
  };
}

export function normalizeStructuredPlan(input: StructuredPlan): StructuredPlan {
  const parsed = StructuredPlanSchema.parse(input);
  const projects = parsed.projects.map(project => ({
    project_name: project.project_name,
    project_root: project.project_root,
    db_path: project.db_path,
    project_uuid: project.project_uuid,
    expected_schema_version: project.expected_schema_version,
    expected_source_count: project.expected_source_count,
    expected_source_case_insensitive_count: project.expected_source_case_insensitive_count,
    expected_preexisting_target_count: project.expected_preexisting_target_count,
    protected_exact_agent_ids: sortCountRecord(project.protected_exact_agent_ids),
    must_be_absent_agent_ids: sortCountRecord(project.must_be_absent_agent_ids),
    snapshot_path: project.snapshot_path,
    snapshot_sha256: project.snapshot_sha256,
    rows: project.rows.map(normalizePreimage).sort((a, b) => a.id - b.id),
    expected_agent_task_affinity: project.expected_agent_task_affinity
      .map(normalizeAffinity)
      .sort((a, b) => compareText(a.task_type ?? '', b.task_type ?? '')),
    raw_provenance: project.raw_provenance
      .map(normalizeRawProjection)
      .sort((a, b) => compareText(a.name, b.name)),
  })).sort((a, b) => compareText(a.project_uuid, b.project_uuid) || compareText(a.db_path, b.db_path));

  const normalized: StructuredPlan = {
    format_version: AGENT_IDENTITY_PLAN_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    targets_sha256: parsed.targets_sha256,
    snapshots_sha256: parsed.snapshots_sha256,
    representative_rehearsal_project: AGENT_IDENTITY_REPRESENTATIVE,
    federation_snapshot: {
      source_path: parsed.federation_snapshot.source_path,
      snapshot_path: parsed.federation_snapshot.snapshot_path,
      snapshot_sha256: parsed.federation_snapshot.snapshot_sha256,
      schema_version: parsed.federation_snapshot.schema_version,
    },
    projects,
  };
  validateStructuredPlanSemantics(normalized);
  return normalized;
}

function validateStructuredPlanSemantics(plan: StructuredPlan): void {
  const names = plan.projects.map(project => project.project_name).sort(compareText);
  if (JSON.stringify(names) !== JSON.stringify([...APPROVED_AGENT_IDENTITY_PROJECTS])) {
    throw new AgentIdentityValidationError('plan.json must contain each approved project exactly once');
  }
  const assertUnique = (values: string[], label: string): void => {
    if (new Set(values).size !== values.length) {
      throw new AgentIdentityValidationError(`plan.json contains duplicate ${label}`);
    }
  };
  assertUnique(plan.projects.map(project => project.project_uuid), 'project UUIDs');
  assertUnique(plan.projects.map(project => comparablePath(project.project_root)), 'project roots');
  assertUnique(plan.projects.map(project => comparablePath(project.db_path)), 'database paths');
  assertUnique(plan.projects.map(project => comparablePath(project.snapshot_path)), 'snapshot paths');
  for (const project of plan.projects) {
    if (project.rows.length !== project.expected_source_count) {
      throw new AgentIdentityValidationError(
        `${project.project_name} planned row count does not equal expected source count`,
      );
    }
    if (project.expected_source_case_insensitive_count !== project.expected_source_count) {
      throw new AgentIdentityValidationError(
        `${project.project_name} exact and NOCASE source expectations differ`,
      );
    }
    if (new Set(project.rows.map(row => row.id)).size !== project.rows.length) {
      throw new AgentIdentityValidationError(`${project.project_name} contains duplicate planned row IDs`);
    }
    assertExactKeySet(
      project.must_be_absent_agent_ids,
      { 'partner-gpt': 0 },
      `${project.project_name}.must_be_absent_agent_ids`,
    );
    const protectedIds: Record<string, number> = project.project_name === AGENT_IDENTITY_REPRESENTATIVE
      ? { 'principal-partner-fresh': 1 }
      : {};
    assertExactKeySet(
      project.protected_exact_agent_ids,
      protectedIds,
      `${project.project_name}.protected_exact_agent_ids`,
    );
  }
}

export function serializeStructuredPlan(plan: StructuredPlan): Uint8Array {
  return serializeDeterministicJson(normalizeStructuredPlan(plan));
}

export function parseStructuredPlan(bytes: Uint8Array): ExactJsonArtifact<StructuredPlan> {
  const artifact = parseExactJson(bytes, StructuredPlanSchema, 'plan.json');
  const normalized = normalizeStructuredPlan(artifact.value);
  const canonicalBytes = serializeStructuredPlan(normalized);
  if (!Buffer.from(canonicalBytes).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError(
      'plan.json is logically valid but not in the required deterministic byte representation',
    );
  }
  return { bytes, sha256: artifact.sha256, value: normalized };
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
  return queryGet<{ cnt: number }>(
    db,
    'SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id = ? COLLATE BINARY',
    agentId,
  )?.cnt ?? 0;
}

function countNoCaseAgent(db: Database, agentId: string): number {
  return queryGet<{ cnt: number }>(
    db,
    'SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id = ? COLLATE NOCASE',
    agentId,
  )?.cnt ?? 0;
}

function loadPlannedRows(db: Database, ids: readonly number[]): Array<Omit<SessionAgentPreimage, 'agent_id'> & { agent_id: string }> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return queryAll<Array<Omit<SessionAgentPreimage, 'agent_id'> & { agent_id: string }>[number]>(
    db,
    `SELECT id, session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at
       FROM session_agents
      WHERE id IN (${placeholders})
      ORDER BY id`,
    ...ids,
  );
}

function fieldEquals(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  return fields.every(field => actual[field] === expected[field]);
}

function readGuardReasons(db: Database, project: StructuredProjectPlan): string[] {
  const reasons: string[] = [];
  for (const [agentId, expected] of Object.entries(project.protected_exact_agent_ids)) {
    const exact = countExactAgent(db, agentId);
    const noCase = countNoCaseAgent(db, agentId);
    if (exact !== expected || noCase !== expected) {
      reasons.push(`protected identity ${agentId}: expected ${expected}, exact=${exact}, NOCASE=${noCase}`);
    }
  }
  for (const [agentId, expected] of Object.entries(project.must_be_absent_agent_ids)) {
    const exact = countExactAgent(db, agentId);
    const noCase = countNoCaseAgent(db, agentId);
    if (exact !== expected || noCase !== expected) {
      reasons.push(`absent identity ${agentId}: expected ${expected}, exact=${exact}, NOCASE=${noCase}`);
    }
  }
  return reasons;
}

export function classifyProjectState(
  connection: ExactSnapshotConnection,
  project: StructuredProjectPlan,
): ProjectClassification {
  const db = connection.db;
  const sourceExactCount = countExactAgent(db, AGENT_IDENTITY_SOURCE);
  const sourceCaseInsensitiveCount = countNoCaseAgent(db, AGENT_IDENTITY_SOURCE);
  const targetExactCount = countExactAgent(db, AGENT_IDENTITY_TARGET);
  const targetCaseInsensitiveCount = countNoCaseAgent(db, AGENT_IDENTITY_TARGET);
  const rows = loadPlannedRows(db, project.rows.map(row => row.id));
  const reasons = readGuardReasons(db, project);

  if (sourceExactCount !== sourceCaseInsensitiveCount) reasons.push('source identity has case variants');
  if (targetExactCount !== targetCaseInsensitiveCount) reasons.push('target identity has case variants');
  if (rows.length !== project.rows.length) reasons.push('one or more planned rows are missing');

  const expectedById = new Map(project.rows.map(row => [row.id, row]));
  const pendingRows = rows.length === project.rows.length && rows.every(row => {
    const expected = expectedById.get(row.id);
    return expected !== undefined && fieldEquals(row, expected, SESSION_AGENTS_PREIMAGE_FIELDS);
  });
  const appliedRows = rows.length === project.rows.length && rows.every(row => row.agent_id === AGENT_IDENTITY_TARGET);

  const pendingCounts =
    sourceExactCount === project.expected_source_count &&
    sourceCaseInsensitiveCount === project.expected_source_case_insensitive_count &&
    targetExactCount === project.expected_preexisting_target_count &&
    targetCaseInsensitiveCount === project.expected_preexisting_target_count;
  const appliedCounts =
    sourceExactCount === 0 &&
    sourceCaseInsensitiveCount === 0 &&
    targetExactCount - project.expected_source_count === project.expected_preexisting_target_count &&
    targetCaseInsensitiveCount === targetExactCount;

  let state: ProjectIdentityState = 'CONFLICT';
  if (reasons.length === 0 && pendingRows && pendingCounts) state = 'PENDING';
  else if (reasons.length === 0 && appliedRows && appliedCounts) state = 'APPLIED';
  else {
    if (!pendingRows && !appliedRows) reasons.push('planned rows are mixed, drifted, or contain another identity');
    if (!pendingCounts && !appliedCounts) reasons.push('source/target baseline formulas do not match');
  }

  return {
    state,
    sourceExactCount,
    sourceCaseInsensitiveCount,
    targetExactCount,
    targetCaseInsensitiveCount,
    plannedRowCount: rows.length,
    reasons: [...new Set(reasons)],
  };
}

export function classifyCohortState(states: readonly ProjectIdentityState[]): CohortIdentityState {
  if (states.length === 0) throw new AgentIdentityValidationError('Cannot classify an empty cohort');
  if (states.some(state => state === 'CONFLICT')) return 'conflict';
  if (states.every(state => state === 'PENDING')) return 'pending';
  if (states.every(state => state === 'APPLIED')) return 'complete';
  return 'partial';
}

interface RawProjectionSpec {
  name: string;
  table: string;
  columns: readonly string[];
}

// These are identity-field projections for the immediate post-structured gate.
// A later full verifier must compare pre-existing rows against the pinned
// snapshot while allowing separately approved append-only semantic activity;
// it must not reuse this whole-current-rowset equality rule unchanged.
const RAW_PROVENANCE_SPECS: readonly RawProjectionSpec[] = [
  { name: 'sessions.primary_agent', table: 'sessions', columns: ['id', 'primary_agent'] },
  {
    name: 'delegation_events.identity',
    table: 'delegation_events',
    columns: ['id', 'delegation_id', 'session_id', 'caller_agent_id', 'callee_agent_id'],
  },
  {
    name: 'state_entries.actor_sessions',
    table: 'state_entries',
    columns: ['id', 'entry_id', 'executor_session_id', 'director_session_id', 'actor_type', 'actor_id'],
  },
  {
    name: 'state_history.actor_session',
    table: 'state_history',
    columns: ['id', 'state_entry_id', 'actor_type', 'actor_id', 'session_id'],
  },
  {
    name: 'write_audit_log.actor_session',
    table: 'write_audit_log',
    columns: ['id', 'target_state_entry_id', 'actor_type', 'actor_id', 'session_id'],
  },
  {
    name: 'retrieval_feedback.actor_session',
    table: 'retrieval_feedback',
    columns: ['id', 'state_entry_id', 'session_id', 'feedback_actor_type', 'feedback_actor_id'],
  },
  {
    name: 'validation_findings.agent_session',
    table: 'validation_findings',
    columns: ['id', 'finding_id', 'session_id', 'detected_by_agent', 'corrected_by_agent'],
  },
  {
    name: 'tool_write_log.actor_session',
    table: 'tool_write_log',
    columns: ['id', 'actor_type', 'actor_id', 'session_id'],
  },
  {
    name: 'state_lineage.complete',
    table: 'state_lineage',
    columns: [
      'id',
      'synthesized_state_entry_id',
      'source_state_entry_id',
      'source_session_id',
      'contribution_type',
      'created_at',
    ],
  },
] as const;

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function stableValue(value: unknown): unknown {
  if (typeof value === 'bigint') return { bigint: value.toString() };
  if (value instanceof Uint8Array) return { blobBase64: Buffer.from(value).toString('base64') };
  if (value === undefined) return { undefined: true };
  return value;
}

export function computeRawProvenanceProjections(
  connection: ExactSnapshotConnection,
): RawProvenanceProjection[] {
  return RAW_PROVENANCE_SPECS.map(spec => {
    const columnsSql = spec.columns.map(quoteIdentifier).join(', ');
    const rows = queryAll<Record<string, unknown>>(
      connection.db,
      `SELECT ${columnsSql} FROM ${quoteIdentifier(spec.table)}`,
    ).map(row => spec.columns.map(column => stableValue(row[column])));
    rows.sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b)));
    const payload = {
      name: spec.name,
      columns: [...spec.columns],
      rows,
    };
    return {
      name: spec.name,
      scope: 'identity_fields' as const,
      verification_mode: 'immediate_exact' as const,
      columns: [...spec.columns],
      row_count: rows.length,
      sha256: sha256ExactBytes(new TextEncoder().encode(JSON.stringify(payload))),
    };
  }).sort((a, b) => compareText(a.name, b.name));
}

export function computeExpectedAgentTaskAffinity(
  connection: ExactSnapshotConnection,
): AgentTaskAffinityProjection[] {
  const rows = queryAll<{
    task_type: string | null;
    quality_rating: string;
    created_at: string;
  }>(
    connection.db,
    `SELECT task_type, quality_rating, created_at
       FROM session_agents
      WHERE (agent_id = ? COLLATE BINARY OR agent_id = ? COLLATE BINARY)
        AND quality_rating IS NOT NULL`,
    AGENT_IDENTITY_SOURCE,
    AGENT_IDENTITY_TARGET,
  );
  const groups = new Map<string | null, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.task_type) ?? [];
    group.push(row);
    groups.set(row.task_type, group);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.length >= 2)
    .map(([taskType, group]) => {
      const high = group.filter(row => HIGH_QUALITY_RATINGS.has(row.quality_rating)).length;
      const ratio = Math.round((high / group.length) * 100) / 100;
      const last = group.map(row => row.created_at).sort(compareText).at(-1) ?? '';
      return {
        agent_id: AGENT_IDENTITY_TARGET as typeof AGENT_IDENTITY_TARGET,
        task_type: taskType,
        task_count: group.length,
        high_quality_count: high,
        quality_ratio: ratio,
        last_performed: last,
      };
    })
    .sort((a, b) => compareText(a.task_type ?? '', b.task_type ?? ''));
}

function validateProjectSnapshotAgainstTarget(
  snapshot: ProjectSnapshot,
  target: TargetProject,
): void {
  if (snapshot.project_name !== target.project_name) {
    throw new AgentIdentityValidationError(`snapshot project mismatch for ${target.project_name}`);
  }
  if (snapshot.project_uuid !== target.project_uuid) {
    throw new AgentIdentityValidationError(`snapshot UUID mismatch for ${target.project_name}`);
  }
  if (snapshot.source_path !== target.db_path) {
    throw new AgentIdentityValidationError(`snapshot source path mismatch for ${target.project_name}`);
  }
  if (snapshot.schema_version !== target.expected_schema_version) {
    throw new AgentIdentityValidationError(`snapshot schema mismatch for ${target.project_name}`);
  }
  if (
    snapshot.source_exact_count !== target.expected_source_count ||
    snapshot.source_case_insensitive_count !== target.expected_source_count
  ) {
    throw new AgentIdentityValidationError(`snapshot source count mismatch for ${target.project_name}`);
  }
}

function loadSourcePreimages(connection: ExactSnapshotConnection): SessionAgentPreimage[] {
  return queryAll<SessionAgentPreimage>(
    connection.db,
    `SELECT id, session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at
       FROM session_agents
      WHERE agent_id = ? COLLATE BINARY
      ORDER BY id`,
    AGENT_IDENTITY_SOURCE,
  ).map(row => SessionAgentPreimageSchema.parse(row));
}

function assertSnapshotGuards(connection: ExactSnapshotConnection, target: TargetProject): void {
  for (const [agentId, expected] of Object.entries(target.protected_exact_agent_ids)) {
    const exact = countExactAgent(connection.db, agentId);
    const noCase = countNoCaseAgent(connection.db, agentId);
    if (exact !== expected || noCase !== expected) {
      throw new AgentIdentityValidationError(`snapshot protected guard mismatch for ${target.project_name}/${agentId}`);
    }
  }
  for (const [agentId, expected] of Object.entries(target.must_be_absent_agent_ids)) {
    const exact = countExactAgent(connection.db, agentId);
    const noCase = countNoCaseAgent(connection.db, agentId);
    if (exact !== expected || noCase !== expected) {
      throw new AgentIdentityValidationError(`snapshot absent guard mismatch for ${target.project_name}/${agentId}`);
    }
  }
}

export async function buildStructuredPlan(input: {
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
}): Promise<StructuredPlanArtifact> {
  const targetsArtifact = parseTargetsManifest(input.targetsBytes);
  const snapshotsArtifact = parseSnapshotsManifest(input.snapshotsBytes);
  const targets = targetsArtifact.value;
  const snapshots = snapshotsArtifact.value;
  if (snapshots.targets_sha256 !== targetsArtifact.sha256) {
    throw new AgentIdentityValidationError('snapshots.json targets digest does not match targets.json');
  }

  const snapshotsByProject = new Map(snapshots.projects.map(snapshot => [snapshot.project_name, snapshot]));
  const projects: StructuredProjectPlan[] = [];

  for (const target of targets.projects) {
    const snapshot = snapshotsByProject.get(target.project_name);
    if (!snapshot) throw new AgentIdentityValidationError(`Missing snapshot for ${target.project_name}`);
    validateProjectSnapshotAgainstTarget(snapshot, target);
    assertPinnedSnapshotFile(
      snapshot.snapshot_path,
      snapshot.snapshot_sha256,
      `snapshot for ${target.project_name}`,
    );

    const connection = openExistingDatabaseReadOnlyForVerification({
      path: snapshot.snapshot_path,
      kind: 'project',
    });
    try {
      const inspection = inspectOpenDatabaseForExactSnapshot(connection, {
        sourceAgentId: AGENT_IDENTITY_SOURCE,
        expectedProjectUuid: target.project_uuid,
        expectedSchemaVersion: target.expected_schema_version,
      });
      if (
        inspection.identityCounts?.exact !== target.expected_source_count ||
        inspection.identityCounts.caseInsensitive !== target.expected_source_count
      ) {
        throw new AgentIdentityValidationError(`verified source count mismatch for ${target.project_name}`);
      }
      const targetExact = countExactAgent(connection.db, AGENT_IDENTITY_TARGET);
      const targetNoCase = countNoCaseAgent(connection.db, AGENT_IDENTITY_TARGET);
      if (
        targetExact !== target.expected_preexisting_target_count ||
        targetNoCase !== target.expected_preexisting_target_count
      ) {
        throw new AgentIdentityValidationError(`target baseline mismatch for ${target.project_name}`);
      }
      assertSnapshotGuards(connection, target);
      const rows = loadSourcePreimages(connection);
      if (rows.length !== target.expected_source_count) {
        throw new AgentIdentityValidationError(`preimage row count mismatch for ${target.project_name}`);
      }
      projects.push({
        project_name: target.project_name,
        project_root: target.project_root,
        db_path: target.db_path,
        project_uuid: target.project_uuid,
        expected_schema_version: target.expected_schema_version,
        expected_source_count: target.expected_source_count,
        expected_source_case_insensitive_count: target.expected_source_count,
        expected_preexisting_target_count: target.expected_preexisting_target_count,
        protected_exact_agent_ids: sortCountRecord(target.protected_exact_agent_ids),
        must_be_absent_agent_ids: sortCountRecord(target.must_be_absent_agent_ids),
        snapshot_path: snapshot.snapshot_path,
        snapshot_sha256: snapshot.snapshot_sha256,
        rows,
        expected_agent_task_affinity: computeExpectedAgentTaskAffinity(connection),
        raw_provenance: computeRawProvenanceProjections(connection),
      });
    } finally {
      closeExactSnapshotConnection(connection);
    }
  }

  if (snapshots.federation.source_path !== targets.federation_db_path) {
    throw new AgentIdentityValidationError('federation snapshot source does not match targets.json');
  }
  assertPinnedSnapshotFile(
    snapshots.federation.snapshot_path,
    snapshots.federation.snapshot_sha256,
    'federation snapshot',
  );
  const federationConnection = openExistingDatabaseReadOnlyForVerification({
    path: snapshots.federation.snapshot_path,
    kind: 'federation',
  });
  try {
    const inspection = inspectOpenDatabaseForExactSnapshot(federationConnection, {
      expectedSchemaVersion: snapshots.federation.schema_version,
    });
    if (inspection.schemaVersion !== snapshots.federation.schema_version) {
      throw new AgentIdentityValidationError('federation schema version mismatch');
    }
  } finally {
    closeExactSnapshotConnection(federationConnection);
  }

  const plan = normalizeStructuredPlan({
    format_version: AGENT_IDENTITY_PLAN_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    targets_sha256: targetsArtifact.sha256,
    snapshots_sha256: snapshotsArtifact.sha256,
    representative_rehearsal_project: AGENT_IDENTITY_REPRESENTATIVE,
    federation_snapshot: { ...snapshots.federation },
    projects,
  });
  const bytes = serializeStructuredPlan(plan);
  return { plan, bytes, sha256: sha256ExactBytes(bytes) };
}

function findProject(plan: StructuredPlan, projectName: string): StructuredProjectPlan {
  const project = plan.projects.find(candidate => candidate.project_name === projectName);
  if (!project) throw new AgentIdentityValidationError(`Project is not in the structured plan: ${projectName}`);
  return project;
}

async function validatePlanAuthority(input: AuthorityArtifacts): Promise<StructuredPlan> {
  const planArtifact = parseStructuredPlan(input.planBytes);
  const plan = planArtifact.value;
  if (planArtifact.sha256 !== input.approvedPlanSha256) {
    throw new AgentIdentityValidationError('approved plan digest does not match plan bytes');
  }
  const targets = parseTargetsManifest(input.targetsBytes);
  const snapshots = parseSnapshotsManifest(input.snapshotsBytes);
  if (targets.sha256 !== plan.targets_sha256) {
    throw new AgentIdentityValidationError('targets.json digest does not match plan');
  }
  if (snapshots.sha256 !== plan.snapshots_sha256) {
    throw new AgentIdentityValidationError('snapshots.json digest does not match plan');
  }
  if (snapshots.value.targets_sha256 !== targets.sha256) {
    throw new AgentIdentityValidationError('snapshots.json does not bind the supplied targets.json');
  }

  for (const project of plan.projects) {
    const target = targets.value.projects.find(candidate => candidate.project_name === project.project_name);
    const snapshot = snapshots.value.projects.find(candidate => candidate.project_name === project.project_name);
    if (!target || !snapshot) throw new AgentIdentityValidationError(`Authority artifact missing ${project.project_name}`);
    validateProjectSnapshotAgainstTarget(snapshot, target);
    if (
      project.project_root !== target.project_root ||
      project.project_uuid !== target.project_uuid ||
      project.db_path !== target.db_path ||
      project.expected_schema_version !== target.expected_schema_version ||
      project.expected_source_count !== target.expected_source_count ||
      project.expected_source_case_insensitive_count !== target.expected_source_count ||
      project.expected_preexisting_target_count !== target.expected_preexisting_target_count ||
      JSON.stringify(project.protected_exact_agent_ids) !== JSON.stringify(sortCountRecord(target.protected_exact_agent_ids)) ||
      JSON.stringify(project.must_be_absent_agent_ids) !== JSON.stringify(sortCountRecord(target.must_be_absent_agent_ids)) ||
      project.snapshot_path !== snapshot.snapshot_path ||
      project.snapshot_sha256 !== snapshot.snapshot_sha256
    ) {
      throw new AgentIdentityValidationError(`Plan authority fields mismatch for ${project.project_name}`);
    }
    assertPinnedSnapshotFile(
      snapshot.snapshot_path,
      snapshot.snapshot_sha256,
      `snapshot for ${project.project_name}`,
    );
  }
  if (
    snapshots.value.federation.source_path !== targets.value.federation_db_path ||
    plan.federation_snapshot.source_path !== snapshots.value.federation.source_path ||
    plan.federation_snapshot.snapshot_path !== snapshots.value.federation.snapshot_path ||
    plan.federation_snapshot.snapshot_sha256 !== snapshots.value.federation.snapshot_sha256 ||
    plan.federation_snapshot.schema_version !== snapshots.value.federation.schema_version
  ) {
    throw new AgentIdentityValidationError('Federation snapshot authority mismatch');
  }
  assertPinnedSnapshotFile(
    snapshots.value.federation.snapshot_path,
    snapshots.value.federation.snapshot_sha256,
    'federation snapshot',
  );
  return plan;
}

function validateLiveProjectConnection(
  connection: ExactSnapshotConnection,
  project: StructuredProjectPlan,
): void {
  if (connection.path !== resolve(project.db_path)) {
    throw new AgentIdentityValidationError(
      `Database path mismatch for ${project.project_name}: expected ${project.db_path}, opened ${connection.path}`,
    );
  }
  inspectOpenDatabaseForExactSnapshot(connection, {
    sourceAgentId: AGENT_IDENTITY_SOURCE,
    expectedProjectUuid: project.project_uuid,
    expectedSchemaVersion: project.expected_schema_version,
  });
}

function assertAppliedRowsPreserveOtherFields(
  connection: ExactSnapshotConnection,
  project: StructuredProjectPlan,
): string[] {
  const rows = loadPlannedRows(connection.db, project.rows.map(row => row.id));
  const expectedById = new Map(project.rows.map(row => [row.id, row]));
  const violations: string[] = [];
  for (const row of rows) {
    const expected = expectedById.get(row.id);
    if (!expected) {
      violations.push(`unexpected planned-row result ${row.id}`);
      continue;
    }
    if (row.agent_id !== AGENT_IDENTITY_TARGET) violations.push(`row ${row.id} is not target-applied`);
    for (const field of SESSION_AGENTS_NON_IDENTITY_FIELDS) {
      if (row[field] !== expected[field]) violations.push(`row ${row.id} drifted field ${field}`);
    }
  }
  if (rows.length !== project.rows.length) violations.push('one or more planned rows are missing');
  return violations;
}

function applyProjectIdentityTransaction(project: StructuredProjectPlan): ApplyTransactionResult {
  const connection = openExistingDatabaseForExactSnapshot({ path: project.db_path, kind: 'project' });
  let inTransaction = false;
  try {
    connection.db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    validateLiveProjectConnection(connection, project);
    const before = classifyProjectState(connection, project);
    if (before.state === 'CONFLICT') {
      connection.db.exec('ROLLBACK');
      inTransaction = false;
      return { beforeState: 'CONFLICT', afterState: 'CONFLICT', databaseChanges: 0 };
    }
    if (before.state === 'APPLIED') {
      connection.db.exec('COMMIT');
      inTransaction = false;
      return { beforeState: 'APPLIED', afterState: 'APPLIED', databaseChanges: 0 };
    }

    const ids = project.rows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const statement = connection.db.prepare(
      `UPDATE session_agents
          SET agent_id = ?
        WHERE agent_id = ? COLLATE BINARY
          AND id IN (${placeholders})`,
    );
    let changes: number;
    try {
      changes = statement.run(AGENT_IDENTITY_TARGET, AGENT_IDENTITY_SOURCE, ...ids).changes;
    } finally {
      statement.finalize();
    }
    if (changes !== project.expected_source_count) {
      throw new AgentIdentityConflictError(
        `Expected ${project.expected_source_count} row changes for ${project.project_name}, got ${changes}`,
      );
    }
    const after = classifyProjectState(connection, project);
    if (after.state !== 'APPLIED') {
      throw new AgentIdentityConflictError(`Post-apply state is ${after.state}: ${after.reasons.join('; ')}`);
    }
    const fieldViolations = assertAppliedRowsPreserveOtherFields(connection, project);
    if (fieldViolations.length > 0) {
      throw new AgentIdentityConflictError(`Post-apply preimage violation: ${fieldViolations.join('; ')}`);
    }
    connection.db.exec('COMMIT');
    inTransaction = false;
    return { beforeState: 'PENDING', afterState: 'APPLIED', databaseChanges: changes };
  } catch (error) {
    if (inTransaction) {
      try { connection.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    }
    throw error;
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function classifyRollbackState(
  connection: ExactSnapshotConnection,
  project: StructuredProjectPlan,
): RollbackClassification {
  const sourceExactCount = countExactAgent(connection.db, AGENT_IDENTITY_SOURCE);
  const sourceCaseInsensitiveCount = countNoCaseAgent(connection.db, AGENT_IDENTITY_SOURCE);
  const targetExactCount = countExactAgent(connection.db, AGENT_IDENTITY_TARGET);
  const targetCaseInsensitiveCount = countNoCaseAgent(connection.db, AGENT_IDENTITY_TARGET);
  const rows = loadPlannedRows(connection.db, project.rows.map(row => row.id));
  const reasons = readGuardReasons(connection.db, project);
  if (sourceExactCount !== sourceCaseInsensitiveCount) reasons.push('source identity has case variants');
  if (targetExactCount !== targetCaseInsensitiveCount) reasons.push('target identity has case variants');
  if (rows.length !== project.rows.length) reasons.push('one or more planned rows are missing');
  const expectedById = new Map(project.rows.map(row => [row.id, row]));
  const allTarget = rows.length === project.rows.length && rows.every(row => row.agent_id === AGENT_IDENTITY_TARGET);
  const allSource = rows.length === project.rows.length && rows.every(row => row.agent_id === AGENT_IDENTITY_SOURCE);
  const sourcePreimage = allSource && rows.every(row => {
    const expected = expectedById.get(row.id);
    return expected !== undefined && fieldEquals(row, expected, SESSION_AGENTS_PREIMAGE_FIELDS);
  });
  const targetCounts =
    sourceExactCount === 0 && sourceCaseInsensitiveCount === 0 &&
    targetExactCount - project.expected_source_count === project.expected_preexisting_target_count;
  const sourceCounts =
    sourceExactCount === project.expected_source_count &&
    sourceCaseInsensitiveCount === project.expected_source_case_insensitive_count &&
    targetExactCount === project.expected_preexisting_target_count;

  let state: RollbackIdentityState = 'CONFLICT';
  if (reasons.length === 0 && allTarget && targetCounts) state = 'TARGET_APPLIED';
  else if (reasons.length === 0 && sourcePreimage && sourceCounts) state = 'SOURCE_PREIMAGE';
  else if (reasons.length === 0 && allSource && sourceCounts) state = 'SOURCE_DRIFTED';
  else reasons.push('rollback state is mixed, missing, another identity, or violates baseline formulas');
  return {
    state,
    sourceExactCount,
    sourceCaseInsensitiveCount,
    targetExactCount,
    targetCaseInsensitiveCount,
    reasons: [...new Set(reasons)],
  };
}

function rollbackProjectIdentityTransaction(project: StructuredProjectPlan): RollbackTransactionResult {
  const connection = openExistingDatabaseForExactSnapshot({ path: project.db_path, kind: 'project' });
  let inTransaction = false;
  try {
    connection.db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    validateLiveProjectConnection(connection, project);
    const before = classifyRollbackState(connection, project);
    if (before.state === 'CONFLICT') {
      connection.db.exec('ROLLBACK');
      inTransaction = false;
      return {
        beforeState: 'CONFLICT',
        afterState: 'CONFLICT',
        databaseChanges: 0,
        reapplyEligible: false,
      };
    }
    if (before.state === 'SOURCE_PREIMAGE' || before.state === 'SOURCE_DRIFTED') {
      connection.db.exec('COMMIT');
      inTransaction = false;
      return {
        beforeState: before.state,
        afterState: before.state,
        databaseChanges: 0,
        reapplyEligible: before.state === 'SOURCE_PREIMAGE',
      };
    }

    const ids = project.rows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const statement = connection.db.prepare(
      `UPDATE session_agents
          SET agent_id = ?
        WHERE agent_id = ? COLLATE BINARY
          AND id IN (${placeholders})`,
    );
    let changes: number;
    try {
      changes = statement.run(AGENT_IDENTITY_SOURCE, AGENT_IDENTITY_TARGET, ...ids).changes;
    } finally {
      statement.finalize();
    }
    if (changes !== project.expected_source_count) {
      throw new AgentIdentityConflictError(
        `Expected ${project.expected_source_count} rollback changes, got ${changes}`,
      );
    }
    const after = classifyRollbackState(connection, project);
    if (after.state !== 'SOURCE_PREIMAGE' && after.state !== 'SOURCE_DRIFTED') {
      throw new AgentIdentityConflictError(`Post-rollback state is ${after.state}: ${after.reasons.join('; ')}`);
    }
    connection.db.exec('COMMIT');
    inTransaction = false;
    return {
      beforeState: 'TARGET_APPLIED',
      afterState: after.state,
      databaseChanges: changes,
      reapplyEligible: after.state === 'SOURCE_PREIMAGE',
    };
  } catch (error) {
    if (inTransaction) {
      try { connection.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    }
    throw error;
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function validateResultDirectory(directory: string): string {
  if (!isAbsolute(directory)) throw new AgentIdentityValidationError('Result directory must be absolute');
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new AgentIdentityValidationError('Result directory must be an existing real directory');
  }
  const real = realpathSync.native(directory);
  if (real !== resolve(directory)) {
    throw new AgentIdentityValidationError('Result directory must be provided by exact realpath');
  }
  return real;
}

function writeImmutableAttemptResult(
  directory: string,
  result: StructuredAttemptResult,
): string {
  const parsed = StructuredAttemptResultSchema.parse(result);
  const realDirectory = validateResultDirectory(directory);
  const finalPath = join(realDirectory, `${parsed.project_name}-${parsed.attempt_id}.json`);
  if (existsSync(finalPath)) throw new AgentIdentityValidationError(`Attempt result already exists: ${finalPath}`);
  const tempPath = join(realDirectory, `.${parsed.project_name}-${parsed.attempt_id}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx');
    writeFileSync(fd, serializeDeterministicJson(parsed));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (existsSync(finalPath)) throw new AgentIdentityValidationError(`Attempt result already exists: ${finalPath}`);
    renameSync(tempPath, finalPath);
    return finalPath;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve original failure */ }
    }
    try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch { /* preserve original failure */ }
    throw error;
  }
}

interface LifecycleEvidence {
  result: StructuredAttemptResult;
  path: string;
}

function readValidAttemptEvidence(
  directory: string,
  project: StructuredProjectPlan,
  planSha256: string,
): LifecycleEvidence[] {
  const realDirectory = validateResultDirectory(directory);
  const results: LifecycleEvidence[] = [];
  for (const name of readdirSync(realDirectory)) {
    if (!name.startsWith(`${project.project_name}-`) || !name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(readFileSync(join(realDirectory, name), 'utf-8')) as unknown;
      const parsed = StructuredAttemptResultSchema.parse(raw);
      if (
        parsed.project_name === project.project_name &&
        parsed.project_uuid === project.project_uuid &&
        parsed.plan_sha256 === planSha256 &&
        parsed.snapshot_sha256 === project.snapshot_sha256
      ) {
        results.push({ result: parsed, path: join(realDirectory, name) });
      }
    } catch {
      // Malformed evidence remains untouched and never overrides database truth.
    }
  }
  return results;
}

function readLifecycleEvidence(
  applyDirectory: string,
  rollbackDirectory: string,
  project: StructuredProjectPlan,
  planSha256: string,
): LifecycleEvidence[] {
  return [
    ...readValidAttemptEvidence(applyDirectory, project, planSha256),
    ...readValidAttemptEvidence(rollbackDirectory, project, planSha256),
  ].sort((a, b) =>
    compareText(a.result.recorded_at, b.result.recorded_at) ||
    compareText(a.result.attempt_id, b.result.attempt_id)
  );
}

function hasCurrentApplyEvidence(
  applyDirectory: string,
  rollbackDirectory: string,
  project: StructuredProjectPlan,
  planSha256: string,
): boolean {
  const latest = readLifecycleEvidence(
    applyDirectory,
    rollbackDirectory,
    project,
    planSha256,
  ).at(-1);
  return latest?.result.operation === 'apply';
}

function newAttemptId(): string {
  return `${Date.now()}-${process.pid}-${randomUUID()}`;
}

interface NewAttemptResultInput {
  operation: 'apply' | 'rollback';
  outcome: 'APPLIED' | 'ALREADY_APPLIED' | 'RECOVERED_COMMIT' | 'ROLLED_BACK' | 'ALREADY_ROLLED_BACK';
  project_name: string;
  project_uuid: string;
  plan_sha256: string;
  snapshot_sha256: string;
  before_state: string;
  after_state: string;
  database_changes: number;
  reapply_eligible: boolean;
}

function createAttemptResult(input: NewAttemptResultInput): StructuredAttemptResult {
  return StructuredAttemptResultSchema.parse({
    format_version: AGENT_IDENTITY_RESULT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    attempt_id: newAttemptId(),
    recorded_at: new Date().toISOString(),
    ...input,
  });
}

export async function applyProjectIdentity(options: ApplyProjectIdentityOptions): Promise<RecordedAttempt> {
  const plan = await validatePlanAuthority(options);
  const project = findProject(plan, options.projectName);
  const transaction = applyProjectIdentityTransaction(project);
  if (transaction.beforeState === 'CONFLICT') {
    throw new AgentIdentityConflictError(`Project ${project.project_name} is in CONFLICT state`);
  }
  let outcome: StructuredAttemptResult['outcome'];
  if (transaction.beforeState === 'PENDING') outcome = 'APPLIED';
  else {
    outcome = hasCurrentApplyEvidence(
      options.resultDirectory,
      options.rollbackResultDirectory,
      project,
      options.approvedPlanSha256,
    ) ? 'ALREADY_APPLIED' : 'RECOVERED_COMMIT';
  }
  const result = createAttemptResult({
    operation: 'apply',
    outcome,
    project_name: project.project_name,
    project_uuid: project.project_uuid,
    plan_sha256: options.approvedPlanSha256,
    snapshot_sha256: project.snapshot_sha256,
    before_state: transaction.beforeState,
    after_state: transaction.afterState,
    database_changes: transaction.databaseChanges,
    reapply_eligible: false,
  });
  const path = writeImmutableAttemptResult(options.resultDirectory, result);
  return { result, path };
}

export async function rollbackProjectIdentity(options: RollbackProjectIdentityOptions): Promise<RecordedAttempt> {
  const plan = await validatePlanAuthority(options);
  const project = findProject(plan, options.projectName);
  const transaction = rollbackProjectIdentityTransaction(project);
  if (transaction.beforeState === 'CONFLICT') {
    throw new AgentIdentityConflictError(`Project ${project.project_name} is in rollback CONFLICT state`);
  }
  const outcome: StructuredAttemptResult['outcome'] = transaction.databaseChanges > 0
    ? 'ROLLED_BACK'
    : 'ALREADY_ROLLED_BACK';
  const result = createAttemptResult({
    operation: 'rollback',
    outcome,
    project_name: project.project_name,
    project_uuid: project.project_uuid,
    plan_sha256: options.approvedPlanSha256,
    snapshot_sha256: project.snapshot_sha256,
    before_state: transaction.beforeState,
    after_state: transaction.afterState,
    database_changes: transaction.databaseChanges,
    reapply_eligible: transaction.reapplyEligible,
  });
  const path = writeImmutableAttemptResult(options.resultDirectory, result);
  return { result, path };
}

function queryActualAffinity(connection: ExactSnapshotConnection): AgentTaskAffinityProjection[] {
  return queryAll<AgentTaskAffinityProjection>(
    connection.db,
    `SELECT agent_id, task_type, task_count, high_quality_count, quality_ratio, last_performed
       FROM agent_task_affinity
      WHERE agent_id = ? COLLATE BINARY
      ORDER BY task_type`,
    AGENT_IDENTITY_TARGET,
  ).map(row => AgentTaskAffinityProjectionSchema.parse(row));
}

export async function verifyStructuredProject(
  options: AuthorityArtifacts & {
    projectName: string;
    resultDirectory: string;
    rollbackResultDirectory: string;
  },
): Promise<StructuredVerificationResult> {
  const plan = await validatePlanAuthority(options);
  const project = findProject(plan, options.projectName);
  const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
  try {
    validateLiveProjectConnection(connection, project);
    const classification = classifyProjectState(connection, project);
    const violations = [...classification.reasons];
    if (classification.state !== 'APPLIED') violations.push(`identity state is ${classification.state}, expected APPLIED`);
    violations.push(...assertAppliedRowsPreserveOtherFields(connection, project));

    const affinity = queryActualAffinity(connection);
    if (JSON.stringify(affinity) !== JSON.stringify(project.expected_agent_task_affinity)) {
      violations.push('agent_task_affinity target projection mismatch');
    }
    const sourceAffinityCount = queryGet<{ cnt: number }>(
      connection.db,
      'SELECT COUNT(*) AS cnt FROM agent_task_affinity WHERE agent_id = ? COLLATE NOCASE',
      AGENT_IDENTITY_SOURCE,
    )?.cnt ?? 0;
    if (sourceAffinityCount !== 0) violations.push('source agent_task_affinity groups remain');

    const rawProvenance = computeRawProvenanceProjections(connection);
    if (JSON.stringify(rawProvenance) !== JSON.stringify(project.raw_provenance)) {
      violations.push('raw provenance projection changed');
    }
    if (!hasCurrentApplyEvidence(
      options.resultDirectory,
      options.rollbackResultDirectory,
      project,
      options.approvedPlanSha256,
    )) {
      violations.push('no current immutable apply result evidence after the latest rollback result');
    }
    return {
      passed: violations.length === 0,
      projectName: project.project_name,
      identityState: classification.state,
      violations: [...new Set(violations)],
      classification,
      affinity,
      rawProvenance,
    };
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

// ---------------------------------------------------------------------------
// Phase 2C/3 semantic authority and read-only verification contracts
// ---------------------------------------------------------------------------

export const AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION = 1;
export const AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION = 1;
export const AGENT_IDENTITY_REHEARSAL_REPORT_FORMAT_VERSION = 1;

export const SEMANTIC_DISPOSITION_ORDER = [
  'UPDATE',
  'SUPERSEDE',
  'BOOTSTRAP',
  'NO_ACTION',
] as const;

export const FULL_STAGE_DOCUMENT_EVIDENCE_KEYS = [
  'semantic_markdown',
  'agent_state_current_guidance',
  'project_state_current_summary',
  'sams_project_status',
  'installation_documentation',
  'initial_migration_documentation',
  'canonical_specification',
  'specification_changelog',
] as const;

export const FullStageDocumentEvidenceSchema = z.object({
  format_version: z.literal(1),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  semantic_plan_sha256: hashSchema,
  evidence: z.array(z.object({
    key: z.enum(FULL_STAGE_DOCUMENT_EVIDENCE_KEYS),
    path: absolutePathSchema,
    sha256: hashSchema,
    status: z.literal('PASS'),
  }).strict()).length(FULL_STAGE_DOCUMENT_EVIDENCE_KEYS.length),
}).strict();

export type FullStageDocumentEvidence = z.infer<typeof FullStageDocumentEvidenceSchema>;

export interface FullStageDocumentAuthority {
  runDir: string;
  stateModelRoot: string;
  semanticPlanMarkdownBytes: Uint8Array;
}

// TODO(CP-061/F-01): Replace this provisional markdown-oriented evidence map
// with the SAMS current-summary + frozen-markdown documentary contract after
// the shared-surface handoff. Do not treat this self-attested hook as the final
// production documentary verifier.
function expectedFullStageDocumentPaths(authority: FullStageDocumentAuthority): Record<typeof FULL_STAGE_DOCUMENT_EVIDENCE_KEYS[number], string> {
  return {
    semantic_markdown: resolve(authority.runDir, 'semantic-plan.md'),
    agent_state_current_guidance: resolve(authority.stateModelRoot, 'agent-state.md'),
    project_state_current_summary: resolve(authority.stateModelRoot, 'project-state.md'),
    sams_project_status: resolve(authority.stateModelRoot, 'project-state.md'),
    installation_documentation: resolve(authority.stateModelRoot, 'sams-opencode-config', 'installation.md'),
    initial_migration_documentation: resolve(authority.stateModelRoot, 'sams-opencode-config', 'initial-migration.md'),
    canonical_specification: resolve(authority.stateModelRoot, 'Artifacts_Agents', 'SPEC-SAMS.md'),
    specification_changelog: resolve(authority.stateModelRoot, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'),
  };
}

export function verifyFullStageDocumentEvidence(
  input: FullStageDocumentEvidence,
  authority: FullStageDocumentAuthority,
): string[] {
  const evidence = FullStageDocumentEvidenceSchema.parse(input);
  const violations: string[] = [];
  const keys = evidence.evidence.map(item => item.key);
  const expectedPaths = expectedFullStageDocumentPaths(authority);
  if (new Set(keys).size !== keys.length) violations.push('document evidence contains duplicate keys');
  for (const required of FULL_STAGE_DOCUMENT_EVIDENCE_KEYS) {
    if (!keys.includes(required)) violations.push(`document evidence missing ${required}`);
  }
  for (const item of evidence.evidence) {
    try {
      const real = validateExistingRegularFileRealpath(item.path);
      if (comparablePath(real) !== comparablePath(expectedPaths[item.key])) {
        violations.push(`${item.key} does not use its canonical approved path`);
      }
      if (sha256ExactFile(real) !== item.sha256) violations.push(`${item.key} digest mismatch`);
      if (
        item.key === 'semantic_markdown' &&
        !Buffer.from(readFileSync(real)).equals(Buffer.from(authority.semanticPlanMarkdownBytes))
      ) {
        violations.push('semantic_markdown differs from deterministic semantic-plan rendering');
      }
    } catch (error) {
      violations.push(`${item.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return violations;
}

const semanticCandidateClassSchema = z.enum([
  'session_performance',
  'active_profile',
  'invalidated_opencode',
  'opencode_profile',
  'agentic_design',
  'partner_gpt',
]);

const semanticBarrierSchema = z.object({
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_uuid: z.string().uuid(),
  db_path: absolutePathSchema,
  state_entries_max_id: z.number().int().nonnegative(),
  state_history_max_id: z.number().int().nonnegative(),
  write_audit_log_max_id: z.number().int().nonnegative(),
  state_lineage_max_id: z.number().int().nonnegative(),
  project_entry_sequence: z.number().int().nonnegative(),
}).strict();

const semanticEntryExpectationSchema = z.object({
  entry_id: z.string().min(1),
  version: z.number().int().positive(),
  type: z.string().min(1),
  section: z.string().nullable(),
  title: z.string().nullable(),
  content: z.string(),
  content_hash: hashSchema,
  normalized_content_hash: hashSchema,
  invalid_at: z.string().nullable(),
  epistemic_status: z.string().min(1),
  subject_type: z.string().nullable(),
  subject_id: z.string().nullable(),
  tags: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  injection_priority: z.enum(['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE']),
  foundational: z.boolean(),
  metadata_json: z.string().nullable(),
  supersedes_entry_id: z.string().nullable(),
  actor_type: z.string().min(1),
  actor_id: z.string().nullable(),
  executor_session_id: z.string().nullable(),
  director_session_id: z.string().nullable(),
}).strict();

const semanticEntryTemplateSchema = z.object({
  version: z.number().int().positive(),
  type: z.string().min(1),
  section: z.string().nullable(),
  title: z.string().nullable(),
  content: z.string(),
  content_hash: hashSchema,
  normalized_content_hash: hashSchema,
  epistemic_status: z.string().min(1),
  subject_type: z.string().nullable(),
  subject_id: z.string().nullable(),
  tags: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  injection_priority: z.enum(['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE']),
  foundational: z.boolean(),
  metadata_json: z.string().nullable(),
  actor_type: z.literal('agent'),
  actor_id: z.string().min(1),
  director_session_id: z.string().min(1),
  supersedes_entry_id: z.string().nullable(),
}).strict();

const semanticActionBase = {
  action_id: z.string().regex(/^[a-z0-9][a-z0-9._:-]*$/u),
  candidate_class: semanticCandidateClassSchema,
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_uuid: z.string().uuid(),
  db_path: absolutePathSchema,
  candidate_key: z.string().min(1),
  reason: z.string().min(1),
  evidence_basis: z.array(z.string().min(1)).min(1),
} as const;

const semanticUpdateActionSchema = z.object({
  ...semanticActionBase,
  disposition: z.literal('UPDATE'),
  expected_before: semanticEntryExpectationSchema,
  expected_after: semanticEntryExpectationSchema,
  history_min_rows: z.literal(2),
  audit_min_rows: z.literal(1),
}).strict();

const semanticSupersedeActionSchema = z.object({
  ...semanticActionBase,
  disposition: z.literal('SUPERSEDE'),
  expected_before: semanticEntryExpectationSchema,
  approved_predecessor_after: z.object({
    confidence: z.number().min(0).max(1),
    epistemic_status: z.literal('superseded'),
    injection_priority: z.literal('ARCHIVE'),
  }).strict(),
  inherited_tags: z.array(z.string()),
  expected_successor_entry_id: z.string().min(1),
  approved_successor: semanticEntryTemplateSchema,
  follow_up: z.object({
    tags: z.array(z.string()),
    last_synthesized_at: z.string().datetime({ offset: true }),
    injection_priority: z.literal('ALWAYS_LOADED'),
    foundational: z.literal(true),
    metadata_json: z.string().nullable(),
  }).strict(),
  recovery: z.literal('REUSE_SUCCESSOR_NEVER_RESUPERSEDE'),
  history_min_rows: z.literal(3),
  audit_min_rows: z.literal(3),
}).strict();

const semanticAbsenceGuardSchema = z.object({
  type: z.string().min(1),
  section: z.string().nullable(),
  subject_type: z.string().nullable(),
  subject_id: z.string().nullable(),
  expected_before_count: z.literal(0),
}).strict();

const semanticBootstrapActionSchema = z.object({
  ...semanticActionBase,
  disposition: z.literal('BOOTSTRAP'),
  expected_before: z.null(),
  absence_guard: semanticAbsenceGuardSchema,
  approved_entry: semanticEntryTemplateSchema,
  skip_audn: z.literal(true),
  evidence_gate: z.object({
    status: z.literal('approved'),
    basis: z.array(z.string().min(1)).min(1),
  }).strict(),
  history_min_rows: z.literal(1),
  audit_min_rows: z.literal(1),
}).strict();

const semanticNoActionSchema = z.object({
  ...semanticActionBase,
  disposition: z.literal('NO_ACTION'),
  expected_before: semanticEntryExpectationSchema.nullable(),
  absence_entry_id: z.string().nullable(),
  absence_guard: semanticAbsenceGuardSchema.nullable(),
}).strict().superRefine((value, context) => {
  const hasExpected = value.expected_before !== null;
  const hasAbsenceEntry = value.absence_entry_id !== null;
  const hasAbsenceGuard = value.absence_guard !== null;
  if (hasExpected === hasAbsenceEntry || hasExpected === hasAbsenceGuard || hasAbsenceEntry !== hasAbsenceGuard) {
    context.addIssue({
      code: 'custom',
      message: 'NO_ACTION requires either expected_before or both absence_entry_id and absence_guard',
    });
  }
});

export const SemanticActionSchema = z.discriminatedUnion('disposition', [
  semanticUpdateActionSchema,
  semanticSupersedeActionSchema,
  semanticBootstrapActionSchema,
  semanticNoActionSchema,
]);

export const SemanticPlanSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  source_agent_id: z.literal(AGENT_IDENTITY_SOURCE),
  target_agent_id: z.literal(AGENT_IDENTITY_TARGET),
  director_attribution: z.object({
    on_behalf_of_session_id: z.string().min(1),
    on_behalf_of_actor_type: z.literal('principal-partner'),
    on_behalf_of_actor_id: z.string().min(1),
  }).strict(),
  executor_authority: z.object({
    executor_agent_id: z.literal('state-manager'),
    expected_audit_actor_type: z.literal('agent'),
    expected_audit_actor_id: z.string().min(1),
    expected_audit_session_id: z.string().min(1),
    expected_reason_prefix: z.string().min(1),
  }).strict(),
  semantic_barriers: z.array(semanticBarrierSchema).length(4),
  actions: z.array(SemanticActionSchema).length(32),
  completeness: z.object({
    session_performance_action_ids: z.array(z.string().min(1)).length(22),
    active_profile_action_ids: z.array(z.string().min(1)).length(2),
    invalidated_opencode_no_action_ids: z.array(z.string().min(1)).length(2),
    opencode_profile_action_id: z.string().min(1),
    agentic_design_action_id: z.string().min(1),
    partner_gpt_action_ids: z.array(z.string().min(1)).length(4),
  }).strict(),
  approval_request: z.object({
    decision_ref: z.literal('CP-060 semantic-plan exact digest approval'),
    requires_external_digest_approval: z.literal(true),
  }).strict(),
}).strict();

export type SemanticEntryExpectation = z.infer<typeof semanticEntryExpectationSchema>;
export type SemanticEntryTemplate = z.infer<typeof semanticEntryTemplateSchema>;
export type SemanticAction = z.infer<typeof SemanticActionSchema>;
export type SemanticPlan = z.infer<typeof SemanticPlanSchema>;

const semanticObservedResultBase = {
  action_id: z.string().min(1),
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  before: semanticEntryExpectationSchema.nullable(),
  history_ids: z.array(z.number().int().positive()),
  audit_ids: z.array(z.number().int().positive()),
} as const;

const semanticUpdateResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('UPDATE'),
  status: z.literal('COMPLETE'),
  tool_action: z.literal('sams_update'),
  after: semanticEntryExpectationSchema,
}).strict();

const semanticSupersedeResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('SUPERSEDE'),
  status: z.enum(['COMPLETE', 'SUPERSEDED_METADATA_INCOMPLETE', 'RECOVERED']),
  tool_action: z.literal('sams_supersede+sams_update'),
  successor_entry_id: z.string().min(1),
  predecessor_after: semanticEntryExpectationSchema,
  successor_after: semanticEntryExpectationSchema,
  lineage: z.object({
    id: z.number().int().positive(),
    predecessor_entry_id: z.string().min(1),
    successor_entry_id: z.string().min(1),
    exists: z.boolean(),
  }).strict(),
  follow_up_complete: z.boolean(),
}).strict();

const semanticBootstrapResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('BOOTSTRAP'),
  status: z.literal('COMPLETE'),
  tool_action: z.literal('sams_write'),
  created_entry_id: z.string().min(1),
  after: semanticEntryExpectationSchema,
}).strict();

const semanticNoActionResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('NO_ACTION'),
  status: z.literal('CONFIRMED'),
  tool_action: z.literal('none'),
  after: semanticEntryExpectationSchema.nullable(),
}).strict();

export const SemanticActionResultSchema = z.discriminatedUnion('disposition', [
  semanticUpdateResultSchema,
  semanticSupersedeResultSchema,
  semanticBootstrapResultSchema,
  semanticNoActionResultSchema,
]);

export const SemanticResultsSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  semantic_plan_sha256: hashSchema,
  generated_at: z.string().datetime({ offset: true }),
  executor_session_id: z.string().min(1),
  director_attribution: z.object({
    on_behalf_of_session_id: z.string().min(1),
    on_behalf_of_actor_type: z.literal('principal-partner'),
    on_behalf_of_actor_id: z.string().min(1),
  }).strict(),
  barrier_after: z.array(semanticBarrierSchema).length(4),
  results: z.array(SemanticActionResultSchema).min(27),
}).strict();

export type SemanticActionResult = z.infer<typeof SemanticActionResultSchema>;
export type SemanticResults = z.infer<typeof SemanticResultsSchema>;

export interface SemanticPlanArtifact {
  plan: SemanticPlan;
  bytes: Uint8Array;
  sha256: string;
  markdownBytes: Uint8Array;
}

export interface SemanticVerificationResult {
  passed: boolean;
  semanticPlanSha256: string;
  violations: string[];
  recoveryRequiredActionIds: string[];
}

function validateEntryHash(entry: { content: string; content_hash: string; normalized_content_hash: string }, label: string): void {
  const computed = computeContentHash(entry.content);
  if (entry.content_hash !== computed || entry.normalized_content_hash !== computed) {
    throw new AgentIdentityValidationError(`${label} content hashes do not match SAMS normalization`);
  }
}

function dispositionRank(disposition: SemanticAction['disposition']): number {
  return SEMANTIC_DISPOSITION_ORDER.indexOf(disposition);
}

function expectedMigratedTags(before: readonly string[]): string[] {
  const migrated: string[] = [];
  let targetAdded = false;
  for (const tag of before) {
    if (tag === AGENT_IDENTITY_SOURCE || tag === `agent:${AGENT_IDENTITY_SOURCE}`) {
      const targetTag = tag.startsWith('agent:') ? `agent:${AGENT_IDENTITY_TARGET}` : AGENT_IDENTITY_TARGET;
      if (!targetAdded) migrated.push(targetTag);
      targetAdded = true;
      continue;
    }
    if (tag === AGENT_IDENTITY_TARGET || tag === `agent:${AGENT_IDENTITY_TARGET}`) {
      if (!targetAdded) migrated.push(tag);
      targetAdded = true;
      continue;
    }
    migrated.push(tag);
  }
  if (!targetAdded) migrated.push(AGENT_IDENTITY_TARGET);
  return migrated;
}

function asciiNoCaseIdentityEquals(value: string | null, expected: string): boolean {
  return value !== null && /^[\x00-\x7f]+$/.test(value) && value.toLowerCase() === expected;
}

function approvedEntryId(projectUuid: string, suffix: number): string {
  return `${projectUuid}:${suffix}`;
}

function expectedProfileFollowUpTags(inherited: readonly string[], watermark: string): string[] {
  const result: string[] = [];
  let targetAdded = false;
  for (const tag of inherited) {
    if (tag.startsWith('last_synthesized_at:')) continue;
    if (tag === AGENT_IDENTITY_SOURCE || tag === `agent:${AGENT_IDENTITY_SOURCE}`) {
      const targetTag = tag.startsWith('agent:') ? `agent:${AGENT_IDENTITY_TARGET}` : AGENT_IDENTITY_TARGET;
      if (!targetAdded) {
        result.push(targetTag);
        targetAdded = true;
      }
      continue;
    }
    if (tag === AGENT_IDENTITY_TARGET || tag === `agent:${AGENT_IDENTITY_TARGET}`) {
      if (targetAdded) continue;
      targetAdded = true;
    }
    result.push(tag);
  }
  if (!targetAdded) result.push(AGENT_IDENTITY_TARGET);
  result.push(`last_synthesized_at:${watermark}`);
  return result;
}

function sameSortedStrings(actual: readonly string[], expected: readonly string[]): boolean {
  return JSON.stringify([...actual].sort(compareText)) === JSON.stringify([...expected].sort(compareText));
}

function validateSemanticPlanSemantics(plan: SemanticPlan): void {
  if (
    plan.executor_authority.expected_audit_actor_id !== plan.director_attribution.on_behalf_of_actor_id ||
    plan.executor_authority.expected_audit_session_id !== plan.director_attribution.on_behalf_of_session_id
  ) {
    throw new AgentIdentityValidationError('semantic executor audit authority must match director attribution');
  }
  const ids = plan.actions.map(action => action.action_id);
  if (new Set(ids).size !== ids.length) {
    throw new AgentIdentityValidationError('semantic plan contains duplicate action IDs');
  }
  if (plan.actions.length !== 32) {
    throw new AgentIdentityValidationError('semantic plan requires exactly 32 approved actions');
  }
  const byId = new Map(plan.actions.map(action => [action.action_id, action]));
  const requireIds = (
    listed: readonly string[],
    expectedClass: SemanticAction['candidate_class'],
    expectedDisposition: SemanticAction['disposition'] | readonly SemanticAction['disposition'][],
    label: string,
  ): void => {
    if (new Set(listed).size !== listed.length) {
      throw new AgentIdentityValidationError(`${label} contains duplicate IDs`);
    }
    const allowed = Array.isArray(expectedDisposition) ? expectedDisposition : [expectedDisposition];
    for (const id of listed) {
      const action = byId.get(id);
      if (!action || action.candidate_class !== expectedClass || !allowed.includes(action.disposition)) {
        throw new AgentIdentityValidationError(`${label} does not bind the required candidate/disposition`);
      }
    }
  };
  requireIds(plan.completeness.session_performance_action_ids, 'session_performance', 'UPDATE', 'session performance completeness');
  requireIds(plan.completeness.active_profile_action_ids, 'active_profile', 'SUPERSEDE', 'active profile completeness');
  requireIds(plan.completeness.invalidated_opencode_no_action_ids, 'invalidated_opencode', 'NO_ACTION', 'invalidated opencode completeness');
  requireIds([plan.completeness.opencode_profile_action_id], 'opencode_profile', ['BOOTSTRAP', 'NO_ACTION'], 'opencode profile completeness');
  requireIds([plan.completeness.agentic_design_action_id], 'agentic_design', 'NO_ACTION', 'agentic-design completeness');
  requireIds(plan.completeness.partner_gpt_action_ids, 'partner_gpt', 'NO_ACTION', 'Partner-GPT completeness');

  const expectedCounts: Array<[SemanticAction['candidate_class'], number]> = [
    ['session_performance', 22],
    ['active_profile', 2],
    ['invalidated_opencode', 2],
    ['opencode_profile', 1],
    ['agentic_design', 1],
    ['partner_gpt', 4],
  ];
  for (const [candidateClass, expected] of expectedCounts) {
    if (plan.actions.filter(action => action.candidate_class === candidateClass).length !== expected) {
      throw new AgentIdentityValidationError(`semantic plan requires exactly ${expected} ${candidateClass} action(s)`);
    }
  }
  const candidateKeys = plan.actions.map(action => `${action.project_uuid}\0${action.candidate_key}`);
  if (new Set(candidateKeys).size !== candidateKeys.length) {
    throw new AgentIdentityValidationError('semantic plan contains duplicate project/candidate keys');
  }
  const affectedEntries = plan.actions.map(action => {
    if (action.disposition === 'UPDATE' || action.disposition === 'SUPERSEDE') return `${action.project_uuid}\0${action.expected_before.entry_id}`;
    if (action.disposition === 'BOOTSTRAP') return `${action.project_uuid}\0${action.candidate_key}`;
    return `${action.project_uuid}\0${action.expected_before?.entry_id ?? action.absence_entry_id}`;
  });
  if (new Set(affectedEntries).size !== affectedEntries.length) {
    throw new AgentIdentityValidationError('semantic plan contains duplicate affected candidates');
  }

  const barriers = new Map(plan.semantic_barriers.map(barrier => [barrier.project_name, barrier]));
  if (barriers.size !== APPROVED_AGENT_IDENTITY_PROJECTS.length) {
    throw new AgentIdentityValidationError('semantic plan requires one unique barrier per approved project');
  }
  for (const action of plan.actions) {
    const barrier = barriers.get(action.project_name);
    if (!barrier || barrier.project_uuid !== action.project_uuid || comparablePath(barrier.db_path) !== comparablePath(action.db_path)) {
      throw new AgentIdentityValidationError(`${action.action_id} does not match its project semantic barrier`);
    }
    const affectedKey = action.disposition === 'UPDATE' || action.disposition === 'SUPERSEDE'
      ? action.expected_before.entry_id
      : action.disposition === 'BOOTSTRAP'
        ? action.candidate_key
        : action.expected_before?.entry_id ?? action.absence_entry_id;
    if (action.candidate_key !== affectedKey) {
      throw new AgentIdentityValidationError(`${action.action_id} candidate_key does not bind the affected candidate`);
    }
  }

  const requireExactCandidate = (
    projectName: ApprovedAgentIdentityProject,
    candidateClass: SemanticAction['candidate_class'],
    candidateKey: string,
    dispositions: readonly SemanticAction['disposition'][],
  ): SemanticAction => {
    const matches = plan.actions.filter(action =>
      action.project_name === projectName &&
      action.candidate_class === candidateClass &&
      action.candidate_key === candidateKey &&
      dispositions.includes(action.disposition),
    );
    if (matches.length !== 1) {
      throw new AgentIdentityValidationError(`semantic plan must contain exactly one ${candidateClass} candidate ${candidateKey}`);
    }
    return matches[0]!;
  };

  const expectedSessionActionIds: string[] = [];
  for (const projectName of APPROVED_AGENT_IDENTITY_PROJECTS) {
    const barrier = barriers.get(projectName)!;
    for (const suffix of APPROVED_SEMANTIC_SESSION_PERFORMANCE_SUFFIXES[projectName]) {
      expectedSessionActionIds.push(requireExactCandidate(
        projectName,
        'session_performance',
        approvedEntryId(barrier.project_uuid, suffix),
        ['UPDATE'],
      ).action_id);
    }
  }
  const expectedProfileActionIds = (Object.entries(APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES) as Array<[
    keyof typeof APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES,
    number,
  ]>).map(([projectName, suffix]) => {
    const barrier = barriers.get(projectName)!;
    return requireExactCandidate(projectName, 'active_profile', approvedEntryId(barrier.project_uuid, suffix), ['SUPERSEDE']).action_id;
  });
  const opencodeBarrier = barriers.get('opencode-pr')!;
  const expectedInvalidatedActionIds = APPROVED_SEMANTIC_INVALIDATED_OPENCODE_SUFFIXES.map(suffix =>
    requireExactCandidate('opencode-pr', 'invalidated_opencode', approvedEntryId(opencodeBarrier.project_uuid, suffix), ['NO_ACTION']).action_id
  );
  const opencodeCandidate = approvedEntryId(opencodeBarrier.project_uuid, opencodeBarrier.project_entry_sequence + 1);
  const opencodeAction = requireExactCandidate('opencode-pr', 'opencode_profile', opencodeCandidate, ['BOOTSTRAP', 'NO_ACTION']);
  const agenticBarrier = barriers.get('agentic-design')!;
  const agenticAction = requireExactCandidate(
    'agentic-design',
    'agentic_design',
    approvedEntryId(agenticBarrier.project_uuid, agenticBarrier.project_entry_sequence + 1),
    ['NO_ACTION'],
  );
  const expectedGptActionIds = APPROVED_AGENT_IDENTITY_PROJECTS.map(projectName => {
    const barrier = barriers.get(projectName)!;
    return requireExactCandidate(
      projectName,
      'partner_gpt',
      `${barrier.project_uuid}:partner-gpt-profile`,
      ['NO_ACTION'],
    ).action_id;
  });
  if (
    !sameSortedStrings(plan.completeness.session_performance_action_ids, expectedSessionActionIds) ||
    !sameSortedStrings(plan.completeness.active_profile_action_ids, expectedProfileActionIds) ||
    !sameSortedStrings(plan.completeness.invalidated_opencode_no_action_ids, expectedInvalidatedActionIds) ||
    plan.completeness.opencode_profile_action_id !== opencodeAction.action_id ||
    plan.completeness.agentic_design_action_id !== agenticAction.action_id ||
    !sameSortedStrings(plan.completeness.partner_gpt_action_ids, expectedGptActionIds)
  ) {
    throw new AgentIdentityValidationError('semantic plan completeness does not equal the exact approved candidate universe');
  }

  for (const projectName of APPROVED_AGENT_IDENTITY_PROJECTS) {
    const barrier = barriers.get(projectName)!;
    let nextSequence = barrier.project_entry_sequence;
    for (const action of plan.actions.filter(candidate => candidate.project_name === projectName)) {
      if (action.disposition === 'SUPERSEDE') {
        nextSequence++;
        if (action.expected_successor_entry_id !== approvedEntryId(barrier.project_uuid, nextSequence)) {
          throw new AgentIdentityValidationError(`${action.action_id} successor ID is not feasible from the approved entry sequence`);
        }
      } else if (action.disposition === 'BOOTSTRAP') {
        nextSequence++;
        if (action.candidate_key !== approvedEntryId(barrier.project_uuid, nextSequence)) {
          throw new AgentIdentityValidationError(`${action.action_id} BOOTSTRAP ID is not feasible from the approved entry sequence`);
        }
      }
    }
  }

  for (const action of plan.actions) {
    if (action.disposition === 'UPDATE') {
      validateEntryHash(action.expected_before, `${action.action_id}.expected_before`);
      validateEntryHash(action.expected_after, `${action.action_id}.expected_after`);
      if (
        action.candidate_class !== 'session_performance' ||
        action.expected_before.type !== 'agent_state' ||
        action.expected_before.section !== 'Session Performance' ||
        action.expected_before.invalid_at !== null ||
        action.expected_after.version !== action.expected_before.version + 1 ||
        action.expected_after.entry_id !== action.expected_before.entry_id ||
        action.expected_after.type !== action.expected_before.type ||
        action.expected_after.content !== action.expected_before.content ||
        action.expected_after.content_hash !== action.expected_before.content_hash ||
        action.expected_after.title !== action.expected_before.title ||
        action.expected_after.section !== action.expected_before.section ||
        action.expected_after.invalid_at !== action.expected_before.invalid_at ||
        action.expected_after.epistemic_status !== action.expected_before.epistemic_status ||
        action.expected_after.injection_priority !== action.expected_before.injection_priority ||
        action.expected_after.confidence !== action.expected_before.confidence ||
        action.expected_after.foundational !== action.expected_before.foundational ||
        action.expected_after.metadata_json !== action.expected_before.metadata_json ||
        action.expected_after.supersedes_entry_id !== action.expected_before.supersedes_entry_id ||
        action.expected_after.actor_type !== action.expected_before.actor_type ||
        action.expected_after.actor_id !== action.expected_before.actor_id ||
        action.expected_after.executor_session_id !== action.expected_before.executor_session_id ||
        action.expected_after.director_session_id !== action.expected_before.director_session_id ||
        action.expected_after.subject_type !== 'agent' ||
        action.expected_after.subject_id !== AGENT_IDENTITY_TARGET ||
        action.expected_before.subject_type !== 'agent' ||
        !asciiNoCaseIdentityEquals(action.expected_before.subject_id, AGENT_IDENTITY_SOURCE) ||
        JSON.stringify(action.expected_after.tags) !== JSON.stringify(expectedMigratedTags(action.expected_before.tags))
      ) {
        throw new AgentIdentityValidationError(`${action.action_id} UPDATE changes a non-approved field`);
      }
    } else if (action.disposition === 'SUPERSEDE') {
      validateEntryHash(action.expected_before, `${action.action_id}.expected_before`);
      validateEntryHash(action.approved_successor, `${action.action_id}.approved_successor`);
      if (
        action.candidate_class !== 'active_profile' ||
        action.expected_before.type !== 'agent_state' ||
        action.expected_before.section !== 'Performance Patterns' ||
        action.expected_before.invalid_at !== null ||
        action.expected_before.subject_type !== 'agent' ||
        !asciiNoCaseIdentityEquals(action.expected_before.subject_id, AGENT_IDENTITY_SOURCE) ||
        action.approved_successor.type !== 'agent_state' ||
        action.approved_successor.section !== 'Performance Patterns' ||
        action.approved_successor.subject_type !== 'agent' ||
        action.approved_successor.subject_id !== AGENT_IDENTITY_TARGET ||
        action.approved_successor.injection_priority !== 'ALWAYS_LOADED' ||
        !action.approved_successor.foundational ||
        JSON.stringify(action.inherited_tags) !== JSON.stringify(action.expected_before.tags) ||
        JSON.stringify(action.approved_successor.tags) !== JSON.stringify(action.follow_up.tags) ||
        action.approved_successor.metadata_json !== action.follow_up.metadata_json ||
        action.approved_successor.actor_type !== plan.executor_authority.expected_audit_actor_type ||
        action.approved_successor.actor_id !== plan.director_attribution.on_behalf_of_actor_id ||
        action.approved_successor.director_session_id !== plan.director_attribution.on_behalf_of_session_id ||
        action.approved_successor.version !== 2 ||
        action.approved_successor.supersedes_entry_id !== action.expected_before.entry_id ||
        action.follow_up.injection_priority !== 'ALWAYS_LOADED' ||
        !action.follow_up.foundational
      ) {
        throw new AgentIdentityValidationError(`${action.action_id} SUPERSEDE lacks explicit Partner-Opus Tier-1 metadata`);
      }
      const watermark = `last_synthesized_at:${action.follow_up.last_synthesized_at}`;
      const expectedTags = expectedProfileFollowUpTags(action.inherited_tags, action.follow_up.last_synthesized_at);
      if (
        action.follow_up.tags.filter(tag => tag.startsWith('last_synthesized_at:')).length !== 1 ||
        !action.follow_up.tags.includes(watermark) ||
        JSON.stringify(action.follow_up.tags) !== JSON.stringify(expectedTags)
      ) {
        throw new AgentIdentityValidationError(`${action.action_id} SUPERSEDE lacks its exact synthesis watermark tag`);
      }
    } else if (action.disposition === 'BOOTSTRAP') {
      validateEntryHash(action.approved_entry, `${action.action_id}.approved_entry`);
      if (
        action.candidate_class !== 'opencode_profile' ||
        action.project_name !== 'opencode-pr' ||
        action.approved_entry.type !== 'agent_state' ||
        action.approved_entry.section !== 'Performance Patterns' ||
        action.approved_entry.subject_type !== 'agent' ||
        action.approved_entry.subject_id !== AGENT_IDENTITY_TARGET ||
        action.approved_entry.injection_priority !== 'ALWAYS_LOADED' ||
        !action.approved_entry.foundational ||
        action.approved_entry.actor_type !== plan.executor_authority.expected_audit_actor_type ||
        action.approved_entry.actor_id !== plan.director_attribution.on_behalf_of_actor_id ||
        action.approved_entry.director_session_id !== plan.director_attribution.on_behalf_of_session_id
        || action.approved_entry.version !== 1
        || action.approved_entry.supersedes_entry_id !== null
        || action.absence_guard.type !== 'agent_state'
        || action.absence_guard.section !== 'Performance Patterns'
        || action.absence_guard.subject_type !== 'agent'
        || action.absence_guard.subject_id !== AGENT_IDENTITY_TARGET
        || action.approved_entry.tags.includes(AGENT_IDENTITY_SOURCE)
        || action.approved_entry.tags.includes(`agent:${AGENT_IDENTITY_SOURCE}`)
        || !action.approved_entry.tags.some(tag => tag === AGENT_IDENTITY_TARGET || tag === `agent:${AGENT_IDENTITY_TARGET}`)
        || action.approved_entry.tags.filter(tag => tag.startsWith('last_synthesized_at:')).length !== 1
      ) {
        throw new AgentIdentityValidationError(`${action.action_id} BOOTSTRAP lacks explicit Partner-Opus Tier-1 metadata`);
      }
    } else {
      if (action.expected_before !== null) {
        validateEntryHash(action.expected_before, `${action.action_id}.expected_before`);
      }
      if (action.candidate_class === 'invalidated_opencode') {
        if (
          action.project_name !== 'opencode-pr' ||
          action.expected_before === null ||
          action.expected_before.type !== 'agent_state' ||
          action.expected_before.section !== 'Session Performance' ||
          action.expected_before.invalid_at === null
        ) {
          throw new AgentIdentityValidationError(`${action.action_id} invalidated opencode candidate is not the approved historical row`);
        }
      } else if (action.candidate_class === 'partner_gpt') {
        if (
          action.expected_before !== null ||
          action.absence_guard?.type !== 'agent_state' ||
          action.absence_guard.section !== 'Performance Patterns' ||
          action.absence_guard.subject_type !== 'agent' ||
          action.absence_guard.subject_id !== 'partner-gpt'
        ) {
          throw new AgentIdentityValidationError(`${action.action_id} does not prove Partner-GPT fresh state`);
        }
      } else if (action.candidate_class === 'agentic_design' || action.candidate_class === 'opencode_profile') {
        if (
          action.expected_before !== null ||
          action.absence_guard?.type !== 'agent_state' ||
          action.absence_guard.section !== 'Performance Patterns' ||
          action.absence_guard.subject_type !== 'agent' ||
          action.absence_guard.subject_id !== AGENT_IDENTITY_TARGET
        ) {
          throw new AgentIdentityValidationError(`${action.action_id} profile NO_ACTION guard is not class-bound`);
        }
      }
    }
  }
}

export function normalizeSemanticPlan(input: SemanticPlan): SemanticPlan {
  const parsed = SemanticPlanSchema.parse(input);
  const actions = [...parsed.actions].sort((a, b) =>
    compareText(a.project_uuid, b.project_uuid) ||
    dispositionRank(a.disposition) - dispositionRank(b.disposition) ||
    compareText(a.action_id, b.action_id)
  );
  const normalized: SemanticPlan = {
    format_version: AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    director_attribution: { ...parsed.director_attribution },
    executor_authority: { ...parsed.executor_authority },
    semantic_barriers: [...parsed.semantic_barriers].sort((a, b) => compareText(a.project_uuid, b.project_uuid)),
    actions,
    completeness: {
      session_performance_action_ids: [...parsed.completeness.session_performance_action_ids].sort(compareText),
      active_profile_action_ids: [...parsed.completeness.active_profile_action_ids].sort(compareText),
      invalidated_opencode_no_action_ids: [...parsed.completeness.invalidated_opencode_no_action_ids].sort(compareText),
      opencode_profile_action_id: parsed.completeness.opencode_profile_action_id,
      agentic_design_action_id: parsed.completeness.agentic_design_action_id,
      partner_gpt_action_ids: [...parsed.completeness.partner_gpt_action_ids].sort(compareText),
    },
    approval_request: { ...parsed.approval_request },
  };
  validateSemanticPlanSemantics(normalized);
  return normalized;
}

export function validateSemanticPlanAgainstTargets(
  planInput: SemanticPlan,
  targetsInput: TargetsManifest,
): void {
  const plan = normalizeSemanticPlan(planInput);
  const targets = TargetsManifestSchema.parse(targetsInput);
  validateTargetsSemantics(targets);
  const targetByName = new Map(targets.projects.map(project => [project.project_name, project]));
  for (const barrier of plan.semantic_barriers) {
    const target = targetByName.get(barrier.project_name);
    if (
      !target ||
      target.project_uuid !== barrier.project_uuid ||
      comparablePath(target.db_path) !== comparablePath(barrier.db_path)
    ) {
      throw new AgentIdentityValidationError(`semantic barrier is outside approved targets: ${barrier.project_name}`);
    }
  }
  for (const action of plan.actions) {
    const target = targetByName.get(action.project_name);
    if (
      !target ||
      target.project_uuid !== action.project_uuid ||
      comparablePath(target.db_path) !== comparablePath(action.db_path)
    ) {
      throw new AgentIdentityValidationError(`${action.action_id} is outside the approved target manifest`);
    }
  }
  const profiles = plan.actions.filter(action => action.candidate_class === 'active_profile');
  const profileProjects = profiles.map(action => action.project_name).sort(compareText);
  if (JSON.stringify(profileProjects) !== JSON.stringify(['context-management', 'state-model'])) {
    throw new AgentIdentityValidationError('active profiles must be exactly state-model and context-management');
  }
  const opencode = plan.actions.find(action => action.candidate_class === 'opencode_profile');
  const agentic = plan.actions.find(action => action.candidate_class === 'agentic_design');
  if (opencode?.project_name !== 'opencode-pr' || agentic?.project_name !== 'agentic-design') {
    throw new AgentIdentityValidationError('semantic profile decisions are assigned to the wrong projects');
  }
}

export function serializeSemanticPlan(plan: SemanticPlan): Uint8Array {
  return serializeDeterministicJson(normalizeSemanticPlan(plan));
}

export function renderSemanticPlanMarkdown(plan: SemanticPlan): Uint8Array {
  const normalized = normalizeSemanticPlan(plan);
  const escapeHtml = (value: string): string => value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const jsonBlock = (value: unknown): string[] => [
    '<pre>',
    escapeHtml(JSON.stringify(value, null, 2)),
    '</pre>',
  ];
  const lines = [
    '# CP-060 Semantic Plan',
    '',
    `- Migration: \`${normalized.migration_id}\``,
    `- Source: \`${normalized.source_agent_id}\``,
    `- Target: \`${normalized.target_agent_id}\``,
    `- Actions: ${normalized.actions.length}`,
    `- Approval request: external exact-digest approval required`,
    `- Decision reference: ${normalized.approval_request.decision_ref}`,
    '',
    '> Review rendering only. The exact JSON bytes and approved SHA-256 are the sole machine authority.',
    '',
    '## Director and Executor Authority',
    '',
    ...jsonBlock({
      director_attribution: normalized.director_attribution,
      executor_authority: normalized.executor_authority,
    }),
    '',
    '## Pre-Execution Semantic Barriers',
    '',
    ...jsonBlock(normalized.semantic_barriers),
    '',
  ];
  normalized.actions.forEach((action, index) => {
    lines.push(
      `## ${index + 1}. ${action.action_id} — ${action.disposition}`,
      '',
      `- Project: ${action.project_name}`,
      `- Project UUID: \`${action.project_uuid}\``,
      `- Database: \`${action.db_path}\``,
      `- Candidate class: ${action.candidate_class}`,
      `- Candidate key: \`${action.candidate_key}\``,
      `- Reason: ${action.reason}`,
      `- Evidence basis: ${action.evidence_basis.join('; ')}`,
      '',
      '### Exact Approved Action Contract',
      '',
      ...jsonBlock(action),
      '',
    );
    if (action.disposition === 'UPDATE') {
      lines.push('### Before', '', ...jsonBlock(action.expected_before), '', '### After', '', ...jsonBlock(action.expected_after), '');
    } else if (action.disposition === 'SUPERSEDE') {
      lines.push(
        '### Predecessor Before', '', ...jsonBlock(action.expected_before), '',
        '### Approved Predecessor Transition', '', ...jsonBlock(action.approved_predecessor_after), '',
        '### Approved Successor', '', ...jsonBlock(action.approved_successor), '',
        '### Required Follow-Up / Recovery Boundary', '', ...jsonBlock({ follow_up: action.follow_up, recovery: action.recovery }), '',
      );
    } else if (action.disposition === 'BOOTSTRAP') {
      lines.push(
        '### Absence Guard', '', ...jsonBlock(action.absence_guard), '',
        '### Approved Entry', '', ...jsonBlock(action.approved_entry), '',
        '### Evidence Gate', '', ...jsonBlock({ skip_audn: action.skip_audn, evidence_gate: action.evidence_gate }), '',
      );
    } else {
      lines.push('### Bound Current State / Absence Guard', '', ...jsonBlock({
        expected_before: action.expected_before,
        absence_entry_id: action.absence_entry_id,
        absence_guard: action.absence_guard,
      }), '');
    }
  });
  lines.push('', '## Completeness', '');
  lines.push(`- Session Performance: ${normalized.completeness.session_performance_action_ids.length}`);
  lines.push(`- Active profiles: ${normalized.completeness.active_profile_action_ids.length}`);
  lines.push(`- Invalidated opencode-pr rows: ${normalized.completeness.invalidated_opencode_no_action_ids.length}`);
  lines.push(`- opencode-pr profile: \`${normalized.completeness.opencode_profile_action_id}\``);
  lines.push(`- agentic-design: \`${normalized.completeness.agentic_design_action_id}\``);
  lines.push(`- Partner-GPT projects: ${normalized.completeness.partner_gpt_action_ids.length}`, '');
  lines.push(...jsonBlock(normalized.completeness), '');
  return new TextEncoder().encode(`${lines.join('\n')}\n`);
}

export function finalizeSemanticPlan(input: SemanticPlan): SemanticPlanArtifact {
  const plan = normalizeSemanticPlan(input);
  const bytes = serializeSemanticPlan(plan);
  return {
    plan,
    bytes,
    sha256: sha256ExactBytes(bytes),
    markdownBytes: renderSemanticPlanMarkdown(plan),
  };
}

export function parseSemanticPlan(bytes: Uint8Array): ExactJsonArtifact<SemanticPlan> {
  const artifact = parseExactJson(bytes, SemanticPlanSchema, 'semantic-plan.json');
  const normalized = normalizeSemanticPlan(artifact.value);
  if (!Buffer.from(serializeSemanticPlan(normalized)).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError('semantic-plan.json is not in deterministic byte form');
  }
  return { bytes, sha256: artifact.sha256, value: normalized };
}

function normalizeSemanticResults(input: SemanticResults): SemanticResults {
  const parsed = SemanticResultsSchema.parse(input);
  return {
    format_version: AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    semantic_plan_sha256: parsed.semantic_plan_sha256,
    generated_at: parsed.generated_at,
    executor_session_id: parsed.executor_session_id,
    director_attribution: { ...parsed.director_attribution },
    barrier_after: [...parsed.barrier_after].sort((a, b) => compareText(a.project_uuid, b.project_uuid)),
    results: [...parsed.results].sort((a, b) => compareText(a.action_id, b.action_id)),
  };
}

export function serializeSemanticResults(results: SemanticResults): Uint8Array {
  return serializeDeterministicJson(normalizeSemanticResults(results));
}

export function parseSemanticResults(bytes: Uint8Array): ExactJsonArtifact<SemanticResults> {
  const artifact = parseExactJson(bytes, SemanticResultsSchema, 'semantic-results.json');
  const normalized = normalizeSemanticResults(artifact.value);
  if (!Buffer.from(serializeSemanticResults(normalized)).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError('semantic-results.json is not in deterministic byte form');
  }
  return { bytes, sha256: artifact.sha256, value: normalized };
}

function parseJsonArray(value: string | null, label: string): string[] {
  if (value === null) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) throw new Error();
    return parsed;
  } catch {
    throw new AgentIdentityValidationError(`${label} is not a string-array JSON value`);
  }
}

function readSemanticEntry(db: Database, entryId: string): SemanticEntryExpectation | null {
  const row = queryGet<{
    entry_id: string;
    version: number;
    type: string;
    section: string | null;
    title: string | null;
    content: string;
    content_hash: string | null;
    invalid_at: string | null;
    epistemic_status: string;
    subject_type: string | null;
    subject_id: string | null;
    tags: string | null;
    confidence: number;
    injection_priority: 'ALWAYS_LOADED' | 'SEARCH_AVAILABLE' | 'ARCHIVE';
    foundational: number;
    metadata: string | null;
    supersedes_entry_id: string | null;
    actor_type: string;
    actor_id: string | null;
    executor_session_id: string | null;
    director_session_id: string | null;
  }>(db,
    `SELECT se.entry_id, se.version, se.type, se.section, se.title, se.content,
            se.content_hash, se.invalid_at, se.epistemic_status, se.subject_type,
            se.subject_id, se.tags, se.confidence, se.injection_priority,
             se.foundational, se.metadata, predecessor.entry_id AS supersedes_entry_id,
             se.actor_type, se.actor_id, se.executor_session_id, se.director_session_id
       FROM state_entries se
       LEFT JOIN state_entries predecessor ON predecessor.id = se.supersedes_id
      WHERE se.entry_id = ?`,
    entryId,
  );
  if (!row) return null;
  const normalizedHash = computeContentHash(row.content);
  return {
    entry_id: row.entry_id,
    version: row.version,
    type: row.type,
    section: row.section,
    title: row.title,
    content: row.content,
    content_hash: row.content_hash ?? (() => {
      throw new AgentIdentityValidationError(`${entryId}.content_hash is null`);
    })(),
    normalized_content_hash: normalizedHash,
    invalid_at: row.invalid_at,
    epistemic_status: row.epistemic_status,
    subject_type: row.subject_type,
    subject_id: row.subject_id,
    tags: parseJsonArray(row.tags, `${entryId}.tags`),
    confidence: row.confidence,
    injection_priority: row.injection_priority,
    foundational: row.foundational === 1,
    metadata_json: row.metadata,
    supersedes_entry_id: row.supersedes_entry_id,
    actor_type: row.actor_type,
    actor_id: row.actor_id,
    executor_session_id: row.executor_session_id,
    director_session_id: row.director_session_id,
  };
}

function currentSingleAgentSessionPerformanceIds(db: Database, subjectId: string): string[] {
  return queryAll<{ entry_id: string }>(db,
    `SELECT entry_id FROM state_entries
      WHERE type = 'agent_state' COLLATE BINARY
        AND section IS 'Session Performance'
        AND subject_type IS 'agent'
        AND subject_id = ? COLLATE NOCASE
        AND invalid_at IS NULL
      ORDER BY entry_id`,
    subjectId,
  ).map(row => row.entry_id);
}

function entryMatchesTemplate(
  entry: SemanticEntryExpectation,
  template: SemanticEntryTemplate,
  executorSessionId: string,
): boolean {
  return (
    entry.version === template.version &&
    entry.type === template.type &&
    entry.section === template.section &&
    entry.title === template.title &&
    entry.content === template.content &&
    entry.content_hash === template.content_hash &&
    entry.normalized_content_hash === template.normalized_content_hash &&
    entry.epistemic_status === template.epistemic_status &&
    entry.subject_type === template.subject_type &&
    entry.subject_id === template.subject_id &&
    JSON.stringify(entry.tags) === JSON.stringify(template.tags) &&
    entry.confidence === template.confidence &&
    entry.injection_priority === template.injection_priority &&
    entry.foundational === template.foundational &&
    entry.metadata_json === template.metadata_json &&
    entry.actor_type === template.actor_type &&
    entry.actor_id === template.actor_id &&
    entry.executor_session_id === executorSessionId &&
    entry.director_session_id === template.director_session_id &&
    entry.supersedes_entry_id === template.supersedes_entry_id
  );
}

function evidenceIdsExist(db: Database, table: 'state_history' | 'write_audit_log', ids: readonly number[]): boolean {
  if (ids.length === 0) return true;
  const placeholders = ids.map(() => '?').join(', ');
  const count = queryGet<{ cnt: number }>(db,
    `SELECT COUNT(*) AS cnt FROM ${quoteIdentifier(table)} WHERE id IN (${placeholders})`,
    ...ids,
  )?.cnt ?? 0;
  return count === ids.length;
}

function evidenceIdsMatchEntry(
  db: Database,
  table: 'state_history' | 'write_audit_log',
  ids: readonly number[],
  entryId: string,
): boolean {
  if (ids.length === 0) return true;
  const placeholders = ids.map(() => '?').join(', ');
  const foreignKey = table === 'state_history' ? 'state_entry_id' : 'target_state_entry_id';
  const count = queryGet<{ cnt: number }>(db,
    `SELECT COUNT(*) AS cnt
       FROM ${quoteIdentifier(table)} evidence
       JOIN state_entries entry ON entry.id = evidence.${quoteIdentifier(foreignKey)}
      WHERE evidence.id IN (${placeholders}) AND entry.entry_id = ?`,
    ...ids,
    entryId,
  )?.cnt ?? 0;
  return count === ids.length;
}

function semanticAbsenceGuardCount(
  db: Database,
  guard: z.infer<typeof semanticAbsenceGuardSchema>,
): number {
  return queryGet<{ cnt: number }>(db,
    `SELECT COUNT(*) AS cnt FROM state_entries
      WHERE type = ? COLLATE BINARY
        AND section IS ?
        AND subject_type IS ?
        AND subject_id IS ?
        AND invalid_at IS NULL`,
    guard.type,
    guard.section,
    guard.subject_type,
    guard.subject_id,
  )?.cnt ?? 0;
}

function readSemanticBarrier(db: Database, project: Pick<z.infer<typeof semanticBarrierSchema>, 'project_name' | 'project_uuid' | 'db_path'>): z.infer<typeof semanticBarrierSchema> {
  const max = (table: string): number => queryGet<{ value: number }>(
    db,
    `SELECT COALESCE(MAX(id), 0) AS value FROM ${quoteIdentifier(table)}`,
  )?.value ?? 0;
  const rawSequence = queryGet<{ value: string }>(db,
    "SELECT value FROM project_meta WHERE key = 'entry_sequence'",
  )?.value;
  const projectEntrySequence = Number(rawSequence);
  if (!Number.isSafeInteger(projectEntrySequence) || projectEntrySequence < 0) {
    throw new AgentIdentityValidationError(`${project.project_name}: invalid project_meta.entry_sequence`);
  }
  return {
    ...project,
    state_entries_max_id: max('state_entries'),
    state_history_max_id: max('state_history'),
    write_audit_log_max_id: max('write_audit_log'),
    state_lineage_max_id: max('state_lineage'),
    project_entry_sequence: projectEntrySequence,
  };
}

const SemanticPreflightDatabasePathsSchema = z.object({
  'agentic-design': absolutePathSchema,
  'context-management': absolutePathSchema,
  'opencode-pr': absolutePathSchema,
  'state-model': absolutePathSchema,
}).strict();

export interface SemanticPreflightResult {
  passed: boolean;
  semantic_plan_sha256: string;
  observed_barriers: z.infer<typeof semanticBarrierSchema>[];
  violations: string[];
}

/**
 * Read-only preflight of every semantic precondition against a closed set of
 * project databases. Prepare passes the four pinned snapshots here so an
 * immutable run cannot be published from stale expected-before rows, absence
 * guards, or barrier maxima. This function never executes semantic writes.
 */
export function preflightSemanticPlanDatabases(input: {
  semanticPlanBytes: Uint8Array;
  approvedSemanticPlanSha256: string;
  targetsBytes: Uint8Array;
  databasePaths: Record<ApprovedAgentIdentityProject, string>;
}): SemanticPreflightResult {
  const planArtifact = parseSemanticPlan(input.semanticPlanBytes);
  if (planArtifact.sha256 !== input.approvedSemanticPlanSha256) {
    throw new AgentIdentityValidationError('semantic preflight plan digest mismatch');
  }
  const targetsArtifact = parseTargetsManifest(input.targetsBytes);
  validateSemanticPlanAgainstTargets(planArtifact.value, targetsArtifact.value);
  const paths = SemanticPreflightDatabasePathsSchema.parse(input.databasePaths);
  const targetsByName = new Map(targetsArtifact.value.projects.map(project => [project.project_name, project]));
  const barriersByName = new Map(planArtifact.value.semantic_barriers.map(barrier => [barrier.project_name, barrier]));
  const actionsByProject = new Map<ApprovedAgentIdentityProject, SemanticAction[]>();
  for (const action of planArtifact.value.actions) {
    const list = actionsByProject.get(action.project_name) ?? [];
    list.push(action);
    actionsByProject.set(action.project_name, list);
  }
  const observedBarriers: z.infer<typeof semanticBarrierSchema>[] = [];
  const violations: string[] = [];
  for (const projectName of APPROVED_AGENT_IDENTITY_PROJECTS) {
    const target = targetsByName.get(projectName);
    const barrier = barriersByName.get(projectName);
    if (!target || !barrier) {
      violations.push(`${projectName}: missing semantic preflight authority`);
      continue;
    }
    const connection = openExistingDatabaseReadOnlyForVerification({ path: paths[projectName], kind: 'project' });
    try {
      inspectOpenDatabaseForExactSnapshot(connection, {
        sourceAgentId: AGENT_IDENTITY_SOURCE,
        expectedProjectUuid: target.project_uuid,
        expectedSchemaVersion: target.expected_schema_version,
      });
      const observedBarrier = readSemanticBarrier(connection.db, barrier);
      observedBarriers.push(observedBarrier);
      if (JSON.stringify(observedBarrier) !== JSON.stringify(barrier)) {
        violations.push(`${projectName}: semantic preflight barrier mismatch`);
      }
      const projectActions = actionsByProject.get(projectName) ?? [];
      const profileInventory = (subjectId: string): Array<{ entry_id: string; subject_id: string }> =>
        queryAll<{ entry_id: string; subject_id: string }>(connection.db,
          `SELECT entry_id, subject_id FROM state_entries
          WHERE type = 'agent_state' COLLATE BINARY
            AND section IS 'Performance Patterns'
            AND subject_type IS 'agent' AND subject_id = ? COLLATE NOCASE
            AND invalid_at IS NULL ORDER BY entry_id`,
          subjectId,
        );
      const sourceProfiles = profileInventory(AGENT_IDENTITY_SOURCE);
      const targetProfiles = profileInventory(AGENT_IDENTITY_TARGET);
      const gptProfiles = profileInventory('partner-gpt');
      const expectedSourceActions = projectActions.filter(
        (action): action is Extract<SemanticAction, { disposition: 'SUPERSEDE' }> =>
          action.disposition === 'SUPERSEDE' && action.candidate_class === 'active_profile',
      );
      const sourceProfileSetMatches = sourceProfiles.length === expectedSourceActions.length &&
        sourceProfiles.every(row => expectedSourceActions.some(action =>
          action.expected_before.entry_id === row.entry_id &&
          action.expected_before.subject_id === row.subject_id
        ));
      if (!sourceProfileSetMatches) {
        violations.push(`${projectName}: current source profile set mismatch`);
      }
      if (targetProfiles.length !== 0) {
        violations.push(`${projectName}: current target profile must be absent before execution`);
      }
      if (gptProfiles.length !== 0) {
        violations.push(`${projectName}: Partner-GPT profile must be absent before execution`);
      }
      const approvedSessionPerformanceIds = projectActions
        .filter((action): action is Extract<SemanticAction, { disposition: 'UPDATE' }> =>
          action.disposition === 'UPDATE' && action.candidate_class === 'session_performance'
        )
        .map(action => action.expected_before.entry_id);
      const sourceSessionPerformanceIds = currentSingleAgentSessionPerformanceIds(
        connection.db,
        AGENT_IDENTITY_SOURCE,
      );
      const targetSessionPerformanceIds = currentSingleAgentSessionPerformanceIds(
        connection.db,
        AGENT_IDENTITY_TARGET,
      );
      if (!sameSortedStrings(sourceSessionPerformanceIds, approvedSessionPerformanceIds)) {
        violations.push(`${projectName}: current source Session Performance census mismatch`);
      }
      if (targetSessionPerformanceIds.length !== 0) {
        violations.push(`${projectName}: target Session Performance baseline must be empty`);
      }
      for (const action of projectActions) {
        if (action.disposition === 'UPDATE' || action.disposition === 'SUPERSEDE') {
          const live = readSemanticEntry(connection.db, action.expected_before.entry_id);
          if (JSON.stringify(live) !== JSON.stringify(action.expected_before)) {
            violations.push(`${action.action_id}: semantic preflight expected-before mismatch`);
          }
          if (action.disposition === 'SUPERSEDE') {
            if (readSemanticEntry(connection.db, action.expected_successor_entry_id) !== null) {
              violations.push(`${action.action_id}: planned successor already exists`);
            }
            const successorCount = queryGet<{ cnt: number }>(connection.db,
              `SELECT COUNT(*) AS cnt FROM state_entries
                WHERE supersedes_id = (SELECT id FROM state_entries WHERE entry_id = ?)`,
              action.expected_before.entry_id,
            )?.cnt ?? 0;
            if (successorCount !== 0) {
              violations.push(`${action.action_id}: predecessor already has a successor`);
            }
          }
        } else if (action.disposition === 'BOOTSTRAP') {
          if (readSemanticEntry(connection.db, action.candidate_key) !== null) {
            violations.push(`${action.action_id}: bootstrap candidate already exists`);
          }
          if (semanticAbsenceGuardCount(connection.db, action.absence_guard) !== action.absence_guard.expected_before_count) {
            violations.push(`${action.action_id}: bootstrap absence guard mismatch`);
          }
        } else if (action.expected_before !== null) {
          const live = readSemanticEntry(connection.db, action.expected_before.entry_id);
          if (JSON.stringify(live) !== JSON.stringify(action.expected_before)) {
            violations.push(`${action.action_id}: NO_ACTION expected-before mismatch`);
          }
        } else {
          if (readSemanticEntry(connection.db, action.absence_entry_id!) !== null) {
            violations.push(`${action.action_id}: NO_ACTION bound entry unexpectedly exists`);
          }
          if (semanticAbsenceGuardCount(connection.db, action.absence_guard!) !== action.absence_guard!.expected_before_count) {
            violations.push(`${action.action_id}: NO_ACTION scoped absence guard mismatch`);
          }
        }
      }
    } finally {
      closeExactSnapshotConnection(connection);
    }
  }
  return {
    passed: violations.length === 0,
    semantic_plan_sha256: planArtifact.sha256,
    observed_barriers: observedBarriers.sort((a, b) => compareText(a.project_uuid, b.project_uuid)),
    violations: [...new Set(violations)].sort(compareText),
  };
}

function sortedNumbers(values: Iterable<number>): number[] {
  return [...values].sort((a, b) => a - b);
}

interface SemanticHistoryFootprintRow {
  entry_id: string;
  action: string;
  field_changed: string | null;
  old_value: string | null;
  new_value: string | null;
  change_reason: string | null;
  actor_type: string;
  actor_id: string | null;
  session_id: string | null;
}

interface SemanticAuditFootprintRow {
  entry_id: string;
  action: string;
  decision_reason: string | null;
  actor_type: string;
  actor_id: string | null;
  session_id: string | null;
  processing_tier: string;
}

function readHistoryFootprint(db: Database, ids: readonly number[]): SemanticHistoryFootprintRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return queryAll<SemanticHistoryFootprintRow>(db,
    `SELECT entry.entry_id, evidence.action, evidence.field_changed,
            evidence.old_value, evidence.new_value, evidence.change_reason,
            evidence.actor_type, evidence.actor_id, evidence.session_id
       FROM state_history evidence
       JOIN state_entries entry ON entry.id = evidence.state_entry_id
      WHERE evidence.id IN (${placeholders})`,
    ...ids,
  );
}

function readAuditFootprint(db: Database, ids: readonly number[]): SemanticAuditFootprintRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return queryAll<SemanticAuditFootprintRow>(db,
    `SELECT entry.entry_id, evidence.action, evidence.decision_reason,
            evidence.actor_type, evidence.actor_id, evidence.session_id,
            evidence.processing_tier
       FROM write_audit_log evidence
       JOIN state_entries entry ON entry.id = evidence.target_state_entry_id
      WHERE evidence.id IN (${placeholders})`,
    ...ids,
  );
}

function sameEvidenceFootprint<T>(actual: readonly T[], expected: readonly T[]): boolean {
  const canonical = (values: readonly T[]): string[] => values.map(value => {
    const record = value as Record<string, unknown>;
    return JSON.stringify(Object.fromEntries(Object.entries(record).sort(([a], [b]) => compareText(a, b))));
  }).sort(compareText);
  return JSON.stringify(canonical(actual)) === JSON.stringify(canonical(expected));
}

function evidenceAuthority(plan: SemanticPlan): Pick<SemanticHistoryFootprintRow, 'actor_type' | 'actor_id' | 'session_id'> {
  return {
    actor_type: plan.executor_authority.expected_audit_actor_type,
    actor_id: plan.executor_authority.expected_audit_actor_id,
    session_id: plan.executor_authority.expected_audit_session_id,
  };
}

function validateUpdateEvidenceFootprint(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'UPDATE' }>,
  result: Extract<SemanticActionResult, { disposition: 'UPDATE' }>,
  plan: SemanticPlan,
): boolean {
  const authority = evidenceAuthority(plan);
  const history: SemanticHistoryFootprintRow[] = [
    {
      entry_id: action.expected_before.entry_id,
      action: 'WRITE',
      field_changed: 'tags',
      old_value: JSON.stringify(action.expected_before.tags),
      new_value: JSON.stringify(action.expected_after.tags),
      change_reason: action.reason,
      ...authority,
    },
    {
      entry_id: action.expected_before.entry_id,
      action: 'WRITE',
      field_changed: 'subject_id',
      old_value: action.expected_before.subject_id,
      new_value: action.expected_after.subject_id,
      change_reason: action.reason,
      ...authority,
    },
  ];
  const audit: SemanticAuditFootprintRow[] = [{
    entry_id: action.expected_before.entry_id,
    action: 'UPDATE',
    decision_reason: 'Updated fields: tags, subject_id',
    processing_tier: 'rule_based',
    ...authority,
  }];
  return sameEvidenceFootprint(readHistoryFootprint(db, result.history_ids), history) &&
    sameEvidenceFootprint(readAuditFootprint(db, result.audit_ids), audit);
}

function validateSupersedeEvidenceFootprint(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  result: Pick<Extract<SemanticActionResult, { disposition: 'SUPERSEDE' }>, 'successor_entry_id' | 'history_ids' | 'audit_ids'>,
  plan: SemanticPlan,
): boolean {
  const authority = evidenceAuthority(plan);
  const history: SemanticHistoryFootprintRow[] = [
    {
      entry_id: action.expected_before.entry_id,
      action: 'WRITE',
      field_changed: 'epistemic_status',
      old_value: action.expected_before.epistemic_status,
      new_value: 'superseded',
      change_reason: action.reason,
      ...authority,
    },
    {
      entry_id: result.successor_entry_id,
      action: 'WRITE',
      field_changed: 'content',
      old_value: null,
      new_value: action.approved_successor.content,
      change_reason: null,
      ...authority,
    },
    {
      entry_id: result.successor_entry_id,
      action: 'WRITE',
      field_changed: 'tags',
      old_value: JSON.stringify(action.inherited_tags),
      new_value: JSON.stringify(action.follow_up.tags),
      change_reason: action.reason,
      ...authority,
    },
  ];
  const audit: SemanticAuditFootprintRow[] = [
    {
      entry_id: action.expected_before.entry_id,
      action: 'SUPERSEDE',
      decision_reason: `Superseded by ${result.successor_entry_id}: ${action.reason}`,
      processing_tier: 'rule_based',
      ...authority,
    },
    {
      entry_id: result.successor_entry_id,
      action: 'CREATE',
      decision_reason: `Supersession replacement for ${action.expected_before.entry_id}`,
      processing_tier: 'rule_based',
      ...authority,
    },
    {
      entry_id: result.successor_entry_id,
      action: 'UPDATE',
      decision_reason: 'Updated fields: tags',
      processing_tier: 'rule_based',
      ...authority,
    },
  ];
  return sameEvidenceFootprint(readHistoryFootprint(db, result.history_ids), history) &&
    sameEvidenceFootprint(readAuditFootprint(db, result.audit_ids), audit);
}

function validateSupersedeBaseEvidenceFootprint(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  result: Pick<Extract<SemanticActionResult, { disposition: 'SUPERSEDE' }>, 'successor_entry_id' | 'history_ids' | 'audit_ids'>,
  plan: SemanticPlan,
): boolean {
  const authority = evidenceAuthority(plan);
  const history: SemanticHistoryFootprintRow[] = [
    {
      entry_id: action.expected_before.entry_id,
      action: 'WRITE',
      field_changed: 'epistemic_status',
      old_value: action.expected_before.epistemic_status,
      new_value: 'superseded',
      change_reason: action.reason,
      ...authority,
    },
    {
      entry_id: result.successor_entry_id,
      action: 'WRITE',
      field_changed: 'content',
      old_value: null,
      new_value: action.approved_successor.content,
      change_reason: null,
      ...authority,
    },
  ];
  const audit: SemanticAuditFootprintRow[] = [
    {
      entry_id: action.expected_before.entry_id,
      action: 'SUPERSEDE',
      decision_reason: `Superseded by ${result.successor_entry_id}: ${action.reason}`,
      processing_tier: 'rule_based',
      ...authority,
    },
    {
      entry_id: result.successor_entry_id,
      action: 'CREATE',
      decision_reason: `Supersession replacement for ${action.expected_before.entry_id}`,
      processing_tier: 'rule_based',
      ...authority,
    },
  ];
  return sameEvidenceFootprint(readHistoryFootprint(db, result.history_ids), history) &&
    sameEvidenceFootprint(readAuditFootprint(db, result.audit_ids), audit);
}

function validateBootstrapEvidenceFootprint(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'BOOTSTRAP' }>,
  result: Extract<SemanticActionResult, { disposition: 'BOOTSTRAP' }>,
  plan: SemanticPlan,
): boolean {
  const authority = evidenceAuthority(plan);
  const history: SemanticHistoryFootprintRow[] = [{
    entry_id: result.created_entry_id,
    action: 'WRITE',
    field_changed: 'content',
    old_value: null,
    new_value: action.approved_entry.content,
    change_reason: null,
    ...authority,
  }];
  const audit: SemanticAuditFootprintRow[] = [{
    entry_id: result.created_entry_id,
    action: 'CREATE',
    decision_reason: 'New entry created via sams_write pipeline',
    processing_tier: 'rule_based',
    ...authority,
  }];
  return sameEvidenceFootprint(readHistoryFootprint(db, result.history_ids), history) &&
    sameEvidenceFootprint(readAuditFootprint(db, result.audit_ids), audit);
}

function idsAboveBarrier(db: Database, table: 'state_entries' | 'state_history' | 'write_audit_log' | 'state_lineage', barrier: number): number[] {
  return queryAll<{ id: number }>(
    db,
    `SELECT id FROM ${quoteIdentifier(table)} WHERE id > ? ORDER BY id`,
    barrier,
  ).map(row => row.id);
}

function sameNumberSet(actual: readonly number[], expected: Iterable<number>): boolean {
  return JSON.stringify(sortedNumbers(actual)) === JSON.stringify(sortedNumbers(expected));
}

function predecessorMatchesApprovedTransition(
  before: SemanticEntryExpectation,
  live: SemanticEntryExpectation,
  approved: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>['approved_predecessor_after'],
): boolean {
  return live.invalid_at !== null && JSON.stringify({
    ...live,
    invalid_at: before.invalid_at,
    epistemic_status: before.epistemic_status,
    injection_priority: before.injection_priority,
    confidence: before.confidence,
  }) === JSON.stringify(before) &&
    live.epistemic_status === approved.epistemic_status &&
    live.injection_priority === approved.injection_priority &&
    live.confidence === approved.confidence;
}

function successorCoreMatchesApproved(
  live: SemanticEntryExpectation,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  executorSessionId: string,
): boolean {
  const approved = action.approved_successor;
  return live.invalid_at === null &&
    live.supersedes_entry_id === action.expected_before.entry_id &&
    live.type === approved.type &&
    live.section === approved.section &&
    live.title === approved.title &&
    live.content === approved.content &&
    live.content_hash === approved.content_hash &&
    live.normalized_content_hash === approved.normalized_content_hash &&
    live.epistemic_status === approved.epistemic_status &&
    live.subject_type === approved.subject_type &&
    live.subject_id === approved.subject_id &&
    live.confidence === approved.confidence &&
    live.actor_type === approved.actor_type &&
    live.actor_id === approved.actor_id &&
    live.executor_session_id === executorSessionId &&
    live.director_session_id === approved.director_session_id;
}

function successorMatchesRecoverableBase(
  live: SemanticEntryExpectation,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
): boolean {
  return live.version === 1 &&
    JSON.stringify(live.tags) === JSON.stringify(action.inherited_tags) &&
    live.injection_priority === action.approved_successor.injection_priority &&
    live.foundational === action.approved_successor.foundational &&
    live.metadata_json === action.approved_successor.metadata_json;
}

export interface SupersedeRecoveryInspection {
  action_id: string;
  state: 'COMPLETE' | 'RECOVERABLE' | 'NOT_RECOVERABLE';
  violations: string[];
  executor_session_id: string | null;
}

function inspectSupersedeRecoveryState(
  db: Database,
  plan: SemanticPlan,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  barrier: z.infer<typeof semanticBarrierSchema>,
): SupersedeRecoveryInspection {
  const predecessor = readSemanticEntry(db, action.expected_before.entry_id);
  const successor = readSemanticEntry(db, action.expected_successor_entry_id);
  const violations: string[] = [];
  const executorSessionId = successor?.executor_session_id ?? null;
  const lineageRows = queryAll<{ id: number; contribution_type: string; source_session_id: string | null }>(db,
    `SELECT sl.id, sl.contribution_type, sl.source_session_id
       FROM state_lineage sl
       JOIN state_entries successor ON successor.id = sl.synthesized_state_entry_id
       JOIN state_entries predecessor ON predecessor.id = sl.source_state_entry_id
      WHERE successor.entry_id = ? AND predecessor.entry_id = ?
      ORDER BY sl.id`,
    action.expected_successor_entry_id,
    action.expected_before.entry_id,
  );
  const predecessorValid = predecessor !== null && predecessorMatchesApprovedTransition(
    action.expected_before,
    predecessor,
    action.approved_predecessor_after,
  );
  const successorCoreValid = successor !== null && executorSessionId !== null && successorCoreMatchesApproved(
    successor,
    action,
    executorSessionId,
  );
  const lineageValid = lineageRows.length === 1 &&
    lineageRows[0]!.id > barrier.state_lineage_max_id &&
    lineageRows[0]!.contribution_type === 'primary' &&
    lineageRows[0]!.source_session_id === plan.executor_authority.expected_audit_session_id;
  const successorCount = queryGet<{ cnt: number }>(db,
    `SELECT COUNT(*) AS cnt FROM state_entries
      WHERE supersedes_id = (SELECT id FROM state_entries WHERE entry_id = ?)`,
    action.expected_before.entry_id,
  )?.cnt ?? 0;
  const currentProfileCount = queryGet<{ cnt: number }>(db,
    `SELECT COUNT(*) AS cnt FROM state_entries
      WHERE type = 'agent_state' COLLATE BINARY AND section IS 'Performance Patterns'
        AND subject_type IS 'agent' AND subject_id IS ? AND invalid_at IS NULL`,
    AGENT_IDENTITY_TARGET,
  )?.cnt ?? 0;
  const evidenceIds = (table: 'state_history' | 'write_audit_log', foreignKey: 'state_entry_id' | 'target_state_entry_id'): number[] =>
    queryAll<{ id: number }>(db,
      `SELECT evidence.id FROM ${quoteIdentifier(table)} evidence
        JOIN state_entries entry ON entry.id = evidence.${quoteIdentifier(foreignKey)}
       WHERE evidence.id > ? AND entry.entry_id IN (?, ?)
       ORDER BY evidence.id`,
      table === 'state_history' ? barrier.state_history_max_id : barrier.write_audit_log_max_id,
      action.expected_before.entry_id,
      action.expected_successor_entry_id,
    ).map(row => row.id);
  const evidence = {
    successor_entry_id: action.expected_successor_entry_id,
    history_ids: evidenceIds('state_history', 'state_entry_id'),
    audit_ids: evidenceIds('write_audit_log', 'target_state_entry_id'),
  };
  const baseEvidenceValid = validateSupersedeBaseEvidenceFootprint(db, action, evidence, plan);
  const completeEvidenceValid = validateSupersedeEvidenceFootprint(db, action, evidence, plan);
  if (!predecessorValid) violations.push('predecessor transition mismatch');
  if (!successorCoreValid) violations.push('successor core/provenance mismatch');
  if (!lineageValid) violations.push('primary lineage mismatch');
  if (successorCount !== 1) violations.push('successor count mismatch');
  if (currentProfileCount !== 1) violations.push('current target profile count mismatch');

  const complete = successor !== null && executorSessionId !== null && entryMatchesTemplate(
    successor,
    action.approved_successor,
    executorSessionId,
  );
  if (complete && !completeEvidenceValid) {
    violations.push('complete supersession evidence mismatch');
  } else if (!complete && !baseEvidenceValid) {
    violations.push('base supersession evidence mismatch');
  }
  const recoverable = violations.length === 0 && successor !== null &&
    successorMatchesRecoverableBase(successor, action) && !complete && baseEvidenceValid;
  return {
    action_id: action.action_id,
    state: complete && violations.length === 0 ? 'COMPLETE' : recoverable ? 'RECOVERABLE' : 'NOT_RECOVERABLE',
    violations,
    executor_session_id: executorSessionId,
  };
}

export function inspectSupersedeRecovery(input: {
  semanticPlanBytes: Uint8Array;
  approvedSemanticPlanSha256: string;
  targetsBytes: Uint8Array;
  actionId: string;
}): SupersedeRecoveryInspection {
  const planArtifact = parseSemanticPlan(input.semanticPlanBytes);
  if (planArtifact.sha256 !== input.approvedSemanticPlanSha256) {
    throw new AgentIdentityValidationError('approved semantic-plan digest mismatch');
  }
  const targetsArtifact = parseTargetsManifest(input.targetsBytes);
  validateSemanticPlanAgainstTargets(planArtifact.value, targetsArtifact.value);
  const action = planArtifact.value.actions.find(candidate => candidate.action_id === input.actionId);
  if (!action || action.disposition !== 'SUPERSEDE') {
    throw new AgentIdentityValidationError('recovery inspection requires an approved SUPERSEDE action');
  }
  const target = targetsArtifact.value.projects.find(project => project.project_name === action.project_name)!;
  const barrier = planArtifact.value.semantic_barriers.find(candidate => candidate.project_name === action.project_name)!;
  const connection = openExistingDatabaseReadOnlyForVerification({ path: action.db_path, kind: 'project' });
  try {
    inspectOpenDatabaseForExactSnapshot(connection, {
      expectedProjectUuid: action.project_uuid,
      expectedSchemaVersion: target.expected_schema_version,
    });
    return inspectSupersedeRecoveryState(connection.db, planArtifact.value, action, barrier);
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

export function verifySemanticDatabase(input: {
  semanticPlanBytes: Uint8Array;
  approvedSemanticPlanSha256: string;
  semanticResultsBytes: Uint8Array;
  targetsBytes: Uint8Array;
}): SemanticVerificationResult {
  const planArtifact = parseSemanticPlan(input.semanticPlanBytes);
  if (planArtifact.sha256 !== input.approvedSemanticPlanSha256) {
    throw new AgentIdentityValidationError('approved semantic-plan digest mismatch');
  }
  const resultsArtifact = parseSemanticResults(input.semanticResultsBytes);
  const targetsArtifact = parseTargetsManifest(input.targetsBytes);
  validateSemanticPlanAgainstTargets(planArtifact.value, targetsArtifact.value);
  if (resultsArtifact.value.semantic_plan_sha256 !== planArtifact.sha256) {
    throw new AgentIdentityValidationError('semantic results bind a different plan digest');
  }
  if (JSON.stringify(resultsArtifact.value.director_attribution) !== JSON.stringify(planArtifact.value.director_attribution)) {
    throw new AgentIdentityValidationError('semantic results attribution does not match approved authority');
  }
  const targetsByName = new Map(targetsArtifact.value.projects.map(project => [project.project_name, project]));
  const resultById = new Map(resultsArtifact.value.results.map(result => [result.action_id, result]));
  if (resultById.size !== planArtifact.value.actions.length || resultsArtifact.value.results.length !== planArtifact.value.actions.length) {
    throw new AgentIdentityValidationError('semantic results must contain exactly one result per approved action');
  }

  const violations: string[] = [];
  const recoveryRequiredActionIds: string[] = [];
  const beforeBarrierByProject = new Map(planArtifact.value.semantic_barriers.map(barrier => [barrier.project_name, barrier]));
  const afterBarrierByProject = new Map(resultsArtifact.value.barrier_after.map(barrier => [barrier.project_name, barrier]));
  if (afterBarrierByProject.size !== APPROVED_AGENT_IDENTITY_PROJECTS.length) {
    throw new AgentIdentityValidationError('semantic results require one unique after-barrier per approved project');
  }
  const expectedHistory = new Map<string, Set<number>>();
  const expectedAudit = new Map<string, Set<number>>();
  const expectedLineage = new Map<string, Set<number>>();
  const expectedCreatedEntries = new Map<string, Set<string>>();
  const setFor = <T>(map: Map<string, Set<T>>, project: string): Set<T> => {
    let set = map.get(project);
    if (!set) {
      set = new Set<T>();
      map.set(project, set);
    }
    return set;
  };
  const connections = new Map<string, ExactSnapshotConnection>();
  try {
    for (const action of planArtifact.value.actions) {
      const result = resultById.get(action.action_id);
      if (!result || result.disposition !== action.disposition || result.project_name !== action.project_name) {
        violations.push(`${action.action_id}: missing or mismatched result`);
        continue;
      }
      let connection = connections.get(action.db_path);
      if (!connection) {
        connection = openExistingDatabaseReadOnlyForVerification({ path: action.db_path, kind: 'project' });
        const target = targetsByName.get(action.project_name)!;
        inspectOpenDatabaseForExactSnapshot(connection, {
          expectedProjectUuid: action.project_uuid,
          expectedSchemaVersion: target.expected_schema_version,
        });
        connections.set(action.db_path, connection);
      }
      const db = connection.db;
      const beforeBarrier = beforeBarrierByProject.get(action.project_name)!;
      const projectHistory = setFor(expectedHistory, action.project_name);
      const projectAudit = setFor(expectedAudit, action.project_name);
      for (const id of result.history_ids) {
        if (id <= beforeBarrier.state_history_max_id || projectHistory.has(id)) {
          violations.push(`${action.action_id}: history evidence is stale or reused`);
        }
        projectHistory.add(id);
      }
      for (const id of result.audit_ids) {
        if (id <= beforeBarrier.write_audit_log_max_id || projectAudit.has(id)) {
          violations.push(`${action.action_id}: audit evidence is stale or reused`);
        }
        projectAudit.add(id);
      }

      if (action.disposition === 'UPDATE' && result.disposition === 'UPDATE') {
        const live = readSemanticEntry(db, action.expected_after.entry_id);
        if (JSON.stringify(result.before) !== JSON.stringify(action.expected_before)) {
          violations.push(`${action.action_id}: result before-state mismatch`);
        }
        if (JSON.stringify(result.after) !== JSON.stringify(action.expected_after) || JSON.stringify(live) !== JSON.stringify(action.expected_after)) {
          violations.push(`${action.action_id}: live/result UPDATE state mismatch`);
        }
        if (!validateUpdateEvidenceFootprint(db, action, result, planArtifact.value)) {
          violations.push(`${action.action_id}: governed UPDATE evidence footprint mismatch`);
        }
      } else if (action.disposition === 'SUPERSEDE' && result.disposition === 'SUPERSEDE') {
        if (result.successor_entry_id !== action.expected_successor_entry_id) {
          violations.push(`${action.action_id}: result successor does not match approved successor ID`);
        }
        const predecessor = readSemanticEntry(db, action.expected_before.entry_id);
        const successor = readSemanticEntry(db, action.expected_successor_entry_id);
        const lineageRows = successor === null ? [] : queryAll<{ id: number; contribution_type: string; source_session_id: string | null }>(db,
          `SELECT sl.id, sl.contribution_type, sl.source_session_id
             FROM state_lineage sl
             JOIN state_entries successor ON successor.id = sl.synthesized_state_entry_id
             JOIN state_entries predecessor ON predecessor.id = sl.source_state_entry_id
            WHERE successor.entry_id = ? AND predecessor.entry_id = ?
            ORDER BY sl.id`,
          action.expected_successor_entry_id,
          action.expected_before.entry_id,
        );
        const lineageValid = lineageRows.length === 1 &&
          lineageRows[0]!.id === result.lineage.id &&
          lineageRows[0]!.contribution_type === 'primary' &&
          lineageRows[0]!.source_session_id === planArtifact.value.executor_authority.expected_audit_session_id;
        const predecessorValid = predecessor !== null && predecessorMatchesApprovedTransition(
          action.expected_before,
          predecessor,
          action.approved_predecessor_after,
        );
        const successorCoreValid = successor !== null && successorCoreMatchesApproved(
          successor,
          action,
          resultsArtifact.value.executor_session_id,
        );
        const successorComplete = successor !== null && successor.invalid_at === null && entryMatchesTemplate(
          successor,
          action.approved_successor,
          resultsArtifact.value.executor_session_id,
        );
        const successorCount = queryGet<{ cnt: number }>(db,
          `SELECT COUNT(*) AS cnt FROM state_entries
            WHERE supersedes_id = (SELECT id FROM state_entries WHERE entry_id = ?)`,
          action.expected_before.entry_id,
        )?.cnt ?? 0;
        const currentProfileCount = queryGet<{ cnt: number }>(db,
          `SELECT COUNT(*) AS cnt FROM state_entries
            WHERE type = ? COLLATE BINARY AND section IS ?
              AND subject_type IS ? AND subject_id IS ? AND invalid_at IS NULL`,
          action.approved_successor.type,
          action.approved_successor.section,
          action.approved_successor.subject_type,
          action.approved_successor.subject_id,
        )?.cnt ?? 0;
        if (!predecessorValid || !successorCoreValid || !lineageValid || successorCount !== 1 || currentProfileCount !== 1) {
          violations.push(`${action.action_id}: predecessor/successor/lineage mismatch`);
        }
        const baseEvidenceValid = validateSupersedeBaseEvidenceFootprint(db, action, result, planArtifact.value);
        const completeEvidenceValid = validateSupersedeEvidenceFootprint(db, action, result, planArtifact.value);
        const liveRecovery = inspectSupersedeRecoveryState(db, planArtifact.value, action, beforeBarrier);
        const narrowlyRecoverable = liveRecovery.state === 'RECOVERABLE';
        if (
          narrowlyRecoverable
        ) {
          violations.push(`${action.action_id}: supersede follow-up metadata incomplete`);
          recoveryRequiredActionIds.push(action.action_id);
        } else if (successorComplete && (!result.follow_up_complete || result.status === 'SUPERSEDED_METADATA_INCOMPLETE')) {
          violations.push(`${action.action_id}: supersede result incorrectly reports incomplete follow-up`);
        } else if (!successorComplete && !narrowlyRecoverable) {
          violations.push(`${action.action_id}: supersession is neither complete nor narrowly recoverable`);
        }
        if (
          JSON.stringify(result.before) !== JSON.stringify(action.expected_before) ||
          JSON.stringify(result.predecessor_after) !== JSON.stringify(predecessor) ||
          JSON.stringify(result.successor_after) !== JSON.stringify(successor) ||
          result.lineage.predecessor_entry_id !== action.expected_before.entry_id ||
          result.lineage.successor_entry_id !== action.expected_successor_entry_id ||
          !result.lineage.exists
        ) {
          violations.push(`${action.action_id}: semantic result does not match live supersession`);
        }
        const lineageSet = setFor(expectedLineage, action.project_name);
        if (result.lineage.id <= beforeBarrier.state_lineage_max_id || lineageSet.has(result.lineage.id)) {
          violations.push(`${action.action_id}: lineage evidence is stale or reused`);
        }
        lineageSet.add(result.lineage.id);
        setFor(expectedCreatedEntries, action.project_name).add(action.expected_successor_entry_id);
        const expectedEvidenceValid = result.status === 'SUPERSEDED_METADATA_INCOMPLETE'
          ? baseEvidenceValid
          : completeEvidenceValid;
        if (!expectedEvidenceValid) {
          violations.push(`${action.action_id}: governed SUPERSEDE evidence footprint mismatch`);
        }
      } else if (action.disposition === 'BOOTSTRAP' && result.disposition === 'BOOTSTRAP') {
        const live = readSemanticEntry(db, result.created_entry_id);
        if (
          result.created_entry_id !== action.candidate_key ||
          result.before !== null ||
          !live ||
          live.invalid_at !== null ||
          !entryMatchesTemplate(live, action.approved_entry, resultsArtifact.value.executor_session_id) ||
          JSON.stringify(result.after) !== JSON.stringify(live)
        ) {
          violations.push(`${action.action_id}: live/result BOOTSTRAP state mismatch`);
        }
        if (semanticAbsenceGuardCount(db, action.absence_guard) !== 1) {
          violations.push(`${action.action_id}: bootstrap guard does not resolve to exactly the approved created entry`);
        }
        if (!validateBootstrapEvidenceFootprint(db, action, result, planArtifact.value)) {
          violations.push(`${action.action_id}: governed BOOTSTRAP evidence footprint mismatch`);
        }
        setFor(expectedCreatedEntries, action.project_name).add(result.created_entry_id);
      } else if (action.disposition === 'NO_ACTION' && result.disposition === 'NO_ACTION') {
        const expected = action.expected_before;
        const live = expected
          ? readSemanticEntry(db, expected.entry_id)
          : readSemanticEntry(db, action.absence_entry_id!);
        const absenceGuardCount = action.absence_guard
          ? semanticAbsenceGuardCount(db, action.absence_guard)
          : null;
        if (
          (expected !== null && JSON.stringify(live) !== JSON.stringify(expected)) ||
          (expected === null && live !== null) ||
          (expected === null && absenceGuardCount !== action.absence_guard!.expected_before_count) ||
          JSON.stringify(result.before) !== JSON.stringify(expected) ||
          JSON.stringify(result.after) !== JSON.stringify(live)
        ) {
          violations.push(`${action.action_id}: NO_ACTION current-state mismatch`);
        }
        if (result.history_ids.length !== 0 || result.audit_ids.length !== 0) {
          violations.push(`${action.action_id}: NO_ACTION result contains write evidence`);
        }
      }
    }

    for (const projectName of APPROVED_AGENT_IDENTITY_PROJECTS) {
      const before = beforeBarrierByProject.get(projectName)!;
      const after = afterBarrierByProject.get(projectName);
      const connection = [...connections.values()].find(item => comparablePath(item.path) === comparablePath(before.db_path)) ??
        openExistingDatabaseReadOnlyForVerification({ path: before.db_path, kind: 'project' });
      if (!connections.has(before.db_path)) connections.set(before.db_path, connection);
      const liveBarrier = readSemanticBarrier(connection.db, before);
      if (!after || JSON.stringify(after) !== JSON.stringify(liveBarrier)) {
        violations.push(`${projectName}: semantic after-barrier does not match live database`);
      }
      const approvedCreateCount = planArtifact.value.actions.filter(action =>
        action.project_name === projectName &&
        (action.disposition === 'SUPERSEDE' || action.disposition === 'BOOTSTRAP')
      ).length;
      if (
        after &&
        after.project_entry_sequence !== before.project_entry_sequence + approvedCreateCount
      ) {
        violations.push(`${projectName}: semantic entry sequence does not match approved creates`);
      }
      if (!sameNumberSet(idsAboveBarrier(connection.db, 'state_history', before.state_history_max_id), expectedHistory.get(projectName) ?? [])) {
        violations.push(`${projectName}: semantic state_history delta contains missing or unapproved rows`);
      }
      if (!sameNumberSet(idsAboveBarrier(connection.db, 'write_audit_log', before.write_audit_log_max_id), expectedAudit.get(projectName) ?? [])) {
        violations.push(`${projectName}: semantic write_audit_log delta contains missing or unapproved rows`);
      }
      if (!sameNumberSet(idsAboveBarrier(connection.db, 'state_lineage', before.state_lineage_max_id), expectedLineage.get(projectName) ?? [])) {
        violations.push(`${projectName}: semantic state_lineage delta contains missing or unapproved rows`);
      }
      const expectedEntryIds = expectedCreatedEntries.get(projectName) ?? new Set<string>();
      const expectedInternalIds = new Set<number>();
      for (const entryId of expectedEntryIds) {
        const row = queryGet<{ id: number }>(connection.db, 'SELECT id FROM state_entries WHERE entry_id = ?', entryId);
        if (row) expectedInternalIds.add(row.id);
      }
      if (!sameNumberSet(idsAboveBarrier(connection.db, 'state_entries', before.state_entries_max_id), expectedInternalIds)) {
        violations.push(`${projectName}: semantic state_entries delta contains missing or unapproved rows`);
      }
      const approvedUpdatedIds = planArtifact.value.actions
        .filter((action): action is Extract<SemanticAction, { disposition: 'UPDATE' }> =>
          action.project_name === projectName &&
          action.disposition === 'UPDATE' &&
          action.candidate_class === 'session_performance'
        )
        .map(action => action.expected_after.entry_id);
      if (currentSingleAgentSessionPerformanceIds(connection.db, AGENT_IDENTITY_SOURCE).length !== 0) {
        violations.push(`${projectName}: source Session Performance variants remain after execution`);
      }
      const targetSessionPerformanceIds = currentSingleAgentSessionPerformanceIds(
        connection.db,
        AGENT_IDENTITY_TARGET,
      );
      if (!sameSortedStrings(targetSessionPerformanceIds, approvedUpdatedIds)) {
        violations.push(`${projectName}: target Session Performance census mismatch after execution`);
      }
    }
  } finally {
    for (const connection of connections.values()) closeExactSnapshotConnection(connection);
  }
  return {
    passed: violations.length === 0,
    semanticPlanSha256: planArtifact.sha256,
    violations: [...new Set(violations)],
    recoveryRequiredActionIds: [...new Set(recoveryRequiredActionIds)].sort(compareText),
  };
}

export const RehearsalReportSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_REHEARSAL_REPORT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  plan_sha256: hashSchema,
  representative_project: z.literal(AGENT_IDENTITY_REPRESENTATIVE),
  rehearsal_database_path: absolutePathSchema,
  initial_snapshot_sha256: hashSchema,
  lifecycle: z.tuple([
    z.literal('APPLIED'),
    z.literal('VERIFY_PASS'),
    z.literal('ALREADY_APPLIED'),
    z.literal('ROLLED_BACK'),
    z.literal('ALREADY_ROLLED_BACK'),
    z.literal('APPLIED'),
    z.literal('VERIFY_PASS'),
  ]),
  protected_fresh_unchanged: z.literal(true),
  status: z.literal('PASS'),
}).strict();

export type RehearsalReport = z.infer<typeof RehearsalReportSchema>;

function ensureSafeRehearsalPath(path: string, plan: StructuredPlan): string {
  const real = validateExistingRegularFileRealpath(path);
  const comparable = comparablePath(real);
  const forbidden = plan.projects.flatMap(project => [project.db_path, project.snapshot_path])
    .concat(plan.federation_snapshot.source_path, plan.federation_snapshot.snapshot_path)
    .map(comparablePath);
  if (forbidden.includes(comparable)) {
    throw new AgentIdentityValidationError('rehearsal path resolves to a live or pinned database');
  }
  const parts = resolve(real).split(/[\\/]+/u).map(part => part.toLowerCase());
  if (parts.includes('.state') || parts.includes('.sams')) {
    throw new AgentIdentityValidationError('rehearsal path is inside a live database directory');
  }
  return real;
}

function recordTransactionAttempt(
  operation: 'apply' | 'rollback',
  transaction: ApplyTransactionResult | RollbackTransactionResult,
  project: StructuredProjectPlan,
  planSha256: string,
  directory: string,
): RecordedAttempt {
  let outcome: NewAttemptResultInput['outcome'];
  let reapplyEligible = false;
  if (operation === 'apply') {
    outcome = transaction.databaseChanges > 0 ? 'APPLIED' : 'ALREADY_APPLIED';
  } else {
    outcome = transaction.databaseChanges > 0 ? 'ROLLED_BACK' : 'ALREADY_ROLLED_BACK';
    reapplyEligible = (transaction as RollbackTransactionResult).reapplyEligible;
  }
  const result = createAttemptResult({
    operation,
    outcome,
    project_name: project.project_name,
    project_uuid: project.project_uuid,
    plan_sha256: planSha256,
    snapshot_sha256: project.snapshot_sha256,
    before_state: transaction.beforeState,
    after_state: transaction.afterState,
    database_changes: transaction.databaseChanges,
    reapply_eligible: reapplyEligible,
  });
  return { result, path: writeImmutableAttemptResult(directory, result) };
}

function verifyStructuredProjectAgainst(
  project: StructuredProjectPlan,
  planSha256: string,
  resultDirectory: string,
  rollbackResultDirectory: string,
): StructuredVerificationResult {
  const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
  try {
    validateLiveProjectConnection(connection, project);
    const classification = classifyProjectState(connection, project);
    const violations = [...classification.reasons];
    if (classification.state !== 'APPLIED') violations.push(`identity state is ${classification.state}, expected APPLIED`);
    violations.push(...assertAppliedRowsPreserveOtherFields(connection, project));
    const affinity = queryActualAffinity(connection);
    if (JSON.stringify(affinity) !== JSON.stringify(project.expected_agent_task_affinity)) {
      violations.push('agent_task_affinity target projection mismatch');
    }
    const sourceAffinityCount = queryGet<{ cnt: number }>(
      connection.db,
      'SELECT COUNT(*) AS cnt FROM agent_task_affinity WHERE agent_id = ? COLLATE NOCASE',
      AGENT_IDENTITY_SOURCE,
    )?.cnt ?? 0;
    if (sourceAffinityCount !== 0) violations.push('source agent_task_affinity groups remain');
    const rawProvenance = computeRawProvenanceProjections(connection);
    if (JSON.stringify(rawProvenance) !== JSON.stringify(project.raw_provenance)) {
      violations.push('raw provenance projection changed');
    }
    if (!hasCurrentApplyEvidence(resultDirectory, rollbackResultDirectory, project, planSha256)) {
      violations.push('no current immutable apply result evidence after the latest rollback result');
    }
    return {
      passed: violations.length === 0,
      projectName: project.project_name,
      identityState: classification.state,
      violations: [...new Set(violations)],
      classification,
      affinity,
      rawProvenance,
    };
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function comparePreExistingRawRows(snapshotDb: Database, liveDb: Database): string[] {
  const violations: string[] = [];
  for (const spec of RAW_PROVENANCE_SPECS) {
    const columnsSql = spec.columns.map(quoteIdentifier).join(', ');
    const snapshotRows = queryAll<Record<string, unknown>>(
      snapshotDb,
      `SELECT ${columnsSql} FROM ${quoteIdentifier(spec.table)} ORDER BY id`,
    );
    if (snapshotRows.length === 0) continue;
    const ids = snapshotRows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    const liveRows = queryAll<Record<string, unknown>>(
      liveDb,
      `SELECT ${columnsSql} FROM ${quoteIdentifier(spec.table)} WHERE id IN (${placeholders}) ORDER BY id`,
      ...ids as SQLQueryBindings[],
    );
    const stableRows = (rows: Record<string, unknown>[]): unknown[][] => rows.map(row =>
      spec.columns.map(column => stableValue(row[column])),
    );
    if (JSON.stringify(stableRows(liveRows)) !== JSON.stringify(stableRows(snapshotRows))) {
      violations.push(`${spec.name}: one or more pre-existing protected rows changed or disappeared`);
    }
  }
  return violations;
}

/**
 * Full-stage structured verification. Unlike the immediate verifier, it allows
 * approved append-only semantic activity while requiring every pre-existing
 * protected raw-identity row from the pinned snapshot to remain byte-logically
 * unchanged.
 */
export async function verifyFullStructuredProject(
  options: AuthorityArtifacts & {
    projectName: string;
    resultDirectory: string;
    rollbackResultDirectory: string;
  },
): Promise<StructuredVerificationResult> {
  const plan = await validatePlanAuthority(options);
  const project = findProject(plan, options.projectName);
  const live = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
  const snapshot = openExistingDatabaseReadOnlyForVerification({ path: project.snapshot_path, kind: 'project' });
  try {
    validateLiveProjectConnection(live, project);
    inspectOpenDatabaseForExactSnapshot(snapshot, {
      sourceAgentId: AGENT_IDENTITY_SOURCE,
      expectedProjectUuid: project.project_uuid,
      expectedSchemaVersion: project.expected_schema_version,
    });
    const classification = classifyProjectState(live, project);
    const violations = [...classification.reasons];
    if (classification.state !== 'APPLIED') violations.push(`identity state is ${classification.state}, expected APPLIED`);
    violations.push(...assertAppliedRowsPreserveOtherFields(live, project));
    const affinity = queryActualAffinity(live);
    if (JSON.stringify(affinity) !== JSON.stringify(project.expected_agent_task_affinity)) {
      violations.push('agent_task_affinity target projection mismatch');
    }
    const sourceAffinityCount = queryGet<{ cnt: number }>(
      live.db,
      'SELECT COUNT(*) AS cnt FROM agent_task_affinity WHERE agent_id = ? COLLATE NOCASE',
      AGENT_IDENTITY_SOURCE,
    )?.cnt ?? 0;
    if (sourceAffinityCount !== 0) violations.push('source agent_task_affinity groups remain');
    violations.push(...comparePreExistingRawRows(snapshot.db, live.db));
    if (!hasCurrentApplyEvidence(
      options.resultDirectory,
      options.rollbackResultDirectory,
      project,
      options.approvedPlanSha256,
    )) {
      violations.push('no current immutable apply result evidence after the latest rollback result');
    }
    return {
      passed: violations.length === 0,
      projectName: project.project_name,
      identityState: classification.state,
      violations: [...new Set(violations)],
      classification,
      affinity,
      rawProvenance: computeRawProvenanceProjections(live),
    };
  } finally {
    closeExactSnapshotConnection(snapshot);
    closeExactSnapshotConnection(live);
  }
}

export async function runRepresentativeRehearsal(input: AuthorityArtifacts & {
  rehearsalDatabasePath: string;
  resultDirectory: string;
  rollbackResultDirectory: string;
}): Promise<RehearsalReport> {
  const plan = await validatePlanAuthority(input);
  const sourceProject = findProject(plan, AGENT_IDENTITY_REPRESENTATIVE);
  const rehearsalPath = ensureSafeRehearsalPath(input.rehearsalDatabasePath, plan);
  if (sha256ExactFile(rehearsalPath) !== sourceProject.snapshot_sha256) {
    throw new AgentIdentityValidationError('representative clone does not exactly match the pinned snapshot');
  }
  const project: StructuredProjectPlan = { ...sourceProject, db_path: rehearsalPath };
  const lifecycle: RehearsalReport['lifecycle'][number][] = [];

  const firstApply = applyProjectIdentityTransaction(project);
  recordTransactionAttempt('apply', firstApply, project, input.approvedPlanSha256, input.resultDirectory);
  lifecycle.push('APPLIED');
  const firstVerify = verifyStructuredProjectAgainst(
    project,
    input.approvedPlanSha256,
    input.resultDirectory,
    input.rollbackResultDirectory,
  );
  if (!firstVerify.passed) throw new AgentIdentityValidationError(`rehearsal verification failed: ${firstVerify.violations.join('; ')}`);
  lifecycle.push('VERIFY_PASS');

  const secondApply = applyProjectIdentityTransaction(project);
  recordTransactionAttempt('apply', secondApply, project, input.approvedPlanSha256, input.resultDirectory);
  if (secondApply.databaseChanges !== 0) throw new AgentIdentityValidationError('second rehearsal apply was not a no-op');
  lifecycle.push('ALREADY_APPLIED');

  const firstRollback = rollbackProjectIdentityTransaction(project);
  recordTransactionAttempt('rollback', firstRollback, project, input.approvedPlanSha256, input.rollbackResultDirectory);
  lifecycle.push('ROLLED_BACK');
  const secondRollback = rollbackProjectIdentityTransaction(project);
  recordTransactionAttempt('rollback', secondRollback, project, input.approvedPlanSha256, input.rollbackResultDirectory);
  if (secondRollback.databaseChanges !== 0) throw new AgentIdentityValidationError('second rehearsal rollback was not a no-op');
  lifecycle.push('ALREADY_ROLLED_BACK');

  const reapply = applyProjectIdentityTransaction(project);
  recordTransactionAttempt('apply', reapply, project, input.approvedPlanSha256, input.resultDirectory);
  lifecycle.push('APPLIED');
  const finalVerify = verifyStructuredProjectAgainst(
    project,
    input.approvedPlanSha256,
    input.resultDirectory,
    input.rollbackResultDirectory,
  );
  if (!finalVerify.passed) throw new AgentIdentityValidationError(`final rehearsal verification failed: ${finalVerify.violations.join('; ')}`);
  lifecycle.push('VERIFY_PASS');

  const finalConnection = openExistingDatabaseReadOnlyForVerification({ path: rehearsalPath, kind: 'project' });
  try {
    const freshExpected = sourceProject.protected_exact_agent_ids['principal-partner-fresh'] ?? 0;
    if (
      countExactAgent(finalConnection.db, 'principal-partner-fresh') !== freshExpected ||
      countNoCaseAgent(finalConnection.db, 'principal-partner-fresh') !== freshExpected
    ) {
      throw new AgentIdentityValidationError('representative Fresh row changed during rehearsal');
    }
  } finally {
    closeExactSnapshotConnection(finalConnection);
  }

  return RehearsalReportSchema.parse({
    format_version: AGENT_IDENTITY_REHEARSAL_REPORT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    plan_sha256: input.approvedPlanSha256,
    representative_project: AGENT_IDENTITY_REPRESENTATIVE,
    rehearsal_database_path: rehearsalPath,
    initial_snapshot_sha256: sourceProject.snapshot_sha256,
    lifecycle,
    protected_fresh_unchanged: true,
    status: 'PASS',
  });
}

export function parseRehearsalReport(bytes: Uint8Array): ExactJsonArtifact<RehearsalReport> {
  return parseExactJson(bytes, RehearsalReportSchema, 'rehearsal-report.json');
}

/** Atomic exact-byte artifact writer for CP-060 run-directory files. */
export function writeExactArtifactAtomically(path: string, bytes: Uint8Array): void {
  if (existsSync(path)) throw new AgentIdentityValidationError(`Artifact already exists: ${path}`);
  const directory = validateResultDirectory(resolve(path, '..'));
  const finalPath = join(directory, resolve(path).split(/[\\/]+/u).at(-1)!);
  const tempPath = `${finalPath}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx');
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (existsSync(finalPath)) throw new AgentIdentityValidationError(`Artifact already exists: ${finalPath}`);
    renameSync(tempPath, finalPath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve original */ }
    }
    try { if (existsSync(tempPath)) unlinkSync(tempPath); } catch { /* preserve original */ }
    throw error;
  }
}
