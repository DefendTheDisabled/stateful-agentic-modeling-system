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
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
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
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import matter from 'gray-matter';
import { z } from 'zod';
import { COMPACT_SUMMARY_PASSTHROUGH_TOKENS, CONFIDENCE_CONTRADICTION_FACTOR } from '../constants.js';
import { RETIREMENT_FIELD_ORDER, encodeHistoryValue } from '../write/history.js';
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
export const AGENT_IDENTITY_TARGETS_FORMAT_VERSION = 3;
export const AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION = 2;
export const AGENT_IDENTITY_PLAN_FORMAT_VERSION = 3;
export const AGENT_IDENTITY_RESULT_FORMAT_VERSION = 2;
export const AGENT_IDENTITY_SOURCE = 'principal-partner';
export const AGENT_IDENTITY_TARGET = 'partner-opus';
export const AGENT_IDENTITY_REPRESENTATIVE = 'context-management';

export const APPROVED_AGENT_IDENTITY_PROJECTS = [
  'agentic-design',
  'context-management',
  'opencode-pr',
  'state-model',
] as const;

export const APPROVED_STRUCTURED_SOURCE_COUNTS = {
  'state-model': 35,
  'opencode-pr': 22,
  'context-management': 78,
  'agentic-design': 3,
} as const satisfies Record<ApprovedAgentIdentityProject, number>;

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

/** The sole approved legacy Session Performance row whose identity exists only in tags. */
export const APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE = {
  project_name: 'state-model',
  suffix: 374,
  source_tag: AGENT_IDENTITY_SOURCE,
} as const;

/** The sole approved identity-only UPDATE whose stored hash predates current normalization. */
export const APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE = {
  project_name: 'state-model',
  project_uuid: 'ce0182a2-5f0f-46a0-b1e6-f595542ca501',
  suffix: 486,
  entry_id: 'ce0182a2-5f0f-46a0-b1e6-f595542ca501:486',
  stored_content_hash: '7d8336a19d548dec8d32ab86194dbc3a0472fe3b284628eb14cf9e7dd7a0f05d',
  normalized_content_hash: '790968a6857156f85246af7cc55b5ba54cbe55b1c707629223d9e65b3d72047a',
  before_subject_type: 'agent',
  before_subject_id: 'Principal-Partner',
  before_tags: [
    'agent-performance',
    'session-performance',
    AGENT_IDENTITY_SOURCE,
    'associate-chatgpt',
    'cp-052',
    'cp-053',
    'verification-discipline',
  ],
  after_tags: [
    'agent-performance',
    'session-performance',
    AGENT_IDENTITY_TARGET,
    'associate-chatgpt',
    'cp-052',
    'cp-053',
    'verification-discipline',
  ],
} as const;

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
const stableFileIdentitySchema = z.object({
  dev: z.string().regex(/^\d+$/u),
  ino: z.string().regex(/^[1-9]\d*$/u),
}).strict();
export const ProtectedSessionAgentPreimageSchema = z.object({
  id: z.number().int().positive(),
  session_id: z.string().min(1),
  agent_id: z.enum([AGENT_IDENTITY_TARGET, 'partner-gpt', 'principal-partner-fresh']),
  agent_role: z.string().nullable(),
  task_type: z.string().nullable(),
  task_description: z.string().nullable(),
  quality_rating: z.string().nullable(),
  notes: z.string().nullable(),
  created_at: z.string().min(1),
}).strict();

const targetProjectSchema = z.object({
  project_name: z.string().min(1),
  project_root: absolutePathSchema,
  db_path: absolutePathSchema,
  project_uuid: z.string().uuid(),
  expected_schema_version: z.number().int().positive(),
  expected_source_count: z.number().int().positive(),
  expected_preexisting_target_count: z.number().int().nonnegative(),
  protected_agent_id_counts: countRecordSchema,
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
  source_file_identity: stableFileIdentitySchema,
  snapshot_path: absolutePathSchema,
  snapshot_sha256: hashSchema,
  schema_version: z.number().int().positive(),
  source_exact_count: z.number().int().nonnegative(),
  source_case_insensitive_count: z.number().int().nonnegative(),
  protected_session_agent_preimages: z.array(ProtectedSessionAgentPreimageSchema),
}).strict();

const federationSnapshotSchema = z.object({
  source_path: absolutePathSchema,
  source_file_identity: stableFileIdentitySchema,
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
  source_file_identity: stableFileIdentitySchema,
  project_uuid: z.string().uuid(),
  expected_schema_version: z.number().int().positive(),
  expected_source_count: z.number().int().positive(),
  expected_source_case_insensitive_count: z.number().int().positive(),
  expected_preexisting_target_count: z.number().int().nonnegative(),
  protected_agent_id_counts: countRecordSchema,
  protected_session_agent_preimages: z.array(ProtectedSessionAgentPreimageSchema),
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
  semantic_plan_sha256: hashSchema,
  semantic_execution_input_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  frozen_markdown_baseline_sha256: hashSchema,
  documentary_contract_sha256: hashSchema,
  rehearsal_authority_sha256: hashSchema,
  rehearsal_report_sha256: hashSchema,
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
  protected_session_agent_rows_verified: z.literal(true),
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
export type ProtectedSessionAgentPreimage = z.infer<typeof ProtectedSessionAgentPreimageSchema>;
export type AgentTaskAffinityProjection = z.infer<typeof AgentTaskAffinityProjectionSchema>;
export type RawProvenanceProjection = z.infer<typeof RawProvenanceProjectionSchema>;
export type StructuredProjectPlan = z.infer<typeof structuredProjectPlanSchema>;
export type StructuredPlan = z.infer<typeof StructuredPlanSchema>;
export type StableFileIdentity = z.infer<typeof stableFileIdentitySchema>;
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
  protectedRowsVerified: boolean;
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
  protectedRowsVerified: boolean;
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
  protectedSessionAgentRowsVerified: boolean;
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

/** Stable, plan-bound identity of an existing regular database file. */
export function captureCp060StableFileIdentity(path: string): StableFileIdentity {
  const expected = resolve(path);
  const actual = validateExistingRegularFileRealpath(expected);
  if (comparablePath(actual) !== comparablePath(expected)) {
    throw new AgentIdentityValidationError(`CP-060 file identity path is not exact realpath: ${path}`);
  }
  const stat = lstatSync(actual, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.ino <= 0n || stat.dev < 0n) {
    throw new AgentIdentityValidationError(`CP-060 stable file identity is unavailable: ${path}`);
  }
  return stableFileIdentitySchema.parse({ dev: stat.dev.toString(), ino: stat.ino.toString() });
}

function isPathWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertApprovedDigest(actual: string, approved: string, label: string): void {
  if (!/^[0-9a-f]{64}$/u.test(approved) || actual !== approved) {
    throw new AgentIdentityValidationError(`${label} digest mismatch`);
  }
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

function expectedProtectedAgentIds(projectName: string): string[] {
  return [
    AGENT_IDENTITY_TARGET,
    'partner-gpt',
    ...(projectName === AGENT_IDENTITY_REPRESENTATIVE ? ['principal-partner-fresh'] : []),
  ].sort(compareText);
}

function validateProtectedAgentIdCounts(
  record: Record<string, number>,
  projectName: string,
  expectedPreexistingTargetCount: number,
  label: string,
): void {
  const keys = Object.keys(record).sort(compareText);
  if (JSON.stringify(keys) !== JSON.stringify(expectedProtectedAgentIds(projectName))) {
    throw new AgentIdentityValidationError(`${label} does not name the exact approved protected identities`);
  }
  if (record[AGENT_IDENTITY_TARGET] !== expectedPreexistingTargetCount) {
    throw new AgentIdentityValidationError(`${label}.${AGENT_IDENTITY_TARGET} contradicts expected_preexisting_target_count`);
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
    const approvedSourceCount = APPROVED_STRUCTURED_SOURCE_COUNTS[
      project.project_name as ApprovedAgentIdentityProject
    ];
    if (project.expected_source_count !== approvedSourceCount) {
      throw new AgentIdentityValidationError(
        `${project.project_name}.expected_source_count does not match the approved 138-row cohort`,
      );
    }
    validateProtectedAgentIdCounts(
      project.protected_agent_id_counts,
      project.project_name,
      project.expected_preexisting_target_count,
      `${project.project_name}.protected_agent_id_counts`,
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
  for (const project of manifest.projects) {
    const ids = project.protected_session_agent_preimages.map(row => row.id);
    if (new Set(ids).size !== ids.length) {
      throw new AgentIdentityValidationError(`${project.project_name} snapshot contains duplicate protected row IDs`);
    }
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

function normalizeProtectedPreimage(row: ProtectedSessionAgentPreimage): ProtectedSessionAgentPreimage {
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

function protectedPreimageCounts(rows: readonly ProtectedSessionAgentPreimage[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.agent_id] = (counts[row.agent_id] ?? 0) + 1;
  return sortCountRecord(counts);
}

function validateProtectedPreimages(
  projectName: string,
  expectedCounts: Record<string, number>,
  rows: readonly ProtectedSessionAgentPreimage[],
  plannedIds: readonly number[] = [],
): void {
  const rowIds = rows.map(row => row.id);
  if (new Set(rowIds).size !== rowIds.length) {
    throw new AgentIdentityValidationError(`${projectName} contains duplicate protected row IDs`);
  }
  const planned = new Set(plannedIds);
  if (rowIds.some(id => planned.has(id))) {
    throw new AgentIdentityValidationError(`${projectName} protected rows overlap planned source rows`);
  }
  const actualCounts = protectedPreimageCounts(rows);
  const expectedNonzero = sortCountRecord(Object.fromEntries(
    Object.entries(expectedCounts).filter(([, count]) => count > 0),
  ));
  if (JSON.stringify(actualCounts) !== JSON.stringify(expectedNonzero)) {
    throw new AgentIdentityValidationError(`${projectName} protected row preimages do not match protected identity counts`);
  }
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
    source_file_identity: { ...project.source_file_identity },
    project_uuid: project.project_uuid,
    expected_schema_version: project.expected_schema_version,
    expected_source_count: project.expected_source_count,
    expected_source_case_insensitive_count: project.expected_source_case_insensitive_count,
    expected_preexisting_target_count: project.expected_preexisting_target_count,
    protected_agent_id_counts: sortCountRecord(project.protected_agent_id_counts),
    protected_session_agent_preimages: project.protected_session_agent_preimages
      .map(normalizeProtectedPreimage)
      .sort((a, b) => a.id - b.id),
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
    semantic_plan_sha256: parsed.semantic_plan_sha256,
    semantic_execution_input_sha256: parsed.semantic_execution_input_sha256,
    runner_source_sha256: parsed.runner_source_sha256,
    frozen_markdown_baseline_sha256: parsed.frozen_markdown_baseline_sha256,
    documentary_contract_sha256: parsed.documentary_contract_sha256,
    rehearsal_authority_sha256: parsed.rehearsal_authority_sha256,
    rehearsal_report_sha256: parsed.rehearsal_report_sha256,
    representative_rehearsal_project: AGENT_IDENTITY_REPRESENTATIVE,
    federation_snapshot: {
      source_path: parsed.federation_snapshot.source_path,
      source_file_identity: { ...parsed.federation_snapshot.source_file_identity },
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
    validateProtectedAgentIdCounts(
      project.protected_agent_id_counts,
      project.project_name,
      project.expected_preexisting_target_count,
      `${project.project_name}.protected_agent_id_counts`,
    );
    validateProtectedPreimages(
      project.project_name,
      project.protected_agent_id_counts,
      project.protected_session_agent_preimages,
      project.rows.map(row => row.id),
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

function readProtectedRowsByIds(
  db: Database,
  ids: readonly number[],
): Array<Omit<ProtectedSessionAgentPreimage, 'agent_id'> & { agent_id: string }> {
  return loadPlannedRows(db, ids);
}

/**
 * Read the exact protected structured-assessment baseline from a pinned
 * snapshot. Counts are targets authority; all nine row fields become snapshot
 * and structured-plan authority. This helper never opens a database itself.
 */
export function readProtectedSessionAgentPreimages(
  connection: ExactSnapshotConnection,
  protectedAgentIdCounts: Record<string, number>,
): ProtectedSessionAgentPreimage[] {
  const agentIds = Object.keys(protectedAgentIdCounts).sort(compareText);
  const predicates = agentIds.map(() => 'agent_id = ? COLLATE BINARY').join(' OR ');
  const rows = agentIds.length === 0 ? [] : queryAll<ProtectedSessionAgentPreimage>(
    connection.db,
    `SELECT id, session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at
       FROM session_agents
      WHERE ${predicates}
      ORDER BY id`,
    ...agentIds,
  ).map(row => ProtectedSessionAgentPreimageSchema.parse(row));
  for (const [agentId, expected] of Object.entries(protectedAgentIdCounts)) {
    const exact = countExactAgent(connection.db, agentId);
    const noCase = countNoCaseAgent(connection.db, agentId);
    if (exact !== expected || noCase !== expected) {
      throw new AgentIdentityValidationError(
        `protected baseline mismatch for ${agentId}: expected ${expected}, exact=${exact}, NOCASE=${noCase}`,
      );
    }
  }
  validateProtectedPreimages('snapshot', protectedAgentIdCounts, rows);
  return rows.sort((a, b) => a.id - b.id);
}

function fieldEquals(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  return fields.every(field => actual[field] === expected[field]);
}

function readProtectedBaselineReasons(db: Database, project: StructuredProjectPlan): string[] {
  const reasons: string[] = [];
  const expectedRows = project.protected_session_agent_preimages;
  const observed = readProtectedRowsByIds(db, expectedRows.map(row => row.id));
  const expectedById = new Map(expectedRows.map(row => [row.id, row]));
  if (observed.length !== expectedRows.length) reasons.push('one or more protected rows are missing');
  for (const row of observed) {
    const expected = expectedById.get(row.id);
    if (!expected) {
      reasons.push(`unexpected protected row ${row.id}`);
      continue;
    }
    for (const field of SESSION_AGENTS_PREIMAGE_FIELDS) {
      if (row[field] !== expected[field]) reasons.push(`protected row ${row.id} drifted field ${field}`);
    }
  }
  for (const [agentId, expected] of Object.entries(project.protected_agent_id_counts)) {
    if (agentId === AGENT_IDENTITY_TARGET) continue;
    const exact = countExactAgent(db, agentId);
    const noCase = countNoCaseAgent(db, agentId);
    if (exact !== expected || noCase !== expected) {
      reasons.push(`protected identity ${agentId}: expected ${expected}, exact=${exact}, NOCASE=${noCase}`);
    }
  }
  return [...new Set(reasons)];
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
  const protectedReasons = readProtectedBaselineReasons(db, project);
  const reasons = [...protectedReasons];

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
    protectedRowsVerified: protectedReasons.length === 0,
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
  validateProtectedPreimages(
    target.project_name,
    target.protected_agent_id_counts,
    snapshot.protected_session_agent_preimages,
  );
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

function assertSnapshotProtectedBaseline(
  connection: ExactSnapshotConnection,
  target: TargetProject,
  snapshot: ProjectSnapshot,
): ProtectedSessionAgentPreimage[] {
  const observed = readProtectedSessionAgentPreimages(connection, target.protected_agent_id_counts);
  const expected = snapshot.protected_session_agent_preimages
    .map(normalizeProtectedPreimage)
    .sort((a, b) => a.id - b.id);
  if (JSON.stringify(observed) !== JSON.stringify(expected)) {
    throw new AgentIdentityValidationError(`snapshot protected row preimages mismatch for ${target.project_name}`);
  }
  return observed;
}

export async function buildStructuredPlan(input: {
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
  semanticPlanSha256: string;
  semanticExecutionInputSha256: string;
  runnerSourceSha256: string;
  frozenMarkdownBaselineSha256: string;
  documentaryContractSha256: string;
  rehearsalAuthoritySha256: string;
  rehearsalReportSha256: string;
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
      const protectedPreimages = assertSnapshotProtectedBaseline(connection, target, snapshot);
      const rows = loadSourcePreimages(connection);
      if (rows.length !== target.expected_source_count) {
        throw new AgentIdentityValidationError(`preimage row count mismatch for ${target.project_name}`);
      }
      validateProtectedPreimages(
        target.project_name,
        target.protected_agent_id_counts,
        protectedPreimages,
        rows.map(row => row.id),
      );
      projects.push({
        project_name: target.project_name,
        project_root: target.project_root,
        db_path: target.db_path,
        source_file_identity: { ...snapshot.source_file_identity },
        project_uuid: target.project_uuid,
        expected_schema_version: target.expected_schema_version,
        expected_source_count: target.expected_source_count,
        expected_source_case_insensitive_count: target.expected_source_count,
        expected_preexisting_target_count: target.expected_preexisting_target_count,
        protected_agent_id_counts: sortCountRecord(target.protected_agent_id_counts),
        protected_session_agent_preimages: protectedPreimages,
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
    semantic_plan_sha256: input.semanticPlanSha256,
    semantic_execution_input_sha256: input.semanticExecutionInputSha256,
    runner_source_sha256: input.runnerSourceSha256,
    frozen_markdown_baseline_sha256: input.frozenMarkdownBaselineSha256,
    documentary_contract_sha256: input.documentaryContractSha256,
    rehearsal_authority_sha256: input.rehearsalAuthoritySha256,
    rehearsal_report_sha256: input.rehearsalReportSha256,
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
      JSON.stringify(project.protected_agent_id_counts) !== JSON.stringify(sortCountRecord(target.protected_agent_id_counts)) ||
      JSON.stringify(project.protected_session_agent_preimages) !==
        JSON.stringify(snapshot.protected_session_agent_preimages.map(normalizeProtectedPreimage).sort((a, b) => a.id - b.id)) ||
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
  const protectedReasons = readProtectedBaselineReasons(connection.db, project);
  const reasons = [...protectedReasons];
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
    protectedRowsVerified: protectedReasons.length === 0,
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
    protected_session_agent_rows_verified: true,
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
      protectedSessionAgentRowsVerified: classification.protectedRowsVerified,
    };
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

// ---------------------------------------------------------------------------
// Phase 2C/3 semantic authority and read-only verification contracts
// ---------------------------------------------------------------------------

// CP-stm-091 C7: contract v3 binds the predecessor's full retirement preimage (confidence_source, expired_at) and
// computes the supersede history it predicts from that preimage. October's v2 artifacts are verified only at their
// recorded runner revision (historicalCp060Contract); this build neither passes nor fails them.
export const AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION = 3;
export const AGENT_IDENTITY_SEMANTIC_EXECUTION_INPUT_FORMAT_VERSION = 3;
export const AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION = 3;
// CP-stm-091: v6 adds src/write/history.ts, the journaling step the bound write cores now call.
export const AGENT_IDENTITY_RUNNER_SOURCE_FORMAT_VERSION = 6;
export const AGENT_IDENTITY_FROZEN_MARKDOWN_FORMAT_VERSION = 2;
export const AGENT_IDENTITY_VERIFY_FORMAT_VERSION = 3;
export const AGENT_IDENTITY_REHEARSAL_REPORT_FORMAT_VERSION = 3;
export const CP060_DIRECTOR_ACTOR_TYPE = 'principal' as const;
export const CP060_DIRECTOR_ACTOR_ID = 'Principal-GPT' as const;
export const CP060_DIRECTOR_ACF_ROLE = 'Principal-GPT' as const;

export const SEMANTIC_DISPOSITION_ORDER = [
  'UPDATE',
  'SUPERSEDE',
  'BOOTSTRAP',
  'NO_ACTION',
] as const;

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
  project_backup_change_counter: z.number().int().nonnegative(),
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
  expired_at: z.string().nullable(),
  epistemic_status: z.string().min(1),
  subject_type: z.string().nullable(),
  subject_id: z.string().nullable(),
  tags: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  confidence_source: z.enum(['explicit', 'inferred', 'derived', 'bayesian']),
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
  title: z.string().min(1),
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
  executor_session_id: z.null(),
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
  history_min_rows: z.union([z.literal(2), z.literal(3)]),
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
  // CP-stm-091 C7: the bound retirement rows (2–6) plus the successor's creation row and the follow-up's tags row.
  history_min_rows: z.number().int().min(4).max(8),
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
    on_behalf_of_actor_type: z.literal(CP060_DIRECTOR_ACTOR_TYPE),
    on_behalf_of_actor_id: z.literal(CP060_DIRECTOR_ACTOR_ID),
    acf_role: z.literal(CP060_DIRECTOR_ACF_ROLE),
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

export type Cp060RetirementField = (typeof RETIREMENT_FIELD_ORDER)[number];

/**
 * CP-stm-091 C7.4: the fields supersedeEntry's retirement changes on a predecessor bound by this preimage, in
 * journal order. invalid_at and expired_at are always bound NULL; the rest change unless already at the retired value.
 */
export function cp060SupersedeRetirementFields(before: SemanticEntryExpectation): Cp060RetirementField[] {
  return RETIREMENT_FIELD_ORDER.filter(field => {
    if (field === 'epistemic_status') return before.epistemic_status !== 'superseded';
    if (field === 'injection_priority') return before.injection_priority !== 'ARCHIVE';
    if (field === 'confidence') return before.confidence !== before.confidence * CONFIDENCE_CONTRADICTION_FACTOR;
    if (field === 'confidence_source') return before.confidence_source !== 'bayesian';
    return true;
  });
}

export interface Cp060HistoricalContract {
  kind: 'historical_cp060_contract';
  semantic_plan_format_version: number;
  current_format_version: number;
  recorded_git_revision: string | null;
  message: string;
}

/** A typed stop for a pre-v3 CP-060 run: neither PASS nor FAIL, and no verify artifact. */
export class Cp060HistoricalContractError extends AgentIdentityValidationError {
  readonly contract: Cp060HistoricalContract;
  constructor(contract: Cp060HistoricalContract) {
    super(contract.message);
    this.name = 'Cp060HistoricalContractError';
    this.contract = contract;
  }
}

/**
 * CP-stm-091 C7.6: read the semantic plan's format_version before strict parsing. A run prepared under an older
 * contract is verifiable only with SAMS at the git_revision its runner-source.json recorded; this build reports that
 * instead of a historical failure. Returns null for the current contract or for bytes the strict parse must judge.
 */
export function historicalCp060Contract(semanticPlanBytes: Uint8Array, runnerSourceBytes: Uint8Array | null): Cp060HistoricalContract | null {
  let version: unknown;
  try {
    version = (JSON.parse(new TextDecoder().decode(semanticPlanBytes)) as { format_version?: unknown })?.format_version;
  } catch {
    return null;
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version >= AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION) return null;
  let revision: string | null = null;
  if (runnerSourceBytes) {
    try {
      const recorded = (JSON.parse(new TextDecoder().decode(runnerSourceBytes)) as { git_revision?: unknown })?.git_revision;
      if (typeof recorded === 'string' && /^[0-9a-f]{40}$/u.test(recorded)) revision = recorded;
    } catch { /* an unreadable runner source leaves the revision unknown */ }
  }
  return {
    kind: 'historical_cp060_contract',
    semantic_plan_format_version: version,
    current_format_version: AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION,
    recorded_git_revision: revision,
    message: `historical CP-060 contract: this run's semantic plan is format v${version}; this build implements v${AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION}. `
      + `Verify it with SAMS at its recorded runner revision ${revision ?? '(unrecorded)'}; no PASS or FAIL is reported here.`,
  };
}

const semanticTerminalOutcomeSchema = z.enum([
  'COMPLETED',
  'RECOVERED_COMMIT',
  'SUPERSEDED_METADATA_INCOMPLETE',
  'STOPPED_MISMATCH',
]);

const semanticCoreCallResultSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  symbol: z.enum(['updateEntry', 'supersedeEntry', 'writeEntry']),
  started_at: z.string().datetime({ offset: true }),
  completed_at: z.string().datetime({ offset: true }),
  monotonic_duration_ms: z.number().nonnegative(),
  output: z.record(z.string(), z.unknown()),
  error: z.string().nullable(),
}).strict();

const semanticObservedResultBase = {
  action_id: z.string().min(1),
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_uuid: z.string().uuid(),
  target_db_path: absolutePathSchema,
  before: semanticEntryExpectationSchema.nullable(),
  history_ids: z.array(z.number().int().positive()),
  audit_ids: z.array(z.number().int().positive()),
  core_calls: z.array(semanticCoreCallResultSchema),
  started_at: z.string().datetime({ offset: true }),
  completed_at: z.string().datetime({ offset: true }),
  monotonic_duration_ms: z.number().nonnegative(),
  terminal_outcome: semanticTerminalOutcomeSchema,
} as const;

const semanticUpdateResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('UPDATE'),
  terminal_outcome: z.enum(['COMPLETED', 'RECOVERED_COMMIT', 'STOPPED_MISMATCH']),
  after: semanticEntryExpectationSchema,
}).strict();

const semanticSupersedeResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('SUPERSEDE'),
  terminal_outcome: semanticTerminalOutcomeSchema,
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
  terminal_outcome: z.enum(['COMPLETED', 'RECOVERED_COMMIT', 'STOPPED_MISMATCH']),
  created_entry_id: z.string().min(1),
  after: semanticEntryExpectationSchema,
}).strict();

const semanticNoActionResultSchema = z.object({
  ...semanticObservedResultBase,
  disposition: z.literal('NO_ACTION'),
  terminal_outcome: z.enum(['COMPLETED', 'STOPPED_MISMATCH']),
  after: semanticEntryExpectationSchema.nullable(),
}).strict();

export const SemanticActionResultSchema = z.discriminatedUnion('disposition', [
  semanticUpdateResultSchema,
  semanticSupersedeResultSchema,
  semanticBootstrapResultSchema,
  semanticNoActionResultSchema,
]);

const semanticStableEffectsSchema = z.object({
  state_entries_delta: z.number().int(),
  state_history_delta: z.number().int().nonnegative(),
  write_audit_log_delta: z.number().int().nonnegative(),
  state_lineage_delta: z.number().int().nonnegative(),
  entry_sequence_delta: z.number().int().nonnegative(),
  backup_change_counter_delta: z.number().int().nonnegative(),
  fts_logical_change: z.boolean(),
  new_vec_rows: z.literal(0),
}).strict();

const semanticAttemptBase = {
  attempt_id: z.string().uuid(),
  attempt_order: z.number().int().nonnegative(),
  run_id: z.string().uuid(),
  execution_id: z.string().uuid(),
  process: z.object({
    pid: z.number().int().positive(),
    process_started_at: z.string().datetime({ offset: true }),
  }).strict(),
  semantic_plan_sha256: hashSchema,
  structured_plan_sha256: hashSchema,
  targets_sha256: hashSchema,
  snapshots_sha256: hashSchema,
  semantic_execution_input_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  frozen_markdown_baseline_sha256: hashSchema,
  documentary_contract_sha256: hashSchema,
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_uuid: z.string().uuid(),
  target_db_path: absolutePathSchema,
  target_file_identity: stableFileIdentitySchema,
  action_id: z.string().min(1),
  disposition: z.enum(SEMANTIC_DISPOSITION_ORDER),
  packet_action_sha256: hashSchema,
  expected_effects: semanticStableEffectsSchema,
  core_calls: z.array(semanticCoreCallResultSchema),
  post_call_classification: z.enum(['PENDING', 'COMPLETE', 'METADATA_INCOMPLETE', 'NOT_RECOVERABLE']),
  started_at: z.string().datetime({ offset: true }),
  completed_at: z.string().datetime({ offset: true }),
  monotonic_duration_ms: z.number().nonnegative(),
  action_ids: z.array(z.string().min(1)).length(1),
} as const;

const semanticAttemptSuccessSchema = z.object({
  ...semanticAttemptBase,
  artifact_status: z.literal('SUCCESS'),
  terminal_outcome: z.enum(['COMPLETED', 'RECOVERED_COMMIT']),
  body_error: z.null(),
  lifecycle_error: z.null(),
  action_result_sha256: hashSchema,
  action_result: SemanticActionResultSchema,
}).strict();

const semanticAttemptFailureObjectSchema = z.object({
  ...semanticAttemptBase,
  artifact_status: z.literal('FAILURE'),
  terminal_outcome: z.enum(['SUPERSEDED_METADATA_INCOMPLETE', 'STOPPED_MISMATCH']),
  body_error: z.string().min(1).nullable(),
  lifecycle_error: z.string().min(1).nullable(),
  action_result_sha256: hashSchema.nullable(),
  action_result: SemanticActionResultSchema.nullable(),
}).strict();

export const SemanticAttemptSchema = z.discriminatedUnion('artifact_status', [
  semanticAttemptSuccessSchema,
  semanticAttemptFailureObjectSchema,
]).superRefine((value, context) => {
  if (value.artifact_status === 'FAILURE' && value.body_error === null && value.lifecycle_error === null) {
    context.addIssue({ code: 'custom', message: 'failed attempt requires body_error or lifecycle_error' });
  }
  if (value.artifact_status === 'FAILURE' && ((value.action_result === null) !== (value.action_result_sha256 === null))) {
    context.addIssue({ code: 'custom', message: 'failed attempt result/digest nullability mismatch' });
  }
});

const semanticAttemptArtifactHeader = {
  format_version: z.literal(AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  executor_kind: z.literal('cp060-deterministic-migration-runner'),
} as const;

export const SemanticAttemptEvidenceArtifactSchema = z.discriminatedUnion('artifact_status', [
  z.object({ ...semanticAttemptArtifactHeader, ...semanticAttemptSuccessSchema.shape }).strict(),
  z.object({ ...semanticAttemptArtifactHeader, ...semanticAttemptFailureObjectSchema.shape }).strict(),
]).superRefine((value, context) => {
  if (value.artifact_status === 'FAILURE' && value.body_error === null && value.lifecycle_error === null) {
    context.addIssue({ code: 'custom', message: 'failed attempt requires body_error or lifecycle_error' });
  }
  if (value.artifact_status === 'FAILURE' && ((value.action_result === null) !== (value.action_result_sha256 === null))) {
    context.addIssue({ code: 'custom', message: 'failed attempt result/digest nullability mismatch' });
  }
});

const semanticAttemptManifestEntrySchema = z.object({
  order: z.number().int().nonnegative(),
  basename: z.string().regex(/^\d{4}-[A-Za-z0-9._:-]+-[0-9a-f-]{36}\.json$/u),
  sha256: hashSchema,
  attempt_id: z.string().uuid(),
  run_id: z.string().uuid(),
  execution_id: z.string().uuid(),
  action_id: z.string().min(1),
  disposition: z.enum(SEMANTIC_DISPOSITION_ORDER),
  outcome: z.enum(['COMPLETED', 'RECOVERED_COMMIT', 'SUPERSEDED_METADATA_INCOMPLETE', 'STOPPED_MISMATCH']),
}).strict();

export const SemanticResultsSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  executor_kind: z.literal('cp060-deterministic-migration-runner'),
  run_id: z.string().uuid(),
  execution_id: z.string().uuid(),
  semantic_plan_sha256: hashSchema,
  structured_plan_sha256: hashSchema,
  targets_sha256: hashSchema,
  snapshots_sha256: hashSchema,
  semantic_execution_input_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  generated_at: z.string().datetime({ offset: true }),
  process: z.object({
    pid: z.number().int().positive(),
    process_started_at: z.string().datetime({ offset: true }),
  }).strict(),
  runner_source: z.object({
    git_revision: z.string().regex(/^[0-9a-f]{40}$/u),
    git_tree_id: z.string().regex(/^[0-9a-f]{40}$/u),
    tracked_files_index_sha256: hashSchema,
    files: z.array(z.object({ path: z.string().min(1), sha256: hashSchema }).strict()).min(1),
  }).strict(),
  director_attribution: z.object({
    on_behalf_of_session_id: z.string().min(1),
    on_behalf_of_actor_type: z.literal(CP060_DIRECTOR_ACTOR_TYPE),
    on_behalf_of_actor_id: z.literal(CP060_DIRECTOR_ACTOR_ID),
    acf_role: z.literal(CP060_DIRECTOR_ACF_ROLE),
  }).strict(),
  attempts: z.array(SemanticAttemptSchema).min(32),
  attempt_manifest: z.array(semanticAttemptManifestEntrySchema).min(32),
  barrier_after: z.array(semanticBarrierSchema).length(4),
  results: z.array(SemanticActionResultSchema).length(32),
}).strict().superRefine((value, context) => {
  if (value.attempts.length !== value.attempt_manifest.length) {
    context.addIssue({ code: 'custom', message: 'semantic attempts and manifest cardinality differ' });
  }
});

export type SemanticActionResult = z.infer<typeof SemanticActionResultSchema>;
export type SemanticResults = z.infer<typeof SemanticResultsSchema>;

export const CP060_RUNNER_SOURCE_FILES = [
  'src/migration/agent-identity-semantic-executor.ts',
  'src/migration/agent-identity-production.ts',
  'src/migration/agent-identity.ts',
  'src/cli/agent-identity-migration.ts',
  'src/cli/internal/agent-identity-production-console.ts',
  'src/migration/exact-snapshot.ts',
  'src/write/tools.ts',
  'src/write/pipeline.ts',
  'src/write/audn.ts',
  'src/write/history.ts',
  'src/core/schema.ts',
  'src/constants.ts',
  'src/types.ts',
] as const;

export const RunnerSourceManifestSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_RUNNER_SOURCE_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  authority_kind: z.enum(['committed', 'candidate']),
  source_root: absolutePathSchema,
  git_executable_path: absolutePathSchema,
  git_executable_sha256: hashSchema,
  external_authority_sha256: hashSchema,
  git_revision: z.string().regex(/^[0-9a-f]{40}$/u),
  git_tree_id: z.string().regex(/^[0-9a-f]{40}$/u),
  tracked_files_index_sha256: hashSchema,
  dirty: z.boolean(),
  files: z.array(z.object({
    path: z.enum(CP060_RUNNER_SOURCE_FILES),
    sha256: hashSchema,
  }).strict()).length(CP060_RUNNER_SOURCE_FILES.length),
}).strict();

export type RunnerSourceManifest = z.infer<typeof RunnerSourceManifestSchema>;

const logicalInventoryTableSchema = z.object({
  name: z.string().min(1),
  schema_type: z.enum(['table', 'view', 'index', 'trigger']),
  sql_sha256: hashSchema,
  row_count: z.number().int().nonnegative().nullable(),
  rows_sha256: hashSchema.nullable(),
  ordering: z.enum(['binary-name', 'declared-pk', 'rowid', 'canonical-row']).nullable(),
}).strict();

export const Cp060LogicalInventorySchema = z.object({
  format_version: z.literal(2),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  database_kind: z.enum(['project', 'federation']),
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS).nullable(),
  project_uuid: z.string().uuid().nullable(),
  schema_sha256: hashSchema,
  tables: z.array(logicalInventoryTableSchema),
  fts_logical_sha256: hashSchema.nullable(),
}).strict();

export type Cp060LogicalInventory = z.infer<typeof Cp060LogicalInventorySchema>;

const directorAttributionSchema = z.object({
  on_behalf_of_session_id: z.string().min(1),
  on_behalf_of_actor_type: z.literal(CP060_DIRECTOR_ACTOR_TYPE),
  on_behalf_of_actor_id: z.literal(CP060_DIRECTOR_ACTOR_ID),
  acf_role: z.literal(CP060_DIRECTOR_ACF_ROLE),
}).strict();

const updateCoreInputSchema = z.object({
  entry_id: z.string().min(1),
  version: z.number().int().positive(),
  tags: z.array(z.string()),
  subject_type: z.literal('agent').optional(),
  subject_id: z.literal(AGENT_IDENTITY_TARGET).optional(),
  injection_priority: z.literal('ALWAYS_LOADED').optional(),
  foundational: z.literal(true).optional(),
  reason: z.string().min(1),
  on_behalf_of_session_id: z.string().min(1),
  on_behalf_of_actor_type: z.literal(CP060_DIRECTOR_ACTOR_TYPE),
  on_behalf_of_actor_id: z.literal(CP060_DIRECTOR_ACTOR_ID),
}).strict();

const supersedeCoreInputSchema = z.object({
  entry_id: z.string().min(1),
  new_content: z.string(),
  reason: z.string().min(1),
  type: z.literal('agent_state'),
  title: z.string().min(1),
  section: z.literal('Performance Patterns'),
  injection_priority: z.literal('ALWAYS_LOADED'),
  confidence: z.number().min(0).max(1),
  confidence_source: z.literal('explicit'),
  epistemic_status: z.literal('verified'),
  subject_type: z.literal('agent'),
  subject_id: z.literal(AGENT_IDENTITY_TARGET),
  foundational: z.literal(true),
  on_behalf_of_session_id: z.string().min(1),
  on_behalf_of_actor_type: z.literal(CP060_DIRECTOR_ACTOR_TYPE),
  on_behalf_of_actor_id: z.literal(CP060_DIRECTOR_ACTOR_ID),
}).strict();

const writeCoreInputSchema = z.object({
  type: z.literal('agent_state'),
  title: z.string().min(1),
  content: z.string(),
  section: z.literal('Performance Patterns'),
  tags: z.array(z.string()).min(1),
  subject_type: z.literal('agent'),
  subject_id: z.literal(AGENT_IDENTITY_TARGET),
  epistemic_status: z.literal('verified'),
  confidence: z.number().min(0).max(1),
  confidence_source: z.literal('explicit'),
  foundational: z.literal(true),
  injection_priority: z.literal('ALWAYS_LOADED'),
  skip_audn: z.literal(true),
  on_behalf_of_session_id: z.string().min(1),
  on_behalf_of_actor_type: z.literal(CP060_DIRECTOR_ACTOR_TYPE),
  on_behalf_of_actor_id: z.literal(CP060_DIRECTOR_ACTOR_ID),
}).strict();

const compiledCoreCallSchema = z.union([
  z.object({ ordinal: z.literal(0), symbol: z.literal('updateEntry'), purpose: z.literal('UPDATE'), input: updateCoreInputSchema }).strict(),
  z.object({ ordinal: z.literal(0), symbol: z.literal('supersedeEntry'), purpose: z.literal('SUPERSEDE'), input: supersedeCoreInputSchema }).strict(),
  z.object({ ordinal: z.literal(1), symbol: z.literal('updateEntry'), purpose: z.literal('SUPERSEDE_FOLLOW_UP'), input: updateCoreInputSchema }).strict(),
  z.object({ ordinal: z.literal(0), symbol: z.literal('writeEntry'), purpose: z.literal('BOOTSTRAP'), input: writeCoreInputSchema }).strict(),
]);

const compiledStableEffectsSchema = semanticStableEffectsSchema;

const compiledSemanticActionSchema = z.object({
  action_id: z.string().min(1),
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_uuid: z.string().uuid(),
  canonical_db_path: absolutePathSchema,
  snapshot_sha256: hashSchema,
  disposition: z.enum(SEMANTIC_DISPOSITION_ORDER),
  authority: SemanticActionSchema,
  director_attribution: directorAttributionSchema,
  core_calls: z.array(compiledCoreCallSchema).max(2),
  expected_stable_effects: compiledStableEffectsSchema,
  dynamic_observation_rules: z.object({
    generated_ids_strictly_above_barriers: z.literal(true),
    timestamps_within_attempt_bounds: z.literal(true),
    preserve_call_order: z.literal(true),
  }).strict(),
  recovery_classifier: z.enum([
    'UPDATE_EXACT_POSTSTATE',
    'SUPERSEDE_THREE_WAY_EXACT',
    'BOOTSTRAP_EXACT_POSTSTATE',
    'NO_ACTION_EXACT_UNCHANGED',
  ]),
  execution_scope: z.object({
    production_db_path: absolutePathSchema,
    representative_clone_path: absolutePathSchema.nullable(),
  }).strict(),
}).strict();

export const SemanticExecutionInputSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_SEMANTIC_EXECUTION_INPUT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  semantic_plan_sha256: hashSchema,
  targets_sha256: hashSchema,
  snapshots_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  representative_clone_authority: z.object({
    path: absolutePathSchema,
    file_identity: stableFileIdentitySchema,
  }).strict(),
  pre_semantic_inventories: z.array(Cp060LogicalInventorySchema).length(4),
  ordered_actions: z.array(compiledSemanticActionSchema).length(32),
}).strict();

export type CompiledCoreCall = z.infer<typeof compiledCoreCallSchema>;
export type CompiledSemanticAction = z.infer<typeof compiledSemanticActionSchema>;
export type SemanticExecutionInput = z.infer<typeof SemanticExecutionInputSchema>;

const frozenMarkdownObservationSchema = z.object({
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_root: absolutePathSchema,
  file_name: z.enum(['project-state.md', 'project-state-archive.md', 'agent-state.md', 'working-model.md']),
  path: absolutePathSchema,
  exists: z.boolean(),
  kind: z.enum(['absent', 'file']),
  realpath: absolutePathSchema.nullable(),
  file_identity: z.object({ dev: z.number().finite(), ino: z.number().finite() }).strict().nullable(),
  size: z.number().int().nonnegative().nullable(),
  sha256: hashSchema.nullable(),
}).strict();

export const FrozenMarkdownBaselineSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_FROZEN_MARKDOWN_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  observations: z.array(frozenMarkdownObservationSchema).length(16),
}).strict();

export type FrozenMarkdownBaseline = z.infer<typeof FrozenMarkdownBaselineSchema>;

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

type SemanticEntryHashContext =
  | { action: Extract<SemanticAction, { disposition: 'UPDATE' }>; slot: 'expected_before' | 'expected_after' }
  | { action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>; slot: 'expected_before' | 'approved_successor' }
  | { action: Extract<SemanticAction, { disposition: 'BOOTSTRAP' }>; slot: 'approved_entry' }
  | { action: Extract<SemanticAction, { disposition: 'NO_ACTION' }>; slot: 'expected_before' };

function entryForHashContext(context: SemanticEntryHashContext): {
  content: string;
  content_hash: string;
  normalized_content_hash: string;
} {
  const { action, slot } = context;
  if (action.disposition === 'UPDATE') {
    return slot === 'expected_before' ? action.expected_before : action.expected_after;
  }
  if (action.disposition === 'SUPERSEDE') {
    return slot === 'expected_before' ? action.expected_before : action.approved_successor;
  }
  if (action.disposition === 'BOOTSTRAP') return action.approved_entry;
  if (action.expected_before === null) {
    throw new AgentIdentityValidationError(`${action.action_id}.expected_before is absent`);
  }
  return action.expected_before;
}

function isApprovedLegacyStoredHashUpdateContext(
  context: SemanticEntryHashContext,
): context is { action: Extract<SemanticAction, { disposition: 'UPDATE' }>; slot: 'expected_before' | 'expected_after' } {
  if (context.action.disposition !== 'UPDATE') return false;
  const { action } = context;
  return action.candidate_class === 'session_performance' &&
    action.project_name === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.project_name &&
    action.project_uuid === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.project_uuid &&
    action.candidate_key === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.entry_id &&
    action.expected_before.entry_id === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.entry_id &&
    action.expected_after.entry_id === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.entry_id;
}

function validateEntryHash(context: SemanticEntryHashContext): void {
  const entry = entryForHashContext(context);
  const label = `${context.action.action_id}.${context.slot}`;
  const computed = computeContentHash(entry.content);
  if (isApprovedLegacyStoredHashUpdateContext(context)) {
    const { action } = context;
    const before = action.expected_before;
    const after = action.expected_after;
    const exactAuthority =
      before.version === 1 &&
      after.version === 2 &&
      before.type === 'agent_state' &&
      after.type === 'agent_state' &&
      before.section === 'Session Performance' &&
      after.section === 'Session Performance' &&
      before.invalid_at === null &&
      after.invalid_at === null &&
      before.subject_type === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.before_subject_type &&
      before.subject_id === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.before_subject_id &&
      after.subject_type === 'agent' &&
      after.subject_id === AGENT_IDENTITY_TARGET &&
      JSON.stringify(before.tags) === JSON.stringify(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.before_tags) &&
      JSON.stringify(after.tags) === JSON.stringify(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.after_tags) &&
      before.content === after.content &&
      before.title === after.title &&
      before.content_hash === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash &&
      after.content_hash === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash &&
      before.normalized_content_hash === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash &&
      after.normalized_content_hash === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash &&
      computed === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash &&
      JSON.stringify(cp060UpdateChangedFields(action)) === JSON.stringify(['tags', 'subject_id']) &&
      action.history_min_rows === 2;
    if (!exactAuthority) {
      throw new AgentIdentityValidationError(`${label} does not match the exact state-model:486 legacy stored-hash authority`);
    }
    return;
  }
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

function isApprovedLegacyNullSubjectUpdate(
  action: Extract<SemanticAction, { disposition: 'UPDATE' }>,
): boolean {
  const expectedEntryId = approvedEntryId(
    action.project_uuid,
    APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.suffix,
  );
  return action.candidate_class === 'session_performance' &&
    action.project_name === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.project_name &&
    action.candidate_key === expectedEntryId &&
    action.expected_before.entry_id === expectedEntryId &&
    action.expected_after.entry_id === expectedEntryId;
}

function hasExactLegacyNullSubjectSourceTags(tags: readonly string[]): boolean {
  let exactSourceCount = 0;
  for (const tag of tags) {
    if (tag === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.source_tag) {
      exactSourceCount++;
      continue;
    }
    const lower = tag.toLowerCase();
    if (
      lower === AGENT_IDENTITY_SOURCE ||
      lower === `agent:${AGENT_IDENTITY_SOURCE}` ||
      lower === AGENT_IDENTITY_TARGET ||
      lower === `agent:${AGENT_IDENTITY_TARGET}`
    ) return false;
  }
  return exactSourceCount === 1;
}

function expectedLegacyNullSubjectTags(before: readonly string[]): string[] | null {
  if (!hasExactLegacyNullSubjectSourceTags(before)) return null;
  return before.map(tag => tag === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.source_tag
    ? AGENT_IDENTITY_TARGET
    : tag);
}

/** Exact governed-core field order for one approved CP-060 UPDATE action. */
export function cp060UpdateChangedFields(
  action: Extract<SemanticAction, { disposition: 'UPDATE' }>,
): Array<'tags' | 'subject_type' | 'subject_id'> {
  const fields: Array<'tags' | 'subject_type' | 'subject_id'> = [];
  if (JSON.stringify(action.expected_before.tags) !== JSON.stringify(action.expected_after.tags)) fields.push('tags');
  if (action.expected_before.subject_type !== action.expected_after.subject_type) fields.push('subject_type');
  if (action.expected_before.subject_id !== action.expected_after.subject_id) fields.push('subject_id');
  return fields;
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

function cp060SummarySource(content: string): 'content_passthrough' | 'extractive' {
  return Math.ceil(content.length / 4) <= COMPACT_SUMMARY_PASSTHROUGH_TOKENS
    ? 'content_passthrough'
    : 'extractive';
}

function cp060SupersedeMetadata(content: string, predecessorEntryId: string): string {
  return JSON.stringify({
    compact_summary_source: cp060SummarySource(content),
    supersession_source: predecessorEntryId,
  });
}

function cp060BootstrapMetadata(content: string): string {
  return JSON.stringify({ tags_source: 'agent', compact_summary_source: cp060SummarySource(content) });
}

function validateSemanticPlanSemantics(plan: SemanticPlan): void {
  for (const [key, value] of Object.entries(plan.director_attribution)) {
    if (value.trim().length === 0 || /^(?:unknown|placeholder|todo|null)$/iu.test(value.trim())) {
      throw new AgentIdentityValidationError(`semantic director attribution ${key} is blank or a placeholder`);
    }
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
      validateEntryHash({ action, slot: 'expected_before' });
      validateEntryHash({ action, slot: 'expected_after' });
      const legacyNullSubject = isApprovedLegacyNullSubjectUpdate(action);
      const expectedTags = legacyNullSubject
        ? expectedLegacyNullSubjectTags(action.expected_before.tags)
        : expectedMigratedTags(action.expected_before.tags);
      const validBeforeSubject = legacyNullSubject
        ? action.expected_before.subject_type === null && action.expected_before.subject_id === null
        : action.expected_before.subject_type === 'agent' &&
          asciiNoCaseIdentityEquals(action.expected_before.subject_id, AGENT_IDENTITY_SOURCE);
      const changedFields = cp060UpdateChangedFields(action);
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
        action.expected_after.normalized_content_hash !== action.expected_before.normalized_content_hash ||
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
        !validBeforeSubject ||
        expectedTags === null ||
        JSON.stringify(action.expected_after.tags) !== JSON.stringify(expectedTags) ||
        !sameCanonicalJson(changedFields, legacyNullSubject
          ? ['tags', 'subject_type', 'subject_id']
          : ['tags', 'subject_id']) ||
        action.history_min_rows !== changedFields.length
      ) {
        throw new AgentIdentityValidationError(`${action.action_id} UPDATE changes a non-approved field`);
      }
    } else if (action.disposition === 'SUPERSEDE') {
      validateEntryHash({ action, slot: 'expected_before' });
      validateEntryHash({ action, slot: 'approved_successor' });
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
        action.approved_successor.actor_type !== 'agent' ||
        action.approved_successor.actor_id !== plan.director_attribution.on_behalf_of_actor_id ||
        action.approved_successor.executor_session_id !== null ||
        action.approved_successor.director_session_id !== plan.director_attribution.on_behalf_of_session_id ||
        action.approved_successor.version !== 2 ||
        action.approved_successor.supersedes_entry_id !== action.expected_before.entry_id ||
        action.approved_successor.title.length === 0 ||
        action.approved_successor.metadata_json !== cp060SupersedeMetadata(
          action.approved_successor.content,
          action.expected_before.entry_id,
        ) ||
        action.follow_up.injection_priority !== 'ALWAYS_LOADED' ||
        !action.follow_up.foundational
      ) {
        throw new AgentIdentityValidationError(`${action.action_id} SUPERSEDE lacks explicit Partner-Opus Tier-1 metadata`);
      }
      // CP-stm-091 C7.3/C7.4: validated before any core write. A current predecessor with a non-NULL expired_at is
      // refused (none exists today), and the declared history count must equal the one the bound preimage predicts.
      if (action.expected_before.expired_at !== null) {
        throw new AgentIdentityValidationError(`${action.action_id} SUPERSEDE predecessor has a non-NULL expired_at; contract v3 requires NULL`);
      }
      if (action.history_min_rows !== cp060SupersedeRetirementFields(action.expected_before).length + 2) {
        throw new AgentIdentityValidationError(`${action.action_id} SUPERSEDE history_min_rows differs from its bound retirement rows plus creation and follow-up`);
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
      validateEntryHash({ action, slot: 'approved_entry' });
      if (
        action.candidate_class !== 'opencode_profile' ||
        action.project_name !== 'opencode-pr' ||
        action.approved_entry.type !== 'agent_state' ||
        action.approved_entry.section !== 'Performance Patterns' ||
        action.approved_entry.subject_type !== 'agent' ||
        action.approved_entry.subject_id !== AGENT_IDENTITY_TARGET ||
        action.approved_entry.injection_priority !== 'ALWAYS_LOADED' ||
        !action.approved_entry.foundational ||
        action.approved_entry.actor_type !== 'agent' ||
        action.approved_entry.actor_id !== plan.director_attribution.on_behalf_of_actor_id ||
        action.approved_entry.executor_session_id !== null ||
        action.approved_entry.director_session_id !== plan.director_attribution.on_behalf_of_session_id
        || action.approved_entry.version !== 1
        || action.approved_entry.supersedes_entry_id !== null
        || action.approved_entry.title.length === 0
        || action.approved_entry.metadata_json !== cp060BootstrapMetadata(action.approved_entry.content)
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
        validateEntryHash({ action, slot: 'expected_before' });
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
    '## Director and Deterministic Runner Contract',
    '',
    ...jsonBlock({
      director_attribution: normalized.director_attribution,
      executor_kind: 'cp060-deterministic-migration-runner',
      session_context: null,
      embedding_provider: null,
      federation_context: null,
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

export const CP060_GIT_TIMEOUT_MS = 10_000;

function validateCp060GitExecutable(path: string): { path: string; sha256: string } {
  if (!isAbsolute(path)) {
    throw new AgentIdentityValidationError('CP-060 Git executable path must be absolute');
  }
  const lexical = path.replaceAll('/', sep);
  const resolved = resolve(path).replaceAll('/', sep);
  const normalizeCase = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalizeCase(lexical) !== normalizeCase(resolved)) {
    throw new AgentIdentityValidationError('CP-060 Git executable path must be lexically exact and normalized');
  }
  let actual: string;
  try {
    actual = validateExistingRegularFileRealpath(path);
  } catch (error) {
    throw new AgentIdentityValidationError('CP-060 Git executable must be an existing regular non-link file', {
      cause: error,
    });
  }
  if (comparablePath(actual) !== comparablePath(path)) {
    throw new AgentIdentityValidationError('CP-060 Git executable path must be supplied by exact realpath');
  }
  return { path: actual, sha256: sha256ExactFile(actual) };
}

/** Internal regression support, not a package/CLI interface. CP-stm-110. */
export function runCp060TimedProcess(
  executable: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding & { timeout: number },
  verifyExecutable: (phase: 'before' | 'after') => void,
  forTest: {
    spawn?: (executable: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;
    now?: () => number;
    platform?: NodeJS.Platform;
  } = {},
): SpawnSyncReturns<string> {
  const spawn = forTest.spawn ?? ((command, argv, opts) => spawnSync(command, argv, opts));
  const now = forTest.now ?? (() => performance.now());
  const platform = forTest.platform ?? process.platform;
  verifyExecutable('before');
  const started = now();
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.min(options.timeout, Math.ceil(options.timeout - (now() - started)));
    if (remaining < 1) {
      throw new AgentIdentityValidationError('CP-060 source authority Git command exceeded the bounded timeout');
    }
    if (attempt !== 0) {
      console.warn('[CP-stm-110] Premature Git timeout; retrying once within the original command budget.');
    }
    const result = spawn(executable, args, { ...options, timeout: remaining });
    verifyExecutable('after');
    if (attempt !== 0 || platform !== 'win32'
      || (result.error as NodeJS.ErrnoException | undefined)?.code !== 'ETIMEDOUT'
      || now() - started >= options.timeout / 2) {
      return result;
    }
    // Bun 1.3.14/Windows can expire a stale synchronous timer in milliseconds.
    // Retry only once, using the remaining budget; report only an admitted retry.
    verifyExecutable('before');
  }
}

function runGitForCp060(
  gitExecutable: string,
  sourceRoot: string,
  args: readonly string[],
  timeoutMs: number,
  verifyExecutable: (phase: 'before' | 'after') => void,
): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('GIT_') && value !== undefined) env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'Never';
  const result = runCp060TimedProcess(gitExecutable, ['-C', sourceRoot, ...args], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env,
  }, verifyExecutable);
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') {
      throw new AgentIdentityValidationError('CP-060 source authority Git command exceeded the bounded timeout');
    }
    throw new AgentIdentityValidationError('CP-060 source authority Git command could not be started');
  }
  if (result.signal !== null) {
    throw new AgentIdentityValidationError('CP-060 source authority Git command terminated unexpectedly');
  }
  if (result.status !== 0) {
    const code = Number.isInteger(result.status) ? String(result.status) : 'unknown';
    throw new AgentIdentityValidationError(`CP-060 source authority Git command failed with exit code ${code}`);
  }
  return (result.stdout ?? '').trim();
}

/** The source root whose module graph is actually executing this migration. */
export function cp060ExecutingSourceRoot(): string {
  return realpathSync(resolve(import.meta.dir, '..', '..'));
}

export function captureRunnerSourceManifest(input: {
  gitExecutable: string;
  expectedGitExecutableSha256?: string;
  externalAuthoritySha256?: string;
  sourceRoot?: string;
  allowCandidate?: boolean;
  /** Test-only lowering is allowed, but the timeout can never exceed the production bound. */
  gitTimeoutMs?: number;
}): ExactJsonArtifact<RunnerSourceManifest> {
  const externalAuthoritySha256 = input.externalAuthoritySha256 ?? '0'.repeat(64);
  if (!SHA256_PATTERN.test(externalAuthoritySha256)) {
    throw new AgentIdentityValidationError('CP-060 external authority digest must be lowercase SHA-256');
  }
  const sourceRoot = cp060ExecutingSourceRoot();
  if (input.sourceRoot && comparablePath(realpathSync(resolve(input.sourceRoot))) !== comparablePath(sourceRoot)) {
    throw new AgentIdentityValidationError('CP-060 runner source root differs from the actually executing module root');
  }
  const timeoutMs = input.gitTimeoutMs ?? CP060_GIT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CP060_GIT_TIMEOUT_MS) {
    throw new AgentIdentityValidationError(`CP-060 Git timeout must be an integer from 1 through ${CP060_GIT_TIMEOUT_MS}`);
  }
  const git = validateCp060GitExecutable(input.gitExecutable);
  if (
    input.expectedGitExecutableSha256 !== undefined &&
    (!SHA256_PATTERN.test(input.expectedGitExecutableSha256) ||
      git.sha256 !== input.expectedGitExecutableSha256)
  ) {
    throw new AgentIdentityValidationError('CP-060 Git executable differs from the approved pre-execution digest');
  }
  const runBoundGit = (args: readonly string[]): string => {
    return runGitForCp060(git.path, sourceRoot, args, timeoutMs, phase => {
      if (sha256ExactFile(git.path) !== git.sha256) {
        throw new AgentIdentityValidationError(phase === 'before'
          ? 'CP-060 Git executable changed before governed execution'
          : 'CP-060 Git executable changed during governed execution');
      }
    });
  };
  const gitRevision = runBoundGit(['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40}$/u.test(gitRevision)) {
    throw new AgentIdentityValidationError('CP-060 runner source revision is not a full Git commit ID');
  }
  const gitTreeId = runBoundGit(['rev-parse', 'HEAD^{tree}']);
  if (!/^[0-9a-f]{40}$/u.test(gitTreeId)) {
    throw new AgentIdentityValidationError('CP-060 runner source tree is not a full Git tree ID');
  }
  const trackedIndex = runBoundGit(['ls-files', '-s']);
  const trackedFilesIndexSha256 = sha256ExactBytes(new TextEncoder().encode(`${trackedIndex}\n`));
  // Whole-repository status is intentional: a dirty transitive dependency or
  // an untracked migration module invalidates committed production authority.
  const dirtyOutput = runBoundGit(['status', '--porcelain=v1', '--untracked-files=all']);
  const dirty = dirtyOutput.length > 0;
  if (dirty && !input.allowCandidate) {
    throw new AgentIdentityValidationError('CP-060 runner source is dirty');
  }
  const files = CP060_RUNNER_SOURCE_FILES.map(path => {
    const expected = resolve(sourceRoot, path);
    const actual = validateExistingRegularFileRealpath(expected);
    if (comparablePath(actual) !== comparablePath(expected) || !isPathWithin(sourceRoot, actual)) {
      throw new AgentIdentityValidationError(`CP-060 runner source path is not canonical: ${path}`);
    }
    return { path, sha256: sha256ExactFile(actual) };
  }).sort((a, b) => compareText(a.path, b.path));
  const gitAfter = validateCp060GitExecutable(git.path);
  if (gitAfter.sha256 !== git.sha256) {
    throw new AgentIdentityValidationError('CP-060 Git executable changed while source authority was captured');
  }
  const value = RunnerSourceManifestSchema.parse({
    format_version: AGENT_IDENTITY_RUNNER_SOURCE_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    authority_kind: dirty ? 'candidate' : 'committed',
    source_root: sourceRoot,
    git_executable_path: git.path,
    git_executable_sha256: git.sha256,
    external_authority_sha256: externalAuthoritySha256,
    git_revision: gitRevision,
    git_tree_id: gitTreeId,
    tracked_files_index_sha256: trackedFilesIndexSha256,
    dirty,
    files,
  });
  const bytes = serializeDeterministicJson(value);
  return { value, bytes, sha256: sha256ExactBytes(bytes) };
}

export function parseRunnerSourceManifest(bytes: Uint8Array): ExactJsonArtifact<RunnerSourceManifest> {
  const artifact = parseExactJson(bytes, RunnerSourceManifestSchema, 'runner-source.json');
  const canonical = serializeDeterministicJson(artifact.value);
  if (!Buffer.from(canonical).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError('runner-source.json is not in deterministic byte form');
  }
  return artifact;
}

const FROZEN_MARKDOWN_FILE_NAMES = [
  'project-state.md',
  'project-state-archive.md',
  'agent-state.md',
  'working-model.md',
] as const;

export function captureFrozenMarkdownBaseline(targetsInput: TargetsManifest): FrozenMarkdownBaseline {
  const targets = TargetsManifestSchema.parse(targetsInput);
  validateTargetsSemantics(targets);
  const observations: FrozenMarkdownBaseline['observations'] = [];
  for (const project of targets.projects) {
    for (const fileName of FROZEN_MARKDOWN_FILE_NAMES) {
      const path = resolve(project.project_root, fileName);
      if (!existsSync(path)) {
        observations.push({
          project_name: project.project_name as ApprovedAgentIdentityProject,
          project_root: project.project_root,
          file_name: fileName,
          path,
          exists: false,
          kind: 'absent',
          realpath: null,
          file_identity: null,
          size: null,
          sha256: null,
        });
        continue;
      }
      const lstat = lstatSync(path, { bigint: false });
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new AgentIdentityValidationError(`frozen markdown path is not a regular non-link file: ${path}`);
      }
      const real = realpathSync(path);
      if (comparablePath(real) !== comparablePath(path) || !isPathWithin(project.project_root, real)) {
        throw new AgentIdentityValidationError(`frozen markdown path escapes or redirects from its approved root: ${path}`);
      }
      observations.push({
        project_name: project.project_name as ApprovedAgentIdentityProject,
        project_root: project.project_root,
        file_name: fileName,
        path,
        exists: true,
        kind: 'file',
        realpath: real,
        file_identity: { dev: Number(lstat.dev), ino: Number(lstat.ino) },
        size: Number(lstat.size),
        sha256: sha256ExactFile(real),
      });
    }
  }
  return FrozenMarkdownBaselineSchema.parse({
    format_version: AGENT_IDENTITY_FROZEN_MARKDOWN_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    observations: observations.sort((a, b) =>
      compareText(a.project_name, b.project_name) || compareText(a.file_name, b.file_name)
    ),
  });
}

export function serializeFrozenMarkdownBaseline(baseline: FrozenMarkdownBaseline): Uint8Array {
  return serializeDeterministicJson(FrozenMarkdownBaselineSchema.parse(baseline));
}

export function parseFrozenMarkdownBaseline(bytes: Uint8Array): ExactJsonArtifact<FrozenMarkdownBaseline> {
  const artifact = parseExactJson(bytes, FrozenMarkdownBaselineSchema, 'frozen-markdown-baseline.json');
  if (!Buffer.from(serializeFrozenMarkdownBaseline(artifact.value)).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError('frozen-markdown-baseline.json is not in deterministic byte form');
  }
  return artifact;
}

export function verifyFrozenMarkdownBaseline(
  baselineInput: FrozenMarkdownBaseline,
  targetsInput: TargetsManifest,
): string[] {
  const baseline = FrozenMarkdownBaselineSchema.parse(baselineInput);
  try {
    const observed = captureFrozenMarkdownBaseline(targetsInput);
    return Buffer.from(serializeFrozenMarkdownBaseline(observed)).equals(
      Buffer.from(serializeFrozenMarkdownBaseline(baseline)),
    ) ? [] : ['frozen markdown baseline differs from the live no-net-change observation'];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

function quoteSqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function encodeInventoryValue(value: unknown): string {
  if (value === null || value === undefined) return 'n;';
  if (typeof value === 'string') return `s${Buffer.byteLength(value, 'utf8')}:${value};`;
  if (typeof value === 'bigint') return `i:${value.toString()};`;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'f:nan;';
    if (value === Infinity) return 'f:+inf;';
    if (value === -Infinity) return 'f:-inf;';
    return `${Number.isInteger(value) ? 'i' : 'f'}:${Object.is(value, -0) ? '-0' : String(value)};`;
  }
  if (value instanceof Uint8Array) return `b${value.byteLength}:${Buffer.from(value).toString('hex')};`;
  throw new AgentIdentityValidationError(`unsupported SQLite inventory value type: ${typeof value}`);
}

function canonicalInventoryRow(row: Record<string, unknown>, columns: readonly string[]): string {
  return columns.map(column => `${column.length}:${column}=${encodeInventoryValue(row[column])}`).join('|');
}

function readInventoryRows(input: {
  db: Database;
  tableName: string;
  structuredProject?: StructuredProjectPlan;
}): { rowCount: number; sha256: string; ordering: 'declared-pk' | 'rowid' | 'canonical-row' } {
  const escaped = quoteSqlIdentifier(input.tableName);
  const columns = queryAll<{ name: string; pk: number }>(input.db, `PRAGMA table_info(${escaped})`);
  const columnNames = columns.map(column => column.name);
  const pkColumns = columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name);
  let rows: Record<string, unknown>[];
  let ordering: 'declared-pk' | 'rowid' | 'canonical-row';
  try {
    if (pkColumns.length > 0) {
      rows = queryAll<Record<string, unknown>>(
        input.db,
        `SELECT * FROM ${escaped} ORDER BY ${pkColumns.map(quoteSqlIdentifier).join(', ')}`,
      );
      ordering = 'declared-pk';
    } else {
      rows = queryAll<Record<string, unknown>>(input.db, `SELECT * FROM ${escaped} ORDER BY rowid`);
      ordering = 'rowid';
    }
  } catch {
    rows = queryAll<Record<string, unknown>>(input.db, `SELECT * FROM ${escaped}`);
    rows.sort((a, b) => compareText(canonicalInventoryRow(a, columnNames), canonicalInventoryRow(b, columnNames)));
    ordering = 'canonical-row';
  }
  if (input.structuredProject && input.tableName === 'agent_task_affinity') {
    // A pre-existing target row causes the structured rekey to merge the source
    // and target affinity groups. Row-wise identity renaming would leave two
    // pre-apply rows where the post-apply table correctly has one aggregate.
    // Replace only those two identities with the exact plan-derived projection
    // so pre/post inventories remain comparable while unrelated groups stay raw.
    rows = [
      ...rows.filter(row => row.agent_id !== AGENT_IDENTITY_SOURCE && row.agent_id !== AGENT_IDENTITY_TARGET),
      ...input.structuredProject.expected_agent_task_affinity.map(row => ({ ...row })),
    ];
    rows.sort((a, b) => compareText(canonicalInventoryRow(a, columnNames), canonicalInventoryRow(b, columnNames)));
    ordering = 'canonical-row';
  }
  const plannedIds = input.structuredProject && input.tableName === 'session_agents'
    ? new Set(input.structuredProject.rows.map(row => row.id))
    : null;
  const hash = createHash('sha256');
  hash.update(`${input.tableName}\n${columnNames.join('\0')}\n`, 'utf8');
  for (const row of rows) {
    let normalizedRow = row;
    if (
      plannedIds?.has(Number(row.id)) &&
      (row.agent_id === AGENT_IDENTITY_SOURCE || row.agent_id === AGENT_IDENTITY_TARGET)
    ) {
      normalizedRow = { ...row, agent_id: AGENT_IDENTITY_TARGET };
    }
    hash.update(canonicalInventoryRow(normalizedRow, columnNames), 'utf8');
    hash.update('\n', 'utf8');
  }
  return { rowCount: rows.length, sha256: hash.digest('hex'), ordering };
}

export function captureCp060LogicalInventory(input: {
  db: Database;
  databaseKind: 'project' | 'federation';
  projectName?: ApprovedAgentIdentityProject;
  projectUuid?: string;
  structuredProject?: StructuredProjectPlan;
}): Cp060LogicalInventory {
  const schemaRows = queryAll<{ type: string; name: string; sql: string | null }>(
    input.db,
    `SELECT type, name, sql FROM sqlite_schema
      WHERE name NOT LIKE 'sqlite_autoindex_%'
      ORDER BY name COLLATE BINARY, type COLLATE BINARY`,
  );
  const tables: Cp060LogicalInventory['tables'] = [];
  for (const row of schemaRows) {
    if (!['table', 'view', 'index', 'trigger'].includes(row.type)) continue;
    const schemaType = row.type as 'table' | 'view' | 'index' | 'trigger';
    let rowCount: number | null = null;
    let rowsSha256: string | null = null;
    let ordering: 'binary-name' | 'declared-pk' | 'rowid' | 'canonical-row' | null = null;
    if (schemaType === 'table' || schemaType === 'view') {
      const inventory = readInventoryRows({
        db: input.db,
        tableName: row.name,
        structuredProject: input.structuredProject,
      });
      rowCount = inventory.rowCount;
      rowsSha256 = inventory.sha256;
      ordering = inventory.ordering;
    } else {
      ordering = 'binary-name';
    }
    tables.push({
      name: row.name,
      schema_type: schemaType,
      sql_sha256: sha256ExactBytes(new TextEncoder().encode(row.sql ?? '')),
      row_count: rowCount,
      rows_sha256: rowsSha256,
      ordering,
    });
  }
  const schemaSha256 = sha256ExactBytes(serializeDeterministicJson(tables.map(table => ({
    name: table.name,
    schema_type: table.schema_type,
    sql_sha256: table.sql_sha256,
  }))));
  let ftsLogicalSha256: string | null = null;
  if (input.databaseKind === 'project' && tables.some(table => table.name === 'state_entries_fts')) {
    const sourceRows = queryAll<Record<string, unknown>>(
      input.db,
      'SELECT id AS rowid, title, content, section, tags, triggers FROM state_entries ORDER BY id',
    );
    const ftsRows = queryAll<Record<string, unknown>>(
      input.db,
      'SELECT rowid, title, content, section, tags, triggers FROM state_entries_fts ORDER BY rowid',
    );
    const columns = ['rowid', 'title', 'content', 'section', 'tags', 'triggers'];
    const source = sourceRows.map(row => canonicalInventoryRow(row, columns)).join('\n');
    const fts = ftsRows.map(row => canonicalInventoryRow(row, columns)).join('\n');
    if (source !== fts) {
      throw new AgentIdentityValidationError('state_entries_fts logical rows do not equal state_entries source rows');
    }
    ftsLogicalSha256 = sha256ExactBytes(new TextEncoder().encode(source));
  }
  return Cp060LogicalInventorySchema.parse({
    format_version: 2,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    database_kind: input.databaseKind,
    project_name: input.projectName ?? null,
    project_uuid: input.projectUuid ?? null,
    schema_sha256: schemaSha256,
    tables,
    fts_logical_sha256: ftsLogicalSha256,
  });
}

function coreAttribution(plan: SemanticPlan): Omit<SemanticPlan['director_attribution'], 'acf_role'> {
  return {
    on_behalf_of_session_id: plan.director_attribution.on_behalf_of_session_id,
    on_behalf_of_actor_type: plan.director_attribution.on_behalf_of_actor_type,
    on_behalf_of_actor_id: plan.director_attribution.on_behalf_of_actor_id,
  };
}

/** Exported for the CP-stm-091 contract tests, which run its real SUPERSEDE field sets (cp091-cp060-contract.test.ts). */
export function compileCoreCalls(plan: SemanticPlan, action: SemanticAction): CompiledCoreCall[] {
  const attribution = coreAttribution(plan);
  if (action.disposition === 'UPDATE') {
    return [{
      ordinal: 0,
      symbol: 'updateEntry',
      purpose: 'UPDATE',
      input: {
        entry_id: action.expected_before.entry_id,
        version: action.expected_before.version,
        tags: action.expected_after.tags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        reason: action.reason,
        ...attribution,
      },
    }];
  }
  if (action.disposition === 'SUPERSEDE') {
    return [{
      ordinal: 0,
      symbol: 'supersedeEntry',
      purpose: 'SUPERSEDE',
      input: {
        entry_id: action.expected_before.entry_id,
        new_content: action.approved_successor.content,
        reason: action.reason,
        type: 'agent_state',
        title: action.approved_successor.title,
        section: 'Performance Patterns',
        injection_priority: 'ALWAYS_LOADED',
        confidence: action.approved_successor.confidence,
        confidence_source: 'explicit',
        epistemic_status: 'verified',
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        // CP-stm-091 (audit I3): the successor is created foundational, as approved, whatever the predecessor's flag;
        // the follow-up then changes only its tags, so the history footprint is n + 2 for every admitted predecessor.
        foundational: true,
        ...attribution,
      },
    }, {
      ordinal: 1,
      symbol: 'updateEntry',
      purpose: 'SUPERSEDE_FOLLOW_UP',
      input: {
        entry_id: action.expected_successor_entry_id,
        version: 1,
        tags: action.follow_up.tags,
        injection_priority: 'ALWAYS_LOADED',
        foundational: true,
        reason: action.reason,
        ...attribution,
      },
    }];
  }
  if (action.disposition === 'BOOTSTRAP') {
    return [{
      ordinal: 0,
      symbol: 'writeEntry',
      purpose: 'BOOTSTRAP',
      input: {
        type: 'agent_state',
        title: action.approved_entry.title,
        content: action.approved_entry.content,
        section: 'Performance Patterns',
        tags: action.approved_entry.tags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        epistemic_status: 'verified',
        confidence: action.approved_entry.confidence,
        confidence_source: 'explicit',
        foundational: true,
        injection_priority: 'ALWAYS_LOADED',
        skip_audn: true,
        ...attribution,
      },
    }];
  }
  return [];
}

function stableEffectsForAction(action: SemanticAction): z.infer<typeof compiledStableEffectsSchema> {
  if (action.disposition === 'UPDATE') return {
    state_entries_delta: 0, state_history_delta: cp060UpdateChangedFields(action).length, write_audit_log_delta: 1,
    state_lineage_delta: 0, entry_sequence_delta: 0, backup_change_counter_delta: 1,
    fts_logical_change: true, new_vec_rows: 0,
  };
  if (action.disposition === 'SUPERSEDE') return {
    state_entries_delta: 1, state_history_delta: cp060SupersedeRetirementFields(action.expected_before).length + 2, write_audit_log_delta: 3,
    state_lineage_delta: 1, entry_sequence_delta: 1, backup_change_counter_delta: 2,
    fts_logical_change: true, new_vec_rows: 0,
  };
  if (action.disposition === 'BOOTSTRAP') return {
    state_entries_delta: 1, state_history_delta: 1, write_audit_log_delta: 1,
    state_lineage_delta: 0, entry_sequence_delta: 1, backup_change_counter_delta: 1,
    fts_logical_change: true, new_vec_rows: 0,
  };
  return {
    state_entries_delta: 0, state_history_delta: 0, write_audit_log_delta: 0,
    state_lineage_delta: 0, entry_sequence_delta: 0, backup_change_counter_delta: 0,
    fts_logical_change: false, new_vec_rows: 0,
  };
}

export function compileSemanticExecutionInput(input: {
  semanticPlanBytes: Uint8Array;
  approvedSemanticPlanSha256: string;
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
  runnerSourceBytes: Uint8Array;
  preSemanticInventories: readonly Cp060LogicalInventory[];
  representativeClonePath: string;
  representativeCloneFileIdentity: z.infer<typeof stableFileIdentitySchema>;
}): ExactJsonArtifact<SemanticExecutionInput> {
  const semantic = parseSemanticPlan(input.semanticPlanBytes);
  assertApprovedDigest(semantic.sha256, input.approvedSemanticPlanSha256, 'semantic plan');
  const targets = parseTargetsManifest(input.targetsBytes);
  const snapshots = parseSnapshotsManifest(input.snapshotsBytes);
  const runner = parseRunnerSourceManifest(input.runnerSourceBytes);
  if (JSON.stringify(captureCp060StableFileIdentity(input.representativeClonePath)) !== JSON.stringify(input.representativeCloneFileIdentity)) {
    throw new AgentIdentityValidationError('semantic compiler representative clone identity mismatch');
  }
  validateSemanticPlanAgainstTargets(semantic.value, targets.value);
  if (snapshots.value.targets_sha256 !== targets.sha256) {
    throw new AgentIdentityValidationError('semantic compiler targets/snapshots authority mismatch');
  }
  const inventoryByName = new Map(input.preSemanticInventories.map(inventory => [inventory.project_name, inventory]));
  if (inventoryByName.size !== 4 || inventoryByName.has(null)) {
    throw new AgentIdentityValidationError('semantic compiler requires one project pre-inventory per approved project');
  }
  const snapshotByName = new Map(snapshots.value.projects.map(snapshot => [snapshot.project_name, snapshot]));
  const targetByName = new Map(targets.value.projects.map(target => [target.project_name, target]));
  const orderedActions = semantic.value.actions.map(action => {
    const snapshot = snapshotByName.get(action.project_name);
    const target = targetByName.get(action.project_name);
    if (!snapshot || !target || snapshot.project_uuid !== action.project_uuid || target.project_uuid !== action.project_uuid) {
      throw new AgentIdentityValidationError(`${action.action_id} compiler target/snapshot binding mismatch`);
    }
    const coreCalls = compileCoreCalls(semantic.value, action);
    const expectedCallCount = action.disposition === 'SUPERSEDE' ? 2 : action.disposition === 'NO_ACTION' ? 0 : 1;
    if (coreCalls.length !== expectedCallCount || coreCalls.some(call => 'target_project' in call.input)) {
      throw new AgentIdentityValidationError(`${action.action_id} compiled an invalid core call universe`);
    }
    return compiledSemanticActionSchema.parse({
      action_id: action.action_id,
      project_name: action.project_name,
      project_uuid: action.project_uuid,
      canonical_db_path: target.db_path,
      snapshot_sha256: snapshot.snapshot_sha256,
      disposition: action.disposition,
      authority: action,
      director_attribution: semantic.value.director_attribution,
      core_calls: coreCalls,
      expected_stable_effects: stableEffectsForAction(action),
      dynamic_observation_rules: {
        generated_ids_strictly_above_barriers: true,
        timestamps_within_attempt_bounds: true,
        preserve_call_order: true,
      },
      recovery_classifier: action.disposition === 'UPDATE'
        ? 'UPDATE_EXACT_POSTSTATE'
        : action.disposition === 'SUPERSEDE'
          ? 'SUPERSEDE_THREE_WAY_EXACT'
          : action.disposition === 'BOOTSTRAP'
            ? 'BOOTSTRAP_EXACT_POSTSTATE'
            : 'NO_ACTION_EXACT_UNCHANGED',
      execution_scope: {
        production_db_path: target.db_path,
        representative_clone_path: action.project_name === AGENT_IDENTITY_REPRESENTATIVE
          ? input.representativeClonePath
          : null,
      },
    });
  });
  const value = SemanticExecutionInputSchema.parse({
    format_version: AGENT_IDENTITY_SEMANTIC_EXECUTION_INPUT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    semantic_plan_sha256: semantic.sha256,
    targets_sha256: targets.sha256,
    snapshots_sha256: snapshots.sha256,
    runner_source_sha256: runner.sha256,
    representative_clone_authority: {
      path: input.representativeClonePath,
      file_identity: input.representativeCloneFileIdentity,
    },
    pre_semantic_inventories: [...input.preSemanticInventories].sort((a, b) =>
      compareText(a.project_uuid ?? '', b.project_uuid ?? '')
    ),
    ordered_actions: orderedActions,
  });
  const bytes = serializeDeterministicJson(value);
  return { value, bytes, sha256: sha256ExactBytes(bytes) };
}

export function parseSemanticExecutionInput(bytes: Uint8Array): ExactJsonArtifact<SemanticExecutionInput> {
  const artifact = parseExactJson(bytes, SemanticExecutionInputSchema, 'semantic-execution-input.json');
  const canonical = serializeDeterministicJson(artifact.value);
  if (!Buffer.from(canonical).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError('semantic-execution-input.json is not in deterministic byte form');
  }
  return artifact;
}

function normalizeSemanticResults(input: SemanticResults): SemanticResults {
  const parsed = SemanticResultsSchema.parse(input);
  return {
    format_version: AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    executor_kind: 'cp060-deterministic-migration-runner',
    run_id: parsed.run_id,
    execution_id: parsed.execution_id,
    semantic_plan_sha256: parsed.semantic_plan_sha256,
    structured_plan_sha256: parsed.structured_plan_sha256,
    targets_sha256: parsed.targets_sha256,
    snapshots_sha256: parsed.snapshots_sha256,
    semantic_execution_input_sha256: parsed.semantic_execution_input_sha256,
    runner_source_sha256: parsed.runner_source_sha256,
    generated_at: parsed.generated_at,
    process: { ...parsed.process },
    runner_source: {
      git_revision: parsed.runner_source.git_revision,
      git_tree_id: parsed.runner_source.git_tree_id,
      tracked_files_index_sha256: parsed.runner_source.tracked_files_index_sha256,
      files: [...parsed.runner_source.files].sort((a, b) => compareText(a.path, b.path)),
    },
    director_attribution: { ...parsed.director_attribution },
    attempts: [...parsed.attempts],
    attempt_manifest: [...parsed.attempt_manifest],
    barrier_after: [...parsed.barrier_after].sort((a, b) => compareText(a.project_uuid, b.project_uuid)),
    results: [...parsed.results],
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

export type SemanticAttempt = z.infer<typeof SemanticAttemptSchema>;
export type SemanticAttemptEvidenceArtifact = z.infer<typeof SemanticAttemptEvidenceArtifactSchema>;
export type SemanticAttemptManifestEntry = z.infer<typeof semanticAttemptManifestEntrySchema>;

export function cp060AttemptEvidenceBasename(attempt: Pick<SemanticAttempt, 'attempt_order' | 'action_id' | 'attempt_id'>): string {
  if (!/^[A-Za-z0-9._:-]+$/u.test(attempt.action_id)) {
    throw new AgentIdentityValidationError(`unsafe attempt action_id for filename: ${attempt.action_id}`);
  }
  return `${String(attempt.attempt_order).padStart(4, '0')}-${attempt.action_id}-${attempt.attempt_id}.json`;
}

export function readCp060AttemptEvidenceDirectory(input: {
  directory: string;
  allowEmpty?: boolean;
}): {
  artifacts: SemanticAttemptEvidenceArtifact[];
  attempts: SemanticAttempt[];
  manifest: SemanticAttemptManifestEntry[];
} {
  const directory = realpathSync(resolve(input.directory));
  const entries = readdirSync(directory, { withFileTypes: true });
  if (entries.some(entry => !entry.isFile() || !entry.name.endsWith('.json'))) {
    throw new AgentIdentityValidationError('semantic attempt directory contains an additional non-artifact entry');
  }
  const loaded = entries.map(entry => {
    const path = validateExistingRegularFileRealpath(join(directory, entry.name));
    if (comparablePath(resolve(path, '..')) !== comparablePath(directory)) {
      throw new AgentIdentityValidationError(`semantic attempt artifact escapes plan-bound directory: ${entry.name}`);
    }
    const bytes = readFileSync(path);
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.from(bytes).toString('utf8')); }
    catch { throw new AgentIdentityValidationError(`semantic attempt artifact is truncated or invalid JSON: ${entry.name}`); }
    const artifact = SemanticAttemptEvidenceArtifactSchema.parse(parsed);
    if (!Buffer.from(serializeDeterministicJson(artifact)).equals(Buffer.from(bytes))) {
      throw new AgentIdentityValidationError(`semantic attempt artifact is not canonical exact bytes: ${entry.name}`);
    }
    const { format_version: _format, migration_id: _migration, executor_kind: _executor, ...body } = artifact;
    const attempt = SemanticAttemptSchema.parse(body);
    const expectedName = cp060AttemptEvidenceBasename(attempt);
    if (entry.name !== expectedName) {
      throw new AgentIdentityValidationError(`semantic attempt artifact filename/body mismatch: ${entry.name}`);
    }
    const manifest = semanticAttemptManifestEntrySchema.parse({
      order: attempt.attempt_order,
      basename: entry.name,
      sha256: sha256ExactBytes(bytes),
      attempt_id: attempt.attempt_id,
      run_id: attempt.run_id,
      execution_id: attempt.execution_id,
      action_id: attempt.action_id,
      disposition: attempt.disposition,
      outcome: attempt.terminal_outcome,
    });
    return { artifact, attempt, manifest };
  }).sort((a, b) => a.attempt.attempt_order - b.attempt.attempt_order);
  if (!input.allowEmpty && loaded.length === 0) {
    throw new AgentIdentityValidationError('semantic attempt directory is empty');
  }
  const ids = new Set<string>();
  for (let index = 0; index < loaded.length; index++) {
    const item = loaded[index]!;
    if (item.attempt.attempt_order !== index) {
      throw new AgentIdentityValidationError('semantic attempt order is not contiguous from zero');
    }
    if (ids.has(item.attempt.attempt_id)) {
      throw new AgentIdentityValidationError(`duplicate semantic attempt ID: ${item.attempt.attempt_id}`);
    }
    ids.add(item.attempt.attempt_id);
  }
  return {
    artifacts: loaded.map(item => item.artifact),
    attempts: loaded.map(item => item.attempt),
    manifest: loaded.map(item => item.manifest),
  };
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

export function readCp060SemanticEntry(db: Database, entryId: string): SemanticEntryExpectation | null {
  const row = queryGet<{
    entry_id: string;
    version: number;
    type: string;
    section: string | null;
    title: string | null;
    content: string;
    content_hash: string | null;
    invalid_at: string | null;
    expired_at: string | null;
    epistemic_status: string;
    subject_type: string | null;
    subject_id: string | null;
    tags: string | null;
    confidence: number;
    confidence_source: 'explicit' | 'inferred' | 'derived' | 'bayesian';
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
            se.content_hash, se.invalid_at, se.expired_at, se.epistemic_status, se.subject_type,
            se.subject_id, se.tags, se.confidence, se.confidence_source, se.injection_priority,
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
    expired_at: row.expired_at,
    epistemic_status: row.epistemic_status,
    subject_type: row.subject_type,
    subject_id: row.subject_id,
    tags: parseJsonArray(row.tags, `${entryId}.tags`),
    confidence: row.confidence,
    confidence_source: row.confidence_source,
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

function currentCp060SourceSessionPerformanceIds(
  db: Database,
  projectName: ApprovedAgentIdentityProject,
  projectUuid: string,
): string[] {
  const ids = currentSingleAgentSessionPerformanceIds(db, AGENT_IDENTITY_SOURCE);
  if (projectName === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.project_name) {
    const entryId = approvedEntryId(projectUuid, APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.suffix);
    const entry = readCp060SemanticEntry(db, entryId);
    if (
      entry?.type === 'agent_state' &&
      entry.section === 'Session Performance' &&
      entry.invalid_at === null &&
      entry.subject_type === null &&
      entry.subject_id === null &&
      hasExactLegacyNullSubjectSourceTags(entry.tags)
    ) ids.push(entryId);
  }
  return ids.sort(compareText);
}

function entryMatchesTemplate(
  entry: SemanticEntryExpectation,
  template: SemanticEntryTemplate,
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
    entry.executor_session_id === null &&
    template.executor_session_id === null &&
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

export function cp060SemanticAbsenceGuardCount(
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

export function readCp060SemanticBarrier(db: Database, project: Pick<z.infer<typeof semanticBarrierSchema>, 'project_name' | 'project_uuid' | 'db_path'>): z.infer<typeof semanticBarrierSchema> {
  const max = (table: string): number => queryGet<{ value: number }>(
    db,
    `SELECT COALESCE(MAX(id), 0) AS value FROM ${quoteIdentifier(table)}`,
  )?.value ?? 0;
  const rawSequence = queryGet<{ value: string }>(db,
    "SELECT value FROM project_meta WHERE key = 'entry_sequence'",
  )?.value;
  const rawBackupCounter = queryGet<{ value: string }>(db,
    "SELECT value FROM project_meta WHERE key = 'backup_change_counter'",
  )?.value;
  const projectEntrySequence = Number(rawSequence);
  const projectBackupChangeCounter = Number(rawBackupCounter);
  if (!Number.isSafeInteger(projectEntrySequence) || projectEntrySequence < 0) {
    throw new AgentIdentityValidationError(`${project.project_name}: invalid project_meta.entry_sequence`);
  }
  if (!Number.isSafeInteger(projectBackupChangeCounter) || projectBackupChangeCounter < 0) {
    throw new AgentIdentityValidationError(`${project.project_name}: invalid project_meta.backup_change_counter`);
  }
  return {
    ...project,
    state_entries_max_id: max('state_entries'),
    state_history_max_id: max('state_history'),
    write_audit_log_max_id: max('write_audit_log'),
    state_lineage_max_id: max('state_lineage'),
    project_entry_sequence: projectEntrySequence,
    project_backup_change_counter: projectBackupChangeCounter,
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
      const observedBarrier = readCp060SemanticBarrier(connection.db, barrier);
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
      const sourceSessionPerformanceIds = currentCp060SourceSessionPerformanceIds(
        connection.db,
        projectName,
        target.project_uuid,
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
          const live = readCp060SemanticEntry(connection.db, action.expected_before.entry_id);
          if (JSON.stringify(live) !== JSON.stringify(action.expected_before)) {
            violations.push(`${action.action_id}: semantic preflight expected-before mismatch`);
          }
          if (action.disposition === 'SUPERSEDE') {
            if (readCp060SemanticEntry(connection.db, action.expected_successor_entry_id) !== null) {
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
          if (readCp060SemanticEntry(connection.db, action.candidate_key) !== null) {
            violations.push(`${action.action_id}: bootstrap candidate already exists`);
          }
          if (cp060SemanticAbsenceGuardCount(connection.db, action.absence_guard) !== action.absence_guard.expected_before_count) {
            violations.push(`${action.action_id}: bootstrap absence guard mismatch`);
          }
        } else if (action.expected_before !== null) {
          const live = readCp060SemanticEntry(connection.db, action.expected_before.entry_id);
          if (JSON.stringify(live) !== JSON.stringify(action.expected_before)) {
            violations.push(`${action.action_id}: NO_ACTION expected-before mismatch`);
          }
        } else {
          if (readCp060SemanticEntry(connection.db, action.absence_entry_id!) !== null) {
            violations.push(`${action.action_id}: NO_ACTION bound entry unexpectedly exists`);
          }
          if (cp060SemanticAbsenceGuardCount(connection.db, action.absence_guard!) !== action.absence_guard!.expected_before_count) {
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

function sameCanonicalJson(actual: unknown, expected: unknown): boolean {
  const canonical = (value: unknown): unknown => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => compareText(a, b))
          .map(([key, child]) => [key, canonical(child)]))
      : value;
  return JSON.stringify(canonical(actual)) === JSON.stringify(canonical(expected));
}

function evidenceAuthority(plan: SemanticPlan): Pick<SemanticHistoryFootprintRow, 'actor_type' | 'actor_id' | 'session_id'> {
  return {
    actor_type: 'agent',
    actor_id: plan.director_attribution.on_behalf_of_actor_id,
    session_id: plan.director_attribution.on_behalf_of_session_id,
  };
}

function validateUpdateEvidenceFootprint(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'UPDATE' }>,
  result: Extract<SemanticActionResult, { disposition: 'UPDATE' }>,
  plan: SemanticPlan,
): boolean {
  const authority = evidenceAuthority(plan);
  const changedFields = cp060UpdateChangedFields(action);
  const historyValue = (
    entry: SemanticEntryExpectation,
    field: 'tags' | 'subject_type' | 'subject_id',
  ): string => {
    const value = entry[field];
    return typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  };
  const history: SemanticHistoryFootprintRow[] = changedFields.map(field => ({
    entry_id: action.expected_before.entry_id,
    action: 'WRITE',
    field_changed: field,
    old_value: historyValue(action.expected_before, field),
    new_value: historyValue(action.expected_after, field),
    change_reason: action.reason,
    ...authority,
  }));
  const audit: SemanticAuditFootprintRow[] = [{
    entry_id: action.expected_before.entry_id,
    action: 'UPDATE',
    decision_reason: `Updated fields: ${changedFields.join(', ')}`,
    processing_tier: 'rule_based',
    ...authority,
  }];
  return sameEvidenceFootprint(readHistoryFootprint(db, result.history_ids), history) &&
    sameEvidenceFootprint(readAuditFootprint(db, result.audit_ids), audit);
}

/**
 * CP-stm-091 C7.5: the predecessor's retirement rows, predicted from the bound preimage. Old values are the preimage
 * in the history codec; new values are superseded, the predecessor's recorded invalid_at/expired_at (their timestamps
 * are validated separately), ARCHIVE, the halved confidence and bayesian. Status carries the action's reason; the
 * other rows name the successor. Exported for its contract tests (tests/migration/cp091-cp060-contract.test.ts).
 */
export function cp060SupersedeRetirementHistory(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  successorEntryId: string,
  authority: Pick<SemanticHistoryFootprintRow, 'actor_type' | 'actor_id' | 'session_id'>,
): SemanticHistoryFootprintRow[] {
  const before = action.expected_before;
  const recorded = queryGet<{ invalid_at: string | null; expired_at: string | null }>(db,
    'SELECT invalid_at, expired_at FROM state_entries WHERE entry_id = ?', before.entry_id);
  const newValue: Record<Cp060RetirementField, string> = {
    epistemic_status: 'superseded',
    invalid_at: encodeHistoryValue(recorded?.invalid_at ?? null),
    expired_at: encodeHistoryValue(recorded?.expired_at ?? null),
    injection_priority: 'ARCHIVE',
    confidence: encodeHistoryValue(before.confidence * CONFIDENCE_CONTRADICTION_FACTOR),
    confidence_source: 'bayesian',
  };
  return cp060SupersedeRetirementFields(before).map(field => ({
    entry_id: before.entry_id,
    action: 'WRITE',
    field_changed: field,
    old_value: encodeHistoryValue(before[field]),
    new_value: newValue[field],
    change_reason: field === 'epistemic_status' ? action.reason : `superseded by ${successorEntryId}`,
    ...authority,
  }));
}

function validateSupersedeEvidenceFootprint(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  result: Pick<Extract<SemanticActionResult, { disposition: 'SUPERSEDE' }>, 'successor_entry_id' | 'history_ids' | 'audit_ids'>,
  plan: SemanticPlan,
): boolean {
  const authority = evidenceAuthority(plan);
  const history: SemanticHistoryFootprintRow[] = [
    ...cp060SupersedeRetirementHistory(db, action, result.successor_entry_id, authority),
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
    ...cp060SupersedeRetirementHistory(db, action, result.successor_entry_id, authority),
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

function expectedCoreCompactSummary(content: string): string {
  if (Math.ceil(content.length / 4) <= COMPACT_SUMMARY_PASSTHROUGH_TOKENS) return content;
  const words = content.split(/\s+/u);
  if (words.length <= 100) return content;
  const sentences = content.match(/[^.!?]+[.!?]+/gu) ?? [content];
  let summary = '';
  let wordCount = 0;
  for (const sentence of sentences) {
    const sentenceWords = sentence.trim().split(/\s+/u).length;
    if (wordCount + sentenceWords > 100 && summary.length > 0) break;
    summary += `${summary.length > 0 ? ' ' : ''}${sentence.trim()}`;
    wordCount += sentenceWords;
  }
  return summary.length > 0 ? summary : content.substring(0, 200).trim();
}

function validSqliteUtcTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(value)) return false;
  return Number.isFinite(Date.parse(`${value.replace(' ', 'T')}Z`));
}

function sqliteTimestampWithinAction(value: unknown, result: SemanticActionResult): boolean {
  if (!validSqliteUtcTimestamp(value)) return false;
  const observed = Date.parse(`${String(value).replace(' ', 'T')}Z`);
  if (result.core_calls.length === 0 || result.terminal_outcome === 'RECOVERED_COMMIT') {
    // A recovered action's original start time is unknowable, but a claimed
    // governed timestamp still cannot post-date the recovery observation.
    return observed <= Date.parse(result.completed_at) + 1000;
  }
  return observed >= Date.parse(result.started_at) - 1000 && observed <= Date.parse(result.completed_at) + 1000;
}

function validateCompleteSupersedePredecessorRow(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  result: SemanticActionResult,
): string[] {
  const row = queryGet<Record<string, unknown>>(db, 'SELECT * FROM state_entries WHERE entry_id = ?', action.expected_before.entry_id);
  if (!row) return [`${action.action_id}: superseded predecessor row is missing`];
  const violations: string[] = [];
  const invalidTime = Date.parse(`${String(row.invalid_at).replace(' ', 'T')}Z`);
  const modifiedTime = Date.parse(`${String(row.modified_at).replace(' ', 'T')}Z`);
  if (row.invalid_at !== row.expired_at || !sqliteTimestampWithinAction(row.invalid_at, result) ||
      !sqliteTimestampWithinAction(row.modified_at, result) || modifiedTime < invalidTime) {
    violations.push(`${action.action_id}: predecessor invalid/expired/modified timestamp footprint mismatch`);
  }
  if (row.confidence_source !== 'bayesian') {
    violations.push(`${action.action_id}: predecessor confidence_source is not governed-core bayesian`);
  }
  return violations;
}

function validateCompleteNewStateEntryRow(
  db: Database,
  plan: SemanticPlan,
  action: SemanticAction,
  result: SemanticActionResult,
): string[] {
  if (action.disposition !== 'SUPERSEDE' && action.disposition !== 'BOOTSTRAP') return [];
  const entryId = action.disposition === 'SUPERSEDE' ? action.expected_successor_entry_id : action.candidate_key;
  const approved = action.disposition === 'SUPERSEDE' ? action.approved_successor : action.approved_entry;
  const row = queryGet<Record<string, unknown>>(db, 'SELECT * FROM state_entries WHERE entry_id = ?', entryId);
  if (!row) return [`${action.action_id}: complete governed-core state row is missing`];
  const barrier = plan.semantic_barriers.find(item => item.project_name === action.project_name)!;
  const predecessor = action.disposition === 'SUPERSEDE'
    ? queryGet<Record<string, unknown>>(db, 'SELECT * FROM state_entries WHERE entry_id = ?', action.expected_before.entry_id)
    : null;
  const metadataIncomplete = action.disposition === 'SUPERSEDE' && result.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE';
  const tags = metadataIncomplete && action.disposition === 'SUPERSEDE' ? action.inherited_tags : approved.tags;
  const expected: Record<string, unknown> = {
    entry_id: entryId,
    type: approved.type,
    section: approved.section,
    title: approved.title,
    content: approved.content,
    compact_summary: expectedCoreCompactSummary(approved.content),
    estimated_tokens: Math.ceil(approved.content.length / 4),
    valid_at: null,
    invalid_at: null,
    expired_at: null,
    executor_session_id: null,
    director_session_id: plan.director_attribution.on_behalf_of_session_id,
    actor_type: 'agent',
    actor_id: plan.director_attribution.on_behalf_of_actor_id,
    subject_type: approved.subject_type,
    subject_id: approved.subject_id,
    epistemic_status: approved.epistemic_status,
    foundational: approved.foundational ? 1 : 0,
    confidence: approved.confidence,
    confidence_source: 'explicit',
    merge_generation: 0,
    injection_priority: approved.injection_priority,
    version: metadataIncomplete ? 1 : approved.version,
    supersedes_id: predecessor?.id ?? null,
    supersession_reason: action.disposition === 'SUPERSEDE' ? action.reason : null,
    times_derived: 1,
    storage_strength: 0.5,
    retrieval_strength: 1,
    last_accessed_at: null,
    access_count: 0,
    avg_access_spacing_days: null,
    access_utility_sum: 0,
    twu: 0,
    twem: 0,
    last_twu_session_index: null,
    last_useful_accessed_at: null,
    avg_useful_spacing_days: null,
    negative_feedback_count: 0,
    created_session_index: null,
    last_useful_accessed_session_index: null,
    avg_session_gap: null,
    preserve_until: predecessor?.preserve_until ?? null,
    tags: tags.length > 0 ? JSON.stringify(tags) : null,
    triggers: predecessor?.triggers ?? null,
    content_hash: approved.content_hash,
    embedding_status: 'pending',
    metadata: approved.metadata_json,
  };
  const observed = { ...row };
  const internalId = Number(observed.id);
  const createdAt = observed.created_at;
  const modifiedAt = observed.modified_at;
  delete observed.id;
  delete observed.created_at;
  delete observed.modified_at;
  const violations: string[] = [];
  if (!Number.isSafeInteger(internalId) || internalId <= barrier.state_entries_max_id) {
    violations.push(`${action.action_id}: governed-core state row internal ID is outside the approved append range`);
  }
  if (!sqliteTimestampWithinAction(createdAt, result) || !sqliteTimestampWithinAction(modifiedAt, result) ||
      Date.parse(`${String(modifiedAt).replace(' ', 'T')}Z`) < Date.parse(`${String(createdAt).replace(' ', 'T')}Z`)) {
    violations.push(`${action.action_id}: governed-core state row timestamp contract mismatch`);
  }
  if (!sameCanonicalJson(observed, expected)) {
    violations.push(`${action.action_id}: governed-core state row contains an unapproved column value`);
  }
  return violations;
}

function validateCompleteEvidenceRows(
  db: Database,
  action: SemanticAction,
  result: SemanticActionResult,
): string[] {
  const violations: string[] = [];
  const validateCreatedAt = (value: unknown, label: string): void => {
    if (!sqliteTimestampWithinAction(value, result)) violations.push(`${action.action_id}: ${label} created_at is outside the governed action bounds`);
  };
  if (result.history_ids.length > 0) {
    const placeholders = result.history_ids.map(() => '?').join(', ');
    const rows = queryAll<Record<string, unknown>>(db,
      `SELECT h.* FROM state_history h WHERE h.id IN (${placeholders}) ORDER BY h.id`, ...result.history_ids);
    if (rows.length !== result.history_ids.length) violations.push(`${action.action_id}: history evidence row set is incomplete`);
    const ids = rows.map(row => Number(row.id));
    if (!sameNumberSet(ids, result.history_ids)) violations.push(`${action.action_id}: history evidence IDs differ from result`);
    const byEntry = new Map<number, Record<string, unknown>[]>();
    for (const row of rows) {
      validateCreatedAt(row.created_at, 'history');
      const expectedKeys = ['id','state_entry_id','action','sequence_number','field_changed','old_value','new_value','change_reason','actor_type','actor_id','session_id','created_at'];
      // CP-stm-104 migration 17 adds the nullable write_id; a database with or without it has a known column set.
      const keys = Object.keys(row).filter(key => key !== 'write_id');
      if (JSON.stringify(keys.sort(compareText)) !== JSON.stringify(expectedKeys.sort(compareText))) {
        violations.push(`${action.action_id}: history evidence schema/column set mismatch`);
      }
      const key = Number(row.state_entry_id);
      const list = byEntry.get(key) ?? [];
      list.push(row);
      byEntry.set(key, list);
    }
    for (const [entryInternalId, entryRows] of byEntry) {
      const excluded = result.history_ids.map(() => '?').join(', ');
      const prior = queryGet<{ value: number }>(db,
        `SELECT COALESCE(MAX(sequence_number),0) AS value FROM state_history WHERE state_entry_id=? AND id NOT IN (${excluded})`,
        entryInternalId, ...result.history_ids,
      )?.value ?? 0;
      entryRows.sort((a, b) => Number(a.id) - Number(b.id));
      entryRows.forEach((row, index) => {
        if (Number(row.sequence_number) !== prior + index + 1) {
          violations.push(`${action.action_id}: history sequence_number is not the exact governed append sequence`);
        }
      });
    }
  }
  if (result.audit_ids.length > 0) {
    const placeholders = result.audit_ids.map(() => '?').join(', ');
    const rows = queryAll<Record<string, unknown>>(db,
      `SELECT a.* FROM write_audit_log a WHERE a.id IN (${placeholders}) ORDER BY a.id`, ...result.audit_ids);
    if (rows.length !== result.audit_ids.length || !sameNumberSet(rows.map(row => Number(row.id)), result.audit_ids)) {
      violations.push(`${action.action_id}: audit evidence row set differs from result`);
    }
    for (const row of rows) {
      validateCreatedAt(row.created_at, 'audit');
      const expectedProposed = action.disposition === 'BOOTSTRAP' && row.action === 'CREATE'
        ? action.approved_entry.content
        : null;
      if (row.proposed_content !== expectedProposed || row.existing_content !== null || row.similarity_score !== null) {
        violations.push(`${action.action_id}: audit evidence contains non-core proposal/similarity values`);
      }
      const expectedKeys = ['id','action','target_state_entry_id','proposed_content','existing_content','similarity_score','decision_reason','actor_type','actor_id','session_id','processing_tier','created_at'];
      if (JSON.stringify(Object.keys(row).sort(compareText)) !== JSON.stringify(expectedKeys.sort(compareText))) {
        violations.push(`${action.action_id}: audit evidence schema/column set mismatch`);
      }
    }
  }
  if (action.disposition === 'SUPERSEDE' && result.disposition === 'SUPERSEDE') {
    const row = queryGet<Record<string, unknown>>(db, 'SELECT * FROM state_lineage WHERE id = ?', result.lineage.id);
    const predecessorId = queryGet<{ id: number }>(db, 'SELECT id FROM state_entries WHERE entry_id = ?', action.expected_before.entry_id)?.id;
    const successorId = queryGet<{ id: number }>(db, 'SELECT id FROM state_entries WHERE entry_id = ?', action.expected_successor_entry_id)?.id;
    if (!row || Number(row.synthesized_state_entry_id) !== successorId || Number(row.source_state_entry_id) !== predecessorId ||
        row.source_session_id !== action.approved_successor.director_session_id || row.contribution_type !== 'primary') {
      violations.push(`${action.action_id}: complete lineage row footprint mismatch`);
    } else {
      validateCreatedAt(row.created_at, 'lineage');
      const expectedKeys = ['id','synthesized_state_entry_id','source_state_entry_id','source_session_id','contribution_type','created_at'];
      if (JSON.stringify(Object.keys(row).sort(compareText)) !== JSON.stringify(expectedKeys.sort(compareText))) {
        violations.push(`${action.action_id}: lineage evidence schema/column set mismatch`);
      }
    }
  }
  return violations;
}

function validateCp060CompleteCoreFootprint(
  db: Database,
  plan: SemanticPlan,
  action: SemanticAction,
  result: SemanticActionResult,
): string[] {
  return [
    ...(action.disposition === 'SUPERSEDE' ? validateCompleteSupersedePredecessorRow(db, action, result) : []),
    ...validateCompleteNewStateEntryRow(db, plan, action, result),
    ...validateCompleteEvidenceRows(db, action, result),
  ];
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

/**
 * Action-scoped, read-only validation used by the private executor immediately
 * after each governed core call and when reconstructing a committed prefix.
 * This is deliberately narrower than the aggregate semantic verifier.
 */
export function verifyCp060ActionLiveEffect(input: {
  db: Database;
  plan: SemanticPlan;
  compiled: CompiledSemanticAction;
  result: SemanticActionResult;
}): string[] {
  const { db, plan, compiled, result } = input;
  const action = compiled.authority;
  const barrier = plan.semantic_barriers.find(item => item.project_name === action.project_name);
  const violations: string[] = [];
  if (!barrier) return [`${action.action_id}: missing semantic barrier`];
  if (
    result.action_id !== action.action_id || result.disposition !== action.disposition ||
    result.project_name !== action.project_name || result.project_uuid !== action.project_uuid ||
    comparablePath(result.target_db_path) !== comparablePath(compiled.canonical_db_path)
  ) violations.push(`${action.action_id}: result identity differs from compiled action`);
  const started = Date.parse(result.started_at);
  const completed = Date.parse(result.completed_at);
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) {
    violations.push(`${action.action_id}: invalid action timing bounds`);
  }
  for (let index = 0; index < result.core_calls.length; index++) {
    const call = result.core_calls[index]!;
    if (call.ordinal !== index && !(action.disposition === 'SUPERSEDE' && call.ordinal === 1 && result.core_calls.length === 1)) {
      violations.push(`${action.action_id}: core call ordinal/order mismatch`);
    }
    const callStart = Date.parse(call.started_at);
    const callEnd = Date.parse(call.completed_at);
    if (callEnd < callStart || callStart < started || callEnd > completed) {
      violations.push(`${action.action_id}: core call timing escapes action bounds`);
    }
  }
  for (const id of result.history_ids) if (id <= barrier.state_history_max_id) violations.push(`${action.action_id}: stale history evidence ID`);
  for (const id of result.audit_ids) if (id <= barrier.write_audit_log_max_id) violations.push(`${action.action_id}: stale audit evidence ID`);

  if (action.disposition === 'UPDATE' && result.disposition === 'UPDATE') {
    const changedFields = cp060UpdateChangedFields(action);
    const live = readCp060SemanticEntry(db, action.expected_after.entry_id);
    if (!sameCanonicalJson(live, action.expected_after) ||
        !sameCanonicalJson(result.before, action.expected_before) ||
        !sameCanonicalJson(result.after, action.expected_after)) {
      violations.push(`${action.action_id}: UPDATE exact state mismatch`);
    }
    if (!validateUpdateEvidenceFootprint(db, action, result, plan)) violations.push(`${action.action_id}: UPDATE evidence mismatch`);
    if (result.history_ids.length !== changedFields.length || result.audit_ids.length !== 1) violations.push(`${action.action_id}: UPDATE evidence cardinality mismatch`);
  } else if (action.disposition === 'SUPERSEDE' && result.disposition === 'SUPERSEDE') {
    const inspection = inspectCp060SupersedeRecoveryState(db, plan, action, barrier);
    const expectedState = result.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE' ? 'METADATA_INCOMPLETE' : 'COMPLETE';
    if (inspection.state !== expectedState) violations.push(`${action.action_id}: SUPERSEDE recovery state mismatch`);
    const evidenceValid = expectedState === 'COMPLETE'
      ? validateSupersedeEvidenceFootprint(db, action, result, plan)
      : validateSupersedeBaseEvidenceFootprint(db, action, result, plan);
    if (!evidenceValid) violations.push(`${action.action_id}: SUPERSEDE evidence mismatch`);
    // CP-stm-091 C7.4: n bound retirement rows, plus the successor's creation row, plus the follow-up's tags row.
    const retirementRows = cp060SupersedeRetirementFields(action.expected_before).length;
    const expectedHistory = expectedState === 'COMPLETE' ? retirementRows + 2 : retirementRows + 1;
    const expectedAudit = expectedState === 'COMPLETE' ? 3 : 2;
    if (result.history_ids.length !== expectedHistory || result.audit_ids.length !== expectedAudit) {
      violations.push(`${action.action_id}: SUPERSEDE evidence cardinality mismatch`);
    }
    if (result.lineage.id <= barrier.state_lineage_max_id || !result.lineage.exists) {
      violations.push(`${action.action_id}: SUPERSEDE lineage evidence mismatch`);
    }
  } else if (action.disposition === 'BOOTSTRAP' && result.disposition === 'BOOTSTRAP') {
    const live = readCp060SemanticEntry(db, action.candidate_key);
    const expected = { ...action.approved_entry, entry_id: action.candidate_key, invalid_at: null, expired_at: null, confidence_source: 'explicit' };
    if (!sameCanonicalJson(live, expected) || !sameCanonicalJson(result.after, expected)) {
      violations.push(`${action.action_id}: BOOTSTRAP exact state mismatch`);
    }
    if (!validateBootstrapEvidenceFootprint(db, action, result, plan)) violations.push(`${action.action_id}: BOOTSTRAP evidence mismatch`);
    if (result.history_ids.length !== 1 || result.audit_ids.length !== 1) violations.push(`${action.action_id}: BOOTSTRAP evidence cardinality mismatch`);
  } else if (action.disposition === 'NO_ACTION' && result.disposition === 'NO_ACTION') {
    const live = action.expected_before
      ? readCp060SemanticEntry(db, action.expected_before.entry_id)
      : readCp060SemanticEntry(db, action.absence_entry_id!);
    if (JSON.stringify(live) !== JSON.stringify(action.expected_before) || result.history_ids.length || result.audit_ids.length || result.core_calls.length) {
      violations.push(`${action.action_id}: NO_ACTION is not exact zero-call state`);
    }
  } else {
    violations.push(`${action.action_id}: result disposition mismatch`);
  }

  const affectedEntryIds = action.disposition === 'SUPERSEDE'
    ? [action.expected_before.entry_id, action.expected_successor_entry_id]
    : action.disposition === 'BOOTSTRAP'
      ? [action.candidate_key]
      : action.expected_before ? [action.expected_before.entry_id] : [];
  for (const entryId of affectedEntryIds) {
    const row = queryGet<{ id: number; embedding_status: string }>(db, 'SELECT id, embedding_status FROM state_entries WHERE entry_id = ?', entryId);
    if (!row) continue;
    const fts = queryGet<{ cnt: number }>(db, 'SELECT COUNT(*) AS cnt FROM state_entries_fts WHERE rowid = ?', row.id)?.cnt ?? 0;
    if (fts !== 1) violations.push(`${action.action_id}: FTS logical row missing for ${entryId}`);
    if ((action.disposition === 'SUPERSEDE' && entryId === action.expected_successor_entry_id) || action.disposition === 'BOOTSTRAP') {
      if (row.embedding_status !== 'pending') violations.push(`${action.action_id}: new entry is not pending embedding`);
      try {
        const vec = queryGet<{ cnt: number }>(db, 'SELECT COUNT(*) AS cnt FROM vec_state_entries WHERE rowid = ?', row.id)?.cnt ?? 0;
        if (vec !== 0) violations.push(`${action.action_id}: new entry unexpectedly has vec row`);
      } catch { /* no vec table means no new vec row */ }
    }
  }
  violations.push(...validateCp060CompleteCoreFootprint(db, plan, action, result));
  return [...new Set(violations)];
}

function predecessorMatchesApprovedTransition(
  before: SemanticEntryExpectation,
  live: SemanticEntryExpectation,
  approved: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>['approved_predecessor_after'],
): boolean {
  return live.invalid_at !== null && JSON.stringify({
    ...live,
    invalid_at: before.invalid_at,
    expired_at: before.expired_at,
    epistemic_status: before.epistemic_status,
    confidence: before.confidence,
    confidence_source: before.confidence_source,
    injection_priority: before.injection_priority,
  }) === JSON.stringify(before) &&
    live.epistemic_status === approved.epistemic_status &&
    live.injection_priority === approved.injection_priority &&
    live.confidence === approved.confidence;
}

function successorCoreMatchesApproved(
  live: SemanticEntryExpectation,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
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
    // CP-stm-091 C7.1: the successor's two newly bound fields have their specified creation values.
    live.confidence_source === 'explicit' &&
    live.expired_at === null &&
    live.actor_type === approved.actor_type &&
    live.actor_id === approved.actor_id &&
    live.executor_session_id === null &&
    approved.executor_session_id === null &&
    live.director_session_id === approved.director_session_id;
}

/** Exported for the CP-stm-091 contract tests (cp091-cp060-contract.test.ts). */
export function successorMatchesRecoverableBase(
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
  state: 'COMPLETE' | 'METADATA_INCOMPLETE' | 'NOT_RECOVERABLE';
  violations: string[];
}

export function inspectCp060SupersedeRecoveryState(
  db: Database,
  plan: SemanticPlan,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  barrier: z.infer<typeof semanticBarrierSchema>,
): SupersedeRecoveryInspection {
  const predecessor = readCp060SemanticEntry(db, action.expected_before.entry_id);
  const successor = readCp060SemanticEntry(db, action.expected_successor_entry_id);
  const violations: string[] = [];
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
  const successorCoreValid = successor !== null && successorCoreMatchesApproved(successor, action);
  const lineageValid = lineageRows.length === 1 &&
    lineageRows[0]!.id > barrier.state_lineage_max_id &&
    lineageRows[0]!.contribution_type === 'primary' &&
    lineageRows[0]!.source_session_id === plan.director_attribution.on_behalf_of_session_id;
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

  const complete = successor !== null && entryMatchesTemplate(successor, action.approved_successor);
  if (complete && !completeEvidenceValid) {
    violations.push('complete supersession evidence mismatch');
  } else if (!complete && !baseEvidenceValid) {
    violations.push('base supersession evidence mismatch');
  }
  const recoverable = violations.length === 0 && successor !== null &&
    successorMatchesRecoverableBase(successor, action) && !complete && baseEvidenceValid;
  return {
    action_id: action.action_id,
    state: complete && violations.length === 0 ? 'COMPLETE' : recoverable ? 'METADATA_INCOMPLETE' : 'NOT_RECOVERABLE',
    violations,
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
    return inspectCp060SupersedeRecoveryState(connection.db, planArtifact.value, action, barrier);
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

// performance.now() and wall-clock timestamps are sampled independently around
// async SQLite calls. Permit only a small accounting tolerance for that sampling
// skew; it is not authority to overlap or reorder calls.
const CP060_ATTEMPT_TIMER_TOLERANCE_MS = 250;

function verifyCp060AttemptExecutionRelationships(input: {
  attempts: readonly SemanticAttempt[];
  orderedActionIds: readonly string[];
  finalExecutionId: string;
}): string[] {
  const violations: string[] = [];
  const byExecution = new Map<string, SemanticAttempt[]>();
  for (const attempt of input.attempts) {
    const group = byExecution.get(attempt.execution_id) ?? [];
    group.push(attempt);
    byExecution.set(attempt.execution_id, group);
  }

  for (const [executionId, unsorted] of byExecution) {
    const attempts = [...unsorted].sort((a, b) => a.attempt_order - b.attempt_order);
    const actionIds = attempts.map(attempt => attempt.action_id);
    const expectedPrefix = input.orderedActionIds.slice(0, attempts.length);
    const isFinal = executionId === input.finalExecutionId;
    if (JSON.stringify(actionIds) !== JSON.stringify(expectedPrefix) ||
        (isFinal && actionIds.length !== input.orderedActionIds.length)) {
      violations.push(`${executionId}: execution action sequence is not the exact ${isFinal ? 'full packet' : 'packet prefix'}`);
    }

    const process = attempts[0]?.process;
    if (!process) continue;
    if (Date.parse(process.process_started_at) > Date.parse(attempts[0]!.started_at)) {
      violations.push(`${executionId}: process starts after its first attempt`);
    }

    let priorAttemptEnd = Number.NEGATIVE_INFINITY;
    for (const attempt of attempts) {
      const attemptStart = Date.parse(attempt.started_at);
      const attemptEnd = Date.parse(attempt.completed_at);
      if (attemptStart < priorAttemptEnd) {
        violations.push(`${attempt.action_id}: attempts within execution overlap or are not chronological`);
      }
      priorAttemptEnd = attemptEnd;

      let priorOrdinal = -1;
      let priorCallEnd = Number.NEGATIVE_INFINITY;
      let callDurationSum = 0;
      for (const call of attempt.core_calls) {
        const callStart = Date.parse(call.started_at);
        const callEnd = Date.parse(call.completed_at);
        if (call.ordinal <= priorOrdinal || callStart < priorCallEnd || callStart < attemptStart || callEnd > attemptEnd ||
            callEnd < callStart || call.monotonic_duration_ms > attempt.monotonic_duration_ms + CP060_ATTEMPT_TIMER_TOLERANCE_MS) {
          violations.push(`${attempt.action_id}: core calls violate ordinal/temporal/duration relations`);
        }
        priorOrdinal = call.ordinal;
        priorCallEnd = callEnd;
        callDurationSum += call.monotonic_duration_ms;
      }
      if (callDurationSum > attempt.monotonic_duration_ms + CP060_ATTEMPT_TIMER_TOLERANCE_MS) {
        violations.push(`${attempt.action_id}: sequential core-call durations exceed attempt duration tolerance`);
      }
    }
  }
  return violations;
}

export function verifySemanticDatabase(input: {
  structuredPlanBytes: Uint8Array;
  semanticPlanBytes: Uint8Array;
  approvedSemanticPlanSha256: string;
  semanticResultsBytes: Uint8Array;
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
  semanticExecutionInputBytes: Uint8Array;
  runnerSourceBytes: Uint8Array;
  documentaryContractBytes: Uint8Array;
  frozenMarkdownBaselineBytes: Uint8Array;
  attemptDirectory: string;
}): SemanticVerificationResult {
  const structured = parseStructuredPlan(input.structuredPlanBytes);
  const planArtifact = parseSemanticPlan(input.semanticPlanBytes);
  if (planArtifact.sha256 !== input.approvedSemanticPlanSha256) {
    throw new AgentIdentityValidationError('approved semantic-plan digest mismatch');
  }
  const resultsArtifact = parseSemanticResults(input.semanticResultsBytes);
  const targetsArtifact = parseTargetsManifest(input.targetsBytes);
  const snapshotsArtifact = parseSnapshotsManifest(input.snapshotsBytes);
  const packetArtifact = parseSemanticExecutionInput(input.semanticExecutionInputBytes);
  const runnerArtifact = parseRunnerSourceManifest(input.runnerSourceBytes);
  const documentaryArtifact = parseDocumentaryContractManifest(input.documentaryContractBytes);
  const frozenArtifact = parseFrozenMarkdownBaseline(input.frozenMarkdownBaselineBytes);
  validateSemanticPlanAgainstTargets(planArtifact.value, targetsArtifact.value);
  for (const [actual, expected, label] of [
    [resultsArtifact.value.structured_plan_sha256, structured.sha256, 'results/structured plan'],
    [resultsArtifact.value.semantic_plan_sha256, planArtifact.sha256, 'results/semantic plan'],
    [resultsArtifact.value.targets_sha256, targetsArtifact.sha256, 'results/targets'],
    [resultsArtifact.value.snapshots_sha256, snapshotsArtifact.sha256, 'results/snapshots'],
    [resultsArtifact.value.semantic_execution_input_sha256, packetArtifact.sha256, 'results/packet'],
    [resultsArtifact.value.runner_source_sha256, runnerArtifact.sha256, 'results/runner'],
    [structured.value.semantic_plan_sha256, planArtifact.sha256, 'structured/semantic plan'],
    [structured.value.semantic_execution_input_sha256, packetArtifact.sha256, 'structured/packet'],
    [structured.value.runner_source_sha256, runnerArtifact.sha256, 'structured/runner'],
    [structured.value.documentary_contract_sha256, documentaryArtifact.sha256, 'structured/documentary'],
    [structured.value.frozen_markdown_baseline_sha256, frozenArtifact.sha256, 'structured/frozen'],
    [packetArtifact.value.semantic_plan_sha256, planArtifact.sha256, 'packet/semantic plan'],
    [packetArtifact.value.targets_sha256, targetsArtifact.sha256, 'packet/targets'],
    [packetArtifact.value.snapshots_sha256, snapshotsArtifact.sha256, 'packet/snapshots'],
    [packetArtifact.value.runner_source_sha256, runnerArtifact.sha256, 'packet/runner'],
  ] as const) {
    if (actual !== expected) throw new AgentIdentityValidationError(`${label} digest mismatch`);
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
  const approvedOrder = packetArtifact.value.ordered_actions.map(action => action.action_id);
  const resultOrder = resultsArtifact.value.results.map(result => result.action_id);
  if (JSON.stringify(resultOrder) !== JSON.stringify(approvedOrder)) {
    violations.push('semantic results do not preserve exact packet/action total order');
  }
  const evidence = readCp060AttemptEvidenceDirectory({ directory: input.attemptDirectory });
  if (!sameCanonicalJson(evidence.attempts, resultsArtifact.value.attempts)) {
    violations.push('semantic aggregate attempts are not the exact plan-bound attempt-directory artifacts');
  }
  if (!sameCanonicalJson(evidence.manifest, resultsArtifact.value.attempt_manifest)) {
    violations.push('semantic aggregate attempt manifest does not exactly enumerate the attempt directory');
  }
  violations.push(...verifyCp060AttemptExecutionRelationships({
    attempts: evidence.attempts,
    orderedActionIds: approvedOrder,
    finalExecutionId: resultsArtifact.value.execution_id,
  }));
  const compiledById = new Map(packetArtifact.value.ordered_actions.map(action => [action.action_id, action]));
  const projectsByName = new Map(structured.value.projects.map(project => [project.project_name, project]));
  const latestSuccessByAction = new Map<string, SemanticAttempt>();
  const processByExecutionId = new Map<string, SemanticAttempt['process']>();
  for (const attempt of evidence.attempts) {
    const executionProcess = processByExecutionId.get(attempt.execution_id);
    if (executionProcess && !sameCanonicalJson(executionProcess, attempt.process)) {
      violations.push(`${attempt.action_id}: attempts sharing execution_id disagree on process identity`);
    } else if (!executionProcess) {
      processByExecutionId.set(attempt.execution_id, attempt.process);
    }
    const compiled = compiledById.get(attempt.action_id);
    const project = projectsByName.get(attempt.project_name);
    if (!compiled || !project) {
      violations.push(`${attempt.action_id}: attempt does not identify an approved packet action/project`);
      continue;
    }
    if (attempt.action_ids.length !== 1 || attempt.action_ids[0] !== compiled.action_id) {
      violations.push(`${attempt.action_id}: attempt action-id evidence mismatch`);
    }
    for (const [field, expected] of [
      ['run_id', resultsArtifact.value.run_id],
      ['semantic_plan_sha256', resultsArtifact.value.semantic_plan_sha256],
      ['structured_plan_sha256', resultsArtifact.value.structured_plan_sha256],
      ['targets_sha256', resultsArtifact.value.targets_sha256],
      ['snapshots_sha256', resultsArtifact.value.snapshots_sha256],
      ['semantic_execution_input_sha256', resultsArtifact.value.semantic_execution_input_sha256],
      ['runner_source_sha256', resultsArtifact.value.runner_source_sha256],
      ['frozen_markdown_baseline_sha256', frozenArtifact.sha256],
      ['documentary_contract_sha256', documentaryArtifact.sha256],
    ] as const) {
      if (attempt[field] !== expected) violations.push(`${attempt.action_id}: attempt ${field} authority mismatch`);
    }
    if (attempt.disposition !== compiled.disposition || attempt.project_uuid !== compiled.project_uuid ||
        comparablePath(attempt.target_db_path) !== comparablePath(compiled.canonical_db_path) ||
        !sameCanonicalJson(attempt.target_file_identity, project.source_file_identity) ||
        attempt.packet_action_sha256 !== sha256ExactBytes(serializeDeterministicJson(compiled)) ||
        !sameCanonicalJson(attempt.expected_effects, compiled.expected_stable_effects)) {
      violations.push(`${attempt.action_id}: attempt target/action/effect authority mismatch`);
    }
    const attemptStart = Date.parse(attempt.started_at);
    const attemptEnd = Date.parse(attempt.completed_at);
    if (!Number.isFinite(attemptStart) || !Number.isFinite(attemptEnd) || attemptEnd < attemptStart) {
      violations.push(`${attempt.action_id}: attempt timing is invalid`);
    }
    const seenOrdinals = new Set<number>();
    for (const call of attempt.core_calls) {
      const expected = compiled.core_calls.find(candidate => candidate.ordinal === call.ordinal);
      if (!expected || expected.symbol !== call.symbol || seenOrdinals.has(call.ordinal) ||
          Date.parse(call.started_at) < attemptStart || Date.parse(call.completed_at) > attemptEnd ||
          Date.parse(call.completed_at) < Date.parse(call.started_at)) {
        violations.push(`${attempt.action_id}: attempt core-call order/symbol/timing evidence mismatch`);
      }
      seenOrdinals.add(call.ordinal);
    }
    if (attempt.action_result === null) {
      if (attempt.action_result_sha256 !== null || attempt.artifact_status !== 'FAILURE') {
        violations.push(`${attempt.action_id}: null attempt result is not a typed failure`);
      }
    } else {
      if (attempt.action_result_sha256 !== sha256ExactBytes(serializeDeterministicJson(attempt.action_result)))
        violations.push(`${attempt.action_id}: attempt embedded result digest mismatch`);
      if (attempt.action_result.action_id !== attempt.action_id || attempt.action_result.disposition !== attempt.disposition ||
          attempt.action_result.project_name !== compiled.project_name ||
          attempt.action_result.project_uuid !== compiled.project_uuid ||
          comparablePath(attempt.action_result.target_db_path) !== comparablePath(compiled.canonical_db_path))
        violations.push(`${attempt.action_id}: attempt embedded result identity mismatch`);
      if (!sameCanonicalJson(attempt.action_result.core_calls, attempt.core_calls))
        violations.push(`${attempt.action_id}: attempt embedded core-call evidence mismatch`);
      if (Date.parse(attempt.action_result.started_at) < attemptStart || Date.parse(attempt.action_result.completed_at) > attemptEnd)
        violations.push(`${attempt.action_id}: attempt embedded result timing mismatch`);
    }
    if (attempt.artifact_status === 'SUCCESS') {
      if (attempt.post_call_classification !== 'COMPLETE' ||
          attempt.action_result.terminal_outcome !== attempt.terminal_outcome) {
        violations.push(`${attempt.action_id}: successful attempt does not prove exact COMPLETE state`);
      }
      latestSuccessByAction.set(attempt.action_id, attempt);
    } else if (
      (attempt.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE') !==
      (attempt.post_call_classification === 'METADATA_INCOMPLETE')
    ) {
      violations.push(`${attempt.action_id}: failure outcome/post-call classification mismatch`);
    }
  }
  for (const compiled of packetArtifact.value.ordered_actions) {
    const attempt = latestSuccessByAction.get(compiled.action_id);
    const result = resultsArtifact.value.results.find(item => item.action_id === compiled.action_id);
    if (!attempt || !attempt.action_result || !result) {
      violations.push(`${compiled.action_id}: no successful attempt proves the final result`);
      continue;
    }
    if (!sameCanonicalJson(attempt.action_result, result)) {
      violations.push(`${compiled.action_id}: final result is not derived from the latest successful attempt artifact`);
    }
    if (attempt.execution_id !== resultsArtifact.value.execution_id ||
        !sameCanonicalJson(attempt.process, resultsArtifact.value.process)) {
      violations.push(`${compiled.action_id}: final-result success is not bound to aggregate execution/process identity`);
    }
    const action = compiled.authority;
    const compiledCalls = compileCoreCalls(planArtifact.value, action);
    const expectedCalls = result.terminal_outcome === 'RECOVERED_COMMIT'
      ? result.core_calls.length === 0 ? [] : compiledCalls.slice(-result.core_calls.length)
      : result.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE'
        ? compiledCalls.slice(0, result.core_calls.length)
        : compiledCalls;
    if (result.core_calls.length !== expectedCalls.length) {
      violations.push(`${action.action_id}: governed core-call cardinality mismatch`);
    }
    for (let index = 0; index < result.core_calls.length; index++) {
      const actual = result.core_calls[index]!;
      const expected = expectedCalls[index];
      if (!expected || actual.symbol !== expected.symbol || actual.ordinal !== expected.ordinal) {
        violations.push(`${action.action_id}: governed core-call symbol/order mismatch`);
      }
      if (actual.error !== null && result.terminal_outcome !== 'SUPERSEDED_METADATA_INCOMPLETE') {
        violations.push(`${action.action_id}: completed result claims a governed core-call error`);
      }
      if (expected && actual.error === null) {
        if (expected.symbol === 'updateEntry') {
          const expectedEntryId = String(expected.input.entry_id);
          const expectedVersion = result.disposition === 'SUPERSEDE'
            ? result.successor_after.version
            : result.disposition === 'UPDATE' ? result.after.version : null;
          const expectedFields = result.disposition === 'SUPERSEDE'
            ? ['tags']
            : result.disposition === 'UPDATE'
              ? cp060UpdateChangedFields(action as Extract<SemanticAction, { disposition: 'UPDATE' }>)
              : [];
          const expectedHistoryId = result.disposition === 'SUPERSEDE'
            ? result.history_ids.at(-1)
            : result.history_ids[0];
          if (!sameCanonicalJson(Object.keys(actual.output).sort(compareText), ['entry_id', 'fields_changed', 'history_id', 'version'].sort(compareText)) ||
              actual.output.entry_id !== expectedEntryId || actual.output.version !== expectedVersion ||
              !sameCanonicalJson(actual.output.fields_changed, expectedFields) ||
              typeof actual.output.history_id !== 'number' || !Number.isSafeInteger(actual.output.history_id) ||
              actual.output.history_id !== expectedHistoryId ||
              'warnings' in actual.output) {
            violations.push(`${action.action_id}: updateEntry core-output evidence mismatch`);
          }
        } else if (expected.symbol === 'supersedeEntry') {
          if (!sameCanonicalJson(Object.keys(actual.output).sort(compareText), ['new_entry_id', 'old_entry_id', 'old_entry_invalidated_at', 'successor_metadata', 'compact_summary_status'].sort(compareText)) ||
              actual.output.new_entry_id !== (action.disposition === 'SUPERSEDE' ? action.expected_successor_entry_id : null) ||
              actual.output.old_entry_id !== String(expected.input.entry_id) ||
              (result.disposition === 'SUPERSEDE' && actual.output.old_entry_invalidated_at !== result.predecessor_after.invalid_at) ||
              actual.output.compact_summary_status !== (Math.ceil(String(expected.input.new_content).length / 4) <= COMPACT_SUMMARY_PASSTHROUGH_TOKENS ? 'content_passthrough' : 'pending')) {
            violations.push(`${action.action_id}: supersedeEntry core-output evidence mismatch`);
          }
        } else if (!sameCanonicalJson(Object.keys(actual.output).sort(compareText), ['entry_id', 'action', 'similar_entry', 'compact_summary_status'].sort(compareText)) ||
                   actual.output.entry_id !== (action.disposition === 'BOOTSTRAP' ? action.candidate_key : null) || actual.output.action !== 'CREATE' ||
                   actual.output.similar_entry !== null ||
                   actual.output.compact_summary_status !== (Math.ceil(String(expected.input.content).length / 4) <= COMPACT_SUMMARY_PASSTHROUGH_TOKENS ? 'content_passthrough' : 'pending')) {
          violations.push(`${action.action_id}: writeEntry core-output evidence mismatch`);
        }
      }
    }
  }
  const lastAttempt = evidence.attempts.at(-1);
  if (!lastAttempt || lastAttempt.execution_id !== resultsArtifact.value.execution_id ||
      !sameCanonicalJson(lastAttempt.process, resultsArtifact.value.process)) {
    violations.push('semantic aggregate execution/process does not match the final persisted attempt');
  }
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
      if (
        !result ||
        result.disposition !== action.disposition ||
        result.project_name !== action.project_name ||
        result.project_uuid !== action.project_uuid ||
        comparablePath(result.target_db_path) !== comparablePath(action.db_path)
      ) {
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
      if (action.disposition === 'SUPERSEDE' && result.disposition === 'SUPERSEDE') {
        const call = result.core_calls.find(item => item.symbol === 'supersedeEntry');
        if (call) {
          const predecessor = queryGet<{ preserve_until: string | null }>(db,
            'SELECT preserve_until FROM state_entries WHERE entry_id = ?', action.expected_before.entry_id);
          const expectedMetadata = {
            type: { value: 'agent_state', source: 'explicit' },
            injection_priority: { value: 'ALWAYS_LOADED', source: 'explicit' },
            // CP-stm-091 (audit I3): the compiled SUPERSEDE call supplies foundational: true, so the successor's
            // flag is explicit whatever the predecessor's was.
            foundational: { value: true, source: 'explicit' },
            preserve_until: { value: predecessor?.preserve_until ?? null, source: 'inherited' },
          };
          if (!sameCanonicalJson(call.output.successor_metadata, expectedMetadata)) {
            violations.push(`${action.action_id}: supersedeEntry successor_metadata evidence mismatch`);
          }
        }
      }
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
        const live = readCp060SemanticEntry(db, action.expected_after.entry_id);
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
        const predecessor = readCp060SemanticEntry(db, action.expected_before.entry_id);
        const successor = readCp060SemanticEntry(db, action.expected_successor_entry_id);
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
          lineageRows[0]!.source_session_id === planArtifact.value.director_attribution.on_behalf_of_session_id;
        const predecessorValid = predecessor !== null && predecessorMatchesApprovedTransition(
          action.expected_before,
          predecessor,
          action.approved_predecessor_after,
        );
        const successorCoreValid = successor !== null && successorCoreMatchesApproved(successor, action);
        const successorComplete = successor !== null && successor.invalid_at === null && entryMatchesTemplate(
          successor,
          action.approved_successor,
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
        const liveRecovery = inspectCp060SupersedeRecoveryState(db, planArtifact.value, action, beforeBarrier);
        const narrowlyRecoverable = liveRecovery.state === 'METADATA_INCOMPLETE';
        if (
          narrowlyRecoverable
        ) {
          violations.push(`${action.action_id}: supersede follow-up metadata incomplete`);
          recoveryRequiredActionIds.push(action.action_id);
        } else if (successorComplete && (!result.follow_up_complete || result.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE')) {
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
        const expectedEvidenceValid = result.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE'
          ? baseEvidenceValid
          : completeEvidenceValid;
        if (!expectedEvidenceValid) {
          violations.push(`${action.action_id}: governed SUPERSEDE evidence footprint mismatch`);
        }
      } else if (action.disposition === 'BOOTSTRAP' && result.disposition === 'BOOTSTRAP') {
        const live = readCp060SemanticEntry(db, result.created_entry_id);
        if (
          result.created_entry_id !== action.candidate_key ||
          result.before !== null ||
          !live ||
          live.invalid_at !== null ||
          !entryMatchesTemplate(live, action.approved_entry) ||
          JSON.stringify(result.after) !== JSON.stringify(live)
        ) {
          violations.push(`${action.action_id}: live/result BOOTSTRAP state mismatch`);
        }
        if (cp060SemanticAbsenceGuardCount(db, action.absence_guard) !== 1) {
          violations.push(`${action.action_id}: bootstrap guard does not resolve to exactly the approved created entry`);
        }
        if (!validateBootstrapEvidenceFootprint(db, action, result, planArtifact.value)) {
          violations.push(`${action.action_id}: governed BOOTSTRAP evidence footprint mismatch`);
        }
        setFor(expectedCreatedEntries, action.project_name).add(result.created_entry_id);
      } else if (action.disposition === 'NO_ACTION' && result.disposition === 'NO_ACTION') {
        const expected = action.expected_before;
        const live = expected
          ? readCp060SemanticEntry(db, expected.entry_id)
          : readCp060SemanticEntry(db, action.absence_entry_id!);
        const absenceGuardCount = action.absence_guard
          ? cp060SemanticAbsenceGuardCount(db, action.absence_guard)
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
      const liveBarrier = readCp060SemanticBarrier(connection.db, before);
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
      const approvedBackupDelta = planArtifact.value.actions
        .filter(action => action.project_name === projectName)
        .reduce((total, action) => total + stableEffectsForAction(action).backup_change_counter_delta, 0);
      if (
        after &&
        after.project_backup_change_counter !== before.project_backup_change_counter + approvedBackupDelta
      ) {
        violations.push(`${projectName}: semantic backup change counter does not match approved calls`);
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

export const CP060_DOCUMENTARY_SURFACE_KEYS = [
  'identity_migration_skill',
  'state_migration_skill',
  'schema_skill',
  'state_update_skill',
  'state_manager_prompt',
  'base_system_instruction',
  'state_update_system_instruction',
  'installer_manifest',
  'installation_documentation',
  'initial_migration_documentation',
  'canonical_specification',
  'specification_changelog',
] as const;

const documentarySurfaceKeySchema = z.enum(CP060_DOCUMENTARY_SURFACE_KEYS);
const documentaryRoleSchema = z.enum(['canonical', 'staging', 'deployed', 'installer', 'documentation', 'specification', 'changelog']);
const documentaryNormalizationSchema = z.enum(['line_endings_only', 'model_frontmatter']);
const documentarySkillContractSchema = z.object({
  expected_name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u).max(64),
  minimum_description_chars: z.number().int().min(40),
  description_required_terms: z.array(z.string().min(2)).min(2),
  required_headings: z.array(z.string().min(2)).min(3),
  minimum_body_prose_chars: z.number().int().min(200),
  minimum_body_prose_lines: z.number().int().min(4),
}).strict();
const documentaryFileAuthoritySchema = z.object({
  surface_key: documentarySurfaceKeySchema,
  role: documentaryRoleSchema,
  path: absolutePathSchema,
  equality_group: z.string().min(1).nullable(),
  normalization: documentaryNormalizationSchema,
  minimum_bytes: z.number().int().positive(),
  minimum_nonempty_lines: z.number().int().min(3),
  required_clauses: z.array(z.object({
    id: z.string().min(1),
    exact_text: z.string().min(1),
  }).strict()).min(1),
  forbidden_clauses: z.array(z.object({
    id: z.string().min(1),
    exact_text: z.string().min(1),
  }).strict()),
  skill_contract: documentarySkillContractSchema.nullable(),
}).strict();

const documentaryEqualityGroupSchema = z.object({
  id: z.string().min(1),
  normalization: documentaryNormalizationSchema,
  member_paths: z.array(absolutePathSchema).min(2),
}).strict();

const documentaryInstallerMappingSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
}).strict();

export const DocumentaryContractManifestSchema = z.object({
  format_version: z.literal(3),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  state_model_root: absolutePathSchema,
  deployed_config_root: absolutePathSchema,
  files: z.array(documentaryFileAuthoritySchema).length(24),
  equality_groups: z.array(documentaryEqualityGroupSchema).length(7),
  installer_manifest_path: absolutePathSchema,
  installer_mappings: z.array(documentaryInstallerMappingSchema).length(5),
}).strict();

export type DocumentaryContractManifest = z.infer<typeof DocumentaryContractManifestSchema>;

const COMMON_AUTHORITY_CLAUSES = [
  ['director-judgment', 'The user/director determines the persistence objective.'],
  ['ordinary-state-manager', 'State-manager ordinarily performs interpretive state application through governed SAMS tools.'],
  ['narrow-cp060-exception', 'The CP-060 private deterministic executor applies only the exact approved migration packet.'],
  ['no-broad-direct-write', 'This narrow exception does not grant general direct-write authority.'],
] as const;

const ANNEX_CLAUSES = [
  ['annex-director-scope', 'Director-governed scope'],
  ['annex-preservation', 'Preservation is not activation'],
  ['annex-legacy-tier', 'Explicit legacy tier'],
  ['annex-inventory-barrier', 'Full-inventory barrier'],
  ['annex-transfer-review', 'Claim-level transfer review'],
  ['annex-current-activation', 'Current activation'],
  ['annex-partner-gpt', 'Partner-GPT fresh'],
  ['annex-no-fabrication', 'No fabricated structured evidence'],
  ['annex-separate-verification', 'Separate verification'],
  ['annex-freeze-source', 'Freeze source after adoption'],
] as const;

const CP060_RUNTIME_FENCE_CLAUSES = [
  ['cp060-runner-only-rekey', 'The exact CP-060 138-row `session_agents` rekey is performed only by `/sams-agent-identity-migration` through its private deterministic runner; never execute it inline through ordinary `sams_sql`.'],
  ['cp060-annex-interpretive-only', 'The `/state-migration` Agent-State annex governs interpretive legacy preservation and activation only; it does not execute the CP-060 assessment-key rekey.'],
] as const;

const PROTECTED_STRUCTURED_BASELINE_CLAUSES = [
  ['protected-baseline-nine-fields', 'The protected structured baseline includes every pre-existing exact `partner-opus` and exact `partner-gpt` `session_agents` row, each bound by all nine stored fields.'],
  ['partner-gpt-fresh-semantics', 'Partner-GPT fresh means no inherited Principal-Partner or Partner-Opus profile/history and no CP-060 action; legitimate later Partner-GPT `session_agents` assessments remain protected evidence.'],
] as const;

const LEGACY_NULL_SUBJECT_CLAUSES = [
  ['legacy-null-subject-update', "The sole bounded legacy-tag-only semantic preimage is `state-model:374`: both subject fields are NULL and its exact ordered tags contain one `principal-partner`; CP-060 replaces that tag in place, sets `subject_type='agent'` and `subject_id='partner-opus'`, and requires the exact governed UPDATE field order `tags, subject_type, subject_id`."],
] as const;

const LEGACY_STORED_HASH_CLAUSES = [
  ['legacy-stored-hash-update', 'The sole bounded legacy stored-hash semantic preimage is `state-model:486`: CP-060 requires stored `content_hash=7d8336a19d548dec8d32ab86194dbc3a0472fe3b284628eb14cf9e7dd7a0f05d` and recomputed `normalized_content_hash=790968a6857156f85246af7cc55b5ba54cbe55b1c707629223d9e65b3d72047a` only for that exact UPDATE before/after authority, preserves raw content and both hash strings unchanged, and grants no content-hash repair or general mismatch authority.'],
] as const;

const REV9_ATTRIBUTION_CLAUSES = [
  ['rev9-principal-director', 'CP-060 format-2 authority directed by Principal-GPT requires `on_behalf_of_actor_type=principal`, `on_behalf_of_actor_id=Principal-GPT`, and `acf_role=Principal-GPT`; `principal-partner` is not valid for that director tuple.'],
  ['rev9-plan-to-core', 'The compiler carries `on_behalf_of_actor_type` from the validated semantic plan into every governed core call; it never hard-codes `principal-partner`.'],
  ['rev9-storage-normalization', "Governed core storage continues to normalize the boundary role to `actor_type='agent'`; CP-060 does not rewrite historical stored actor fields."],
  ['rev9-rejected-digest', 'The proposed semantic-plan digest `5b3b65a3785f9ae12d0e01b0d49473e54bff0cd17354e2475034cc2f0e64f5df` was audit-rejected before approval and must not be prepared, rehearsed, executed, or reused as authority.'],
  ['rev9-current-gpt-baseline', 'The final Rev8 read-only census found twelve plan-bound protected Partner-GPT structured rows: nine in opencode-pr, two in state-model, one in agentic-design, and zero in context-management; future execution remains targets/snapshot-bound and stops on drift.'],
  ['rev9-opencode-evidence-appendix', 'Before requesting approval of a regenerated semantic-plan digest, freeze an immutable, hash-identified, explicitly non-authoritative appendix containing the evidence and reasoning for the opencode-pr Partner-Opus profile disposition and content; the appendix supports human review but is not semantic-plan authority.'],
] as const;

const REV10_PRODUCTION_STAGE_CLAUSES = [
  ['rev10-sole-production-stage', '`apply --stage production --live` is the sole approved-root production writer; it internally performs the four canonical structured applies in plan order, all-project structured verification, one fresh semantic apply, semantic verification, source-integrated Full verification, and immutable Full/stage evidence.'],
  ['rev10-fixture-only-direct-routes', 'Direct live structured apply, direct live semantic apply, and rollback require `--fixture-test-only` plus proof that every target and run path is canonical, disjoint, non-linked, and outside all approved production roots; fixture authority cannot become production authority.'],
  ['rev10-package-authority', '`prepare` and production require absolute canonical package/runtime manifests with external digests, external parent package commit and annotated trust-tag authority, and exact Bun/Git executable paths and externally approved hashes; source independently validates parent HEAD/tag/spec ancestry, canonical bytes and tracked blobs, the exact parent allowlist, active semantic files, nested/deployed Git authority, and current runtime before any production read or mutation.'],
  ['rev10-prepare-failure-evidence', 'After run-directory creation, every source `prepare` failure preserves all completed artifacts and snapshots and publishes immutable `prepare-failure.json` by create-only two-phase publication: sidecar first, JSON last as the commit marker. If source prepare PASSes but a later package-authority, prepared-review, or receipt step fails, the package similarly publishes `operator-prepare-failure.json` plus sidecar without modifying source evidence. Either failure permanently consumes the run path.'],
  ['rev10-trust-boundary', 'A manual continuous sole-writer freeze begins before `prepare` and continues through Full; the local operator and operating system are trusted, and the package blocks accidental, agent, and procedural bypass—not malicious local-administrator deletion—so no ACL or external ledger can strengthen this trust model.'],
  ['rev10-preproduction-status', 'Rev10 is an uncommitted pre-production candidate with three distinct authorities: semantic digest `485c38840d0471688534c8ae5c2689a7a5da7ecda5ee32d3cbd52b769a479883` is approved only for prepare/rehearsal; later exact structured-plan production approval remains absent; and external package commit + canonical manifest digest + annotated trust-tag approval remains absent. Deployed cleanliness/synchronization, prepare, and all production database access or mutation also remain absent.'],
] as const;

/** Exact Rev11 runtime-authority clauses for SPEC/changelog/installation only. */
export const CP060_REV11_BUN_FILE_MODE_CLAUSES = [
  ['rev11-bun-file-mode-vector', 'Bun file-mode runtime authority requires `process.execArgv` to equal exactly `["--no-env-file","--no-install","--cwd","C:\\\\ai-work\\\\DTD\\\\state-model\\\\sams"]`; requires `process.argv` and `Bun.argv` to be exactly equal with the pinned Bun executable at `argv[0]` and absolute nested `src/cli/agent-identity-migration.ts` at `argv[1]`; and requires `argv.slice(2)` to equal, in length, order, and exact string values, the deterministic canonical argument vector regenerated from the already strictly parsed CP-060 command, for only `prepare` or non-fixture `apply --stage production --live`. Pinned Bun 1.3.5 stops runtime-option parsing after the script entrypoint, so every later token is script passthrough and any omission, reordering, alternate lexical spelling, extra token, or apparent runtime-option smuggling fails the exact vector comparison.'],
  ['rev11-first-attempt-truth', 'The first external `run-prepare.ps1` attempt exited 3 during source external-authority validation because Rev10 incorrectly expected the TypeScript entrypoint in `process.execArgv`; source created no run directory, opened no production database, consumed no run path, and performed no prepare or mutation.'],
  ['rev11-bounded-status', 'Rev11 is a bounded Bun argv/runtime-authority correction only: semantic-plan bytes and approved digest, database schemas, deployed config, databases, and state are unchanged; regenerated runtime/package manifests are provisional until future clean commits and final authority pins; no `prepare` or production operation has run.'],
] as const;

/** Exact B-1R clauses shared by source, parent, staging, and deployed surfaces. */
export const CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES = [
  ['b1r-runner-source-format', 'Runtime authority uses runner-source format 5, including the source-owned production console module, and retains the exact external package/runtime, executable, dependency-tree, environment, and invocation bindings.'],
  ['b1r-source-interactive-authorization', 'Source production creates the non-authorizing invocation marker, requires attached non-redirected interactive stdin and stdout before any approved-root live database/path read, generates a cryptographically random one-time challenge canonically bound to the exact run and package authorities, reads the exact case-sensitive response through its own console reader, and only then creates the fixed-path authorization artifact internally by sidecar-first, JSON-last publication. No caller supplies an authorization path, digest, capability, secret, or noninteractive bypass.'],
  ['b1r-post-approval-order', 'After interactive approval, source revalidates package/runtime/prepared authority, reruns complete live prestate validation, publishes live-prestate evidence, creates the production-attempt marker, and enters the one-pass stage with authorization and authority guards before every governed action.'],
  ['b1r-honest-tty-limit', 'Interactive TTY confirmation proves operator presence only within the trusted-local-operator model; it is not cryptographic personhood and cannot exclude a malicious local administrator.'],
] as const;

const REV10_IDENTITY_SKILL_CLAUSES = [
  ['rev10-skill-sole-production-command', 'Approved-root production uses exactly one source-owned command: `apply --stage production --live`; operators never assemble direct live stages.'],
  ['rev10-skill-internal-sequence', 'The source production command internally performs the four canonical structured applies in plan order, all-project structured verification, one fresh semantic apply, semantic verification, and source-integrated Full verification.'],
  ['rev10-skill-fixture-only-routes', 'Direct live structured apply, direct live semantic apply, and rollback are fixture-test-only; every fixture target and run path must be canonical, disjoint, non-linked, and outside all approved production roots, and fixture authority can never become production authority.'],
  ['rev10-skill-fail-stop', 'Production permits no automatic rollback, recovery, retry, resume, or second attempt; any failure preserves evidence and requires separately approved future authority.'],
  ['rev10-skill-package-freeze', 'Production requires external approval of the exact package commit, canonical package-manifest digest, and annotated trust tag, plus a continuous manual sole-writer freeze from before prepare through source-integrated Full PASS.'],
  ['rev10-skill-distinct-authorities', 'The semantic-plan digest remains prepare/rehearsal authority and the later structured-plan digest remains production-plan authority; neither substitutes for external package commit/manifest/tag approval.'],
  ['rev10-skill-post-full-closeout', 'Ordinary post-Full project-status closeout is performed through state-manager after migration PASS and remains outside the migration packet and Full acceptance boundary.'],
] as const;

const STALE_MIGRATION_COMPLETION_CLAUSES = [
  ['stale-six-check', 'Six-check procedure'],
  ['stale-six-checks', 'Six checks'],
  ['stale-verified-advance', "advances to `'verified'`"],
  ['stale-verified-status', "migration status to `'verified'`"],
] as const;

function clauses(values: readonly (readonly [string, string])[]): Array<{ id: string; exact_text: string }> {
  return values.map(([id, exact_text]) => ({ id, exact_text }));
}

/**
 * Compiles the sole CP-060 documentary authority. Paths and requirements are
 * code-fixed; the CLI supplies no documentary path flags. The deployed root is
 * resolved by prepare (or a private disposable-test override) and then bound by
 * the approved structured-plan digest.
 */
export function compileCp060DocumentaryContractManifest(input: {
  stateModelRoot: string;
  deployedConfigRoot: string;
}): ExactJsonArtifact<DocumentaryContractManifest> {
  const root = realpathSync(resolve(input.stateModelRoot));
  const deployed = resolve(input.deployedConfigRoot);
  if (!isAbsolute(deployed)) throw new AgentIdentityValidationError('documentary deployed-config root must be absolute');
  const source = (...parts: string[]): string => resolve(root, 'sams', ...parts);
  const staging = (...parts: string[]): string => resolve(root, 'sams-opencode-config', ...parts);
  const deployedPath = (...parts: string[]): string => resolve(deployed, ...parts);
  const common = clauses(COMMON_AUTHORITY_CLAUSES);
  const annex = clauses(ANNEX_CLAUSES);
  const files: DocumentaryContractManifest['files'] = [];
  const add = (
    surface_key: typeof CP060_DOCUMENTARY_SURFACE_KEYS[number],
    role: z.infer<typeof documentaryRoleSchema>,
    path: string,
    equality_group: string | null,
    normalization: z.infer<typeof documentaryNormalizationSchema>,
    minimum_bytes: number,
    required_clauses: Array<{ id: string; exact_text: string }>,
    options?: {
      forbidden_clauses?: Array<{ id: string; exact_text: string }>;
      skill_contract?: z.infer<typeof documentarySkillContractSchema>;
    },
  ): void => {
    const minimum_nonempty_lines = role === 'specification' ? 12
      : role === 'installer' || role === 'documentation' || role === 'changelog' ? 8 : 6;
    files.push({
      surface_key,
      role,
      path,
      equality_group,
      normalization,
      minimum_bytes,
      minimum_nonempty_lines,
      required_clauses,
      forbidden_clauses: options?.forbidden_clauses ?? [],
      skill_contract: options?.skill_contract ?? null,
    });
  };

  const skillSpecs = [
    ['identity_migration_skill', 'sams-agent-identity-migration', 'identity-skill', [...common, ...clauses(PROTECTED_STRUCTURED_BASELINE_CLAUSES), ...clauses(LEGACY_NULL_SUBJECT_CLAUSES), ...clauses(LEGACY_STORED_HASH_CLAUSES), ...clauses(REV9_ATTRIBUTION_CLAUSES), ...clauses(REV10_IDENTITY_SKILL_CLAUSES), ...clauses(CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES)],
      ['CP-060', 'migration', 'private deterministic executor'],
      ['SAMS Agent Identity Migration', 'Authority Boundary', 'Two Digest Approvals', 'Rev10 Production Boundary', 'Deterministic Workflow', 'Stop and Reapproval Rules', 'Provenance', 'Prohibitions', 'Completion']],
    ['state_migration_skill', 'state-migration', 'state-migration-skill', [...annex, ...clauses(CP060_RUNTIME_FENCE_CLAUSES), ...clauses(PROTECTED_STRUCTURED_BASELINE_CLAUSES), ...clauses(LEGACY_NULL_SUBJECT_CLAUSES), ...clauses(LEGACY_STORED_HASH_CLAUSES), ...clauses(REV9_ATTRIBUTION_CLAUSES)],
      ['migration', 'SAMS', 'Load when'],
      ['SAMS State Migration — Operational Protocol', 'Purpose', 'Migration Principles', 'Preflight', 'Verification Gate', 'Safety Constraints', 'First-Time Legacy-Markdown Agent-State Annex (CP-060)', 'CP-060 runtime fence']],
    ['schema_skill', 'sams-schema', 'schema-skill', common.slice(1),
      ['DDL', 'sams_sql', 'Load when'],
      ['SAMS Schema Reference', 'Purpose', 'Core Tables — Project Database (`.state/sams.db`)', 'Federation Database (`{WORKSPACE_ROOT}/.sams/federation.db`)', '`sams_sql` Usage', 'Useful Query Patterns', 'CP-060 Identity-Migration Boundary']],
    ['state_update_skill', 'sams-state-update', 'state-update-skill', common.slice(1),
      ['Cognitive protocol', 'state-manager', 'state'],
      ['SAMS State Update — Cognitive Protocol', 'Purpose', 'Five Principles', 'Stage 1: The Synthesis Pause', 'Stage 2: Operation Selection', 'Stage 3: Entry-Type Reasoning', 'Attribution', 'CP-060 Identity-Migration Boundary']],
  ] as const;
  for (const [key, directory, group, required, descriptionTerms, headings] of skillSpecs) {
    const skill_contract = {
      expected_name: directory,
      minimum_description_chars: 80,
      description_required_terms: [...descriptionTerms],
      required_headings: [...headings],
      minimum_body_prose_chars: 400,
      minimum_body_prose_lines: 8,
    };
    add(key, 'canonical', source('src', 'templates', 'skills', directory, 'SKILL.md'), group, 'line_endings_only', 240, [...required], { skill_contract });
    add(key, 'staging', staging('skills', directory, 'SKILL.md'), group, 'line_endings_only', 240, [...required], { skill_contract });
    add(key, 'deployed', deployedPath('skills', directory, 'SKILL.md'), group, 'line_endings_only', 240, [...required], { skill_contract });
  }
  const managerClauses = [...common, ...clauses(CP060_RUNTIME_FENCE_CLAUSES)];
  add('state_manager_prompt', 'canonical', source('src', 'templates', 'agent', 'state-manager.md'), 'state-manager-prompt', 'model_frontmatter', 240, managerClauses);
  add('state_manager_prompt', 'staging', staging('agents', 'state-manager.md'), 'state-manager-prompt', 'model_frontmatter', 240, managerClauses);
  add('state_manager_prompt', 'deployed', deployedPath('agent', 'state-manager.md'), 'state-manager-prompt', 'model_frontmatter', 240, managerClauses);
  for (const [key, filename, group] of [
    ['base_system_instruction', 'base.md', 'base-system-instruction'],
    ['state_update_system_instruction', 'state-update.md', 'state-update-system-instruction'],
  ] as const) {
    add(key, 'canonical', source('src', 'prompts', 'system-instructions', filename), group, 'line_endings_only', 240, common);
    add(key, 'staging', staging('system-instructions', filename), group, 'line_endings_only', 240, common);
  }
  const installerPath = source('src', 'plugin', 'installer.ts');
  const mappings = [
    ['identity-skill', 'skills/sams-agent-identity-migration/SKILL.md', 'skills/sams-agent-identity-migration/SKILL.md'],
    ['state-migration-skill', 'skills/state-migration/SKILL.md', 'skills/state-migration/SKILL.md'],
    ['schema-skill', 'skills/sams-schema/SKILL.md', 'skills/sams-schema/SKILL.md'],
    ['state-update-skill', 'skills/sams-state-update/SKILL.md', 'skills/sams-state-update/SKILL.md'],
    ['state-manager-prompt', 'agent/state-manager.md', 'agent/state-manager.md'],
  ].map(([id, mappingSource, target]) => ({ id, source: mappingSource, target }));
  add('installer_manifest', 'installer', installerPath, null, 'line_endings_only', 240, [
    { id: 'installer-manifest', exact_text: 'TEMPLATE_MANIFEST' },
    ...mappings.map(mapping => ({ id: `installer-${mapping.id}`, exact_text: mapping.source })),
  ]);
  add('installation_documentation', 'documentation', staging('installation.md'), null, 'line_endings_only', 300, clauses([
    ['install-cp060', 'CP-060'],
    ['install-skill', 'sams-agent-identity-migration'],
    ['install-no-startup', 'The identity migration does not run during SAMS startup.'],
    ['install-prepare', 'prepare'],
    ['install-production', 'apply --stage production --live'],
    ...PROTECTED_STRUCTURED_BASELINE_CLAUSES,
    ...LEGACY_NULL_SUBJECT_CLAUSES,
    ...LEGACY_STORED_HASH_CLAUSES,
    ...REV10_PRODUCTION_STAGE_CLAUSES,
    ...CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES,
    ...CP060_REV11_BUN_FILE_MODE_CLAUSES,
  ]));
  add('initial_migration_documentation', 'documentation', staging('initial-migration.md'), null, 'line_endings_only', 300, [
    ...annex,
    ...clauses(PROTECTED_STRUCTURED_BASELINE_CLAUSES),
    ...clauses(LEGACY_NULL_SUBJECT_CLAUSES),
    ...clauses(LEGACY_STORED_HASH_CLAUSES),
    { id: 'initial-ordinary-manager', exact_text: 'State-manager ordinarily performs the interpretive migration.' },
    { id: 'initial-complete-transfer', exact_text: 'COMPLETE transfer' },
    { id: 'initial-ten-checks', exact_text: 'All ten checks' },
    { id: 'initial-adopted-status', exact_text: "`migration_status='adopted'`" },
  ], { forbidden_clauses: clauses(STALE_MIGRATION_COMPLETION_CLAUSES) });
  add('canonical_specification', 'specification', resolve(root, 'Artifacts_Agents', 'SPEC-SAMS.md'), null, 'line_endings_only', 500, clauses([
    ['spec-version', 'v0.21.62'],
    ['spec-private-runner', 'cp060-deterministic-migration-runner'],
    ['spec-2.6', '§2.6'], ['spec-3.15', '§3.15'], ['spec-3.17', '§3.17'],
    ['spec-7.6.3', '§7.6.3'], ['spec-9.4.6', '§9.4.6'], ['spec-9.8', '§9.8'], ['spec-9.9', '§9.9'],
    ['spec-partner-gpt-fresh', 'Partner-GPT fresh'],
    ['spec-no-broad-write', 'no general direct-write authority'],
    ['spec-complete-transfer', 'COMPLETE transfer'],
    ['spec-ten-checks', 'all ten checks'],
    ['spec-adopted-status', "`migration_status='adopted'`"],
    ...PROTECTED_STRUCTURED_BASELINE_CLAUSES,
    ...LEGACY_NULL_SUBJECT_CLAUSES,
    ...LEGACY_STORED_HASH_CLAUSES,
    ...REV9_ATTRIBUTION_CLAUSES,
    ...REV10_PRODUCTION_STAGE_CLAUSES,
    ...CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES,
    ...CP060_REV11_BUN_FILE_MODE_CLAUSES,
  ]), { forbidden_clauses: clauses(STALE_MIGRATION_COMPLETION_CLAUSES) });
  add('specification_changelog', 'changelog', resolve(root, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'), null, 'line_endings_only', 300, clauses([
    ['changelog-entry', '## v0.21.62'],
    ['changelog-cp060', 'CP-060'],
    ['changelog-no-schema', 'No schema change'],
    ['changelog-surfaces', 'identity migration skill, private deterministic executor, recovery, and Full verifier'],
    ['changelog-gate-a', 'CP-061 Gate A documentary reconciliation'],
    ['changelog-independent', 'no CP-061 implementation dependency'],
    ['changelog-adoption-correction', "Corrects migration invariants and adoption verification to COMPLETE transfer, all ten checks, and `migration_status='adopted'`."],
    ...PROTECTED_STRUCTURED_BASELINE_CLAUSES,
    ...LEGACY_NULL_SUBJECT_CLAUSES,
    ...LEGACY_STORED_HASH_CLAUSES,
    ...REV9_ATTRIBUTION_CLAUSES,
    ...REV10_PRODUCTION_STAGE_CLAUSES,
    ...CP060_B1R_SOURCE_AUTHORIZATION_CLAUSES,
    ...CP060_REV11_BUN_FILE_MODE_CLAUSES,
  ]));

  const equalityGroups = [...new Set(files.map(file => file.equality_group).filter((value): value is string => value !== null))]
    .sort(compareText)
    .map(id => {
      const members = files.filter(file => file.equality_group === id);
      return {
        id,
        normalization: members[0]!.normalization,
        member_paths: members.map(file => file.path),
      };
    });
  const value = DocumentaryContractManifestSchema.parse({
    format_version: 3,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    state_model_root: root,
    deployed_config_root: deployed,
    files,
    equality_groups: equalityGroups,
    installer_manifest_path: installerPath,
    installer_mappings: mappings,
  });
  const bytes = serializeDeterministicJson(value);
  return { value, bytes, sha256: sha256ExactBytes(bytes) };
}

export function parseDocumentaryContractManifest(bytes: Uint8Array): ExactJsonArtifact<DocumentaryContractManifest> {
  return parseExactJson(bytes, DocumentaryContractManifestSchema, 'documentary-contract.json');
}

const fullDocumentObservationSchema = z.object({
  surface_key: documentarySurfaceKeySchema,
  role: documentaryRoleSchema,
  path: absolutePathSchema,
  sha256: hashSchema,
  normalized_sha256: hashSchema,
  equality_group: z.string().min(1).nullable(),
  matched_clause_ids: z.array(z.string().min(1)).min(1),
}).strict();

export const FullVerificationArtifactSchema = z.object({
  format_version: z.literal(AGENT_IDENTITY_VERIFY_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  stage: z.literal('full'),
  generated_at: z.string().datetime({ offset: true }),
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  semantic_execution_input_sha256: hashSchema,
  semantic_results_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  frozen_markdown_baseline_sha256: hashSchema,
  project_inventory_sha256: z.record(z.enum(APPROVED_AGENT_IDENTITY_PROJECTS), hashSchema),
  federation_inventory_sha256: hashSchema,
  documentary_contract_sha256: hashSchema,
  documentary_observations: z.array(fullDocumentObservationSchema).length(24),
  checks: z.object({
    structured: z.literal(true),
    semantic: z.literal(true),
    logical_inventories: z.literal(true),
    sessions_unchanged: z.literal(true),
    session_counter_unchanged: z.literal(true),
    federation_unchanged: z.literal(true),
    fts_integrity: z.literal(true),
    pending_without_new_vec: z.literal(true),
    protected_session_agent_rows_unchanged: z.literal(true),
    frozen_markdown_no_net_change: z.literal(true),
    documentary_contract: z.literal(true),
  }).strict(),
  status: z.literal('PASS'),
}).strict();

export type FullVerificationArtifact = z.infer<typeof FullVerificationArtifactSchema>;

function normalizeDocumentaryText(content: string, mode: z.infer<typeof documentaryNormalizationSchema>): string {
  let normalized = content.replaceAll('\r\n', '\n');
  if (mode === 'model_frontmatter') {
    const match = normalized.match(/^---\n[\s\S]*?\n---(?:\n|$)/u);
    if (match) {
      const frontmatter = match[0].replace(/^model:[^\n]*$/mu, 'model: <normalized>');
      normalized = `${frontmatter}${normalized.slice(match[0].length)}`;
    }
  }
  return normalized;
}

function installerMappingExists(content: string, source: string, target: string): boolean {
  const escaped = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(
    `\\{\\s*source:\\s*['\"]${escaped(source)}['\"]\\s*,\\s*target:\\s*['\"]${escaped(target)}['\"]\\s*,?\\s*\\}`,
    'u',
  ).test(content);
}

export interface Cp060DiscoveredSkill {
  name: string;
  description?: string;
  body: string;
  headings: string[];
}

/** Current OpenCode ConfigMarkdown sanitizer, kept byte-semantically aligned. */
function sanitizeCp060OpenCodeMarkdown(content: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/u);
  if (!match) return content;
  const frontmatter = match[1]!;
  const result = frontmatter.split(/\r?\n/u).flatMap(line => {
    if (line.trim().startsWith('#') || line.trim() === '' || /^\s+/u.test(line)) return [line];
    const entry = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/u);
    if (!entry) return [line];
    const value = entry[2]!.trim();
    if (value === '' || value === '>' || value === '|' || value.startsWith('"') || value.startsWith("'")) return [line];
    if (!value.includes(':')) return [line];
    return [`${entry[1]}: |-`, `  ${value}`];
  });
  return content.replace(frontmatter, () => result.join('\n'));
}

/**
 * Exact current OpenCode discovery parse/schema path: gray-matter with the
 * ConfigMarkdown sanitize retry, followed by Skill's string `name` and optional
 * string `description` predicate. CP-060 adds directory/name and substantive
 * structure requirements separately in the documentary contract verifier.
 */
export function parseCp060SkillForOpenCodeDiscovery(content: string, path: string): Cp060DiscoveredSkill {
  let parsed: ReturnType<typeof matter>;
  try {
    parsed = matter(content);
  } catch {
    try {
      parsed = matter(sanitizeCp060OpenCodeMarkdown(content));
    } catch {
      throw new AgentIdentityValidationError(`${path}: skill frontmatter is not valid YAML`);
    }
  }
  const data: unknown = parsed.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new AgentIdentityValidationError(`${path}: skill frontmatter is not an object`);
  }
  const record = data as Record<string, unknown>;
  if (typeof record.name !== 'string' || (record.description !== undefined && typeof record.description !== 'string')) {
    throw new AgentIdentityValidationError(`${path}: skill frontmatter does not match OpenCode name/description schema`);
  }
  const name = record.name;
  const description = record.description as string | undefined;
  const body = parsed.content.replaceAll('\r\n', '\n');
  const headings = [...body.matchAll(/^#{1,6}\s+(.+?)\s*$/gmu)].map(match => match[1]!);
  return { name, description, body, headings };
}

export function verifyCp060SkillForDocumentaryContract(
  content: string,
  path: string,
  contract: z.infer<typeof documentarySkillContractSchema>,
): void {
  const skill = parseCp060SkillForOpenCodeDiscovery(content, path);
  if (skill.name !== contract.expected_name) {
    throw new AgentIdentityValidationError(`${path}: skill name does not match documentary authority`);
  }
  const expectedDirectoryName = basename(dirname(path));
  if (skill.name !== expectedDirectoryName) {
    throw new AgentIdentityValidationError(`${path}: skill name ${skill.name} does not match directory ${expectedDirectoryName}`);
  }
  if (skill.description === undefined || skill.description.trim().length === 0) {
    throw new AgentIdentityValidationError(`${path}: skill description is required for the documentary contract`);
  }
  if (skill.description.trim().length < contract.minimum_description_chars) {
    throw new AgentIdentityValidationError(`${path}: skill description is not substantive`);
  }
  const description = skill.description.toLowerCase();
  for (const term of contract.description_required_terms) {
    if (!description.includes(term.toLowerCase())) {
      throw new AgentIdentityValidationError(`${path}: skill description does not describe ${term}`);
    }
  }
  for (const heading of contract.required_headings) {
    if (!skill.headings.includes(heading)) {
      throw new AgentIdentityValidationError(`${path}: skill is missing required operational heading ${heading}`);
    }
  }
  const proseLines = skill.body.split('\n').filter(line => {
    const trimmed = line.trim();
    return trimmed.length > 0 && trimmed !== '---' && !trimmed.startsWith('#') &&
      !/^(Author|Edited by):/u.test(trimmed);
  });
  const proseChars = proseLines.join('\n').length;
  const uniqueProseLines = new Set(proseLines.map(line => line.trim().replace(/\s+/gu, ' ')));
  if (
    proseLines.length < contract.minimum_body_prose_lines ||
    uniqueProseLines.size < contract.minimum_body_prose_lines ||
    proseChars < contract.minimum_body_prose_chars
  ) {
    throw new AgentIdentityValidationError(`${path}: skill body is heading-only or clause-padded rather than operational`);
  }
}

export function verifyCp060DocumentaryContract(
  manifest: DocumentaryContractManifest,
): z.infer<typeof fullDocumentObservationSchema>[] {
  const observations: z.infer<typeof fullDocumentObservationSchema>[] = [];
  const normalizedByPath = new Map<string, string>();
  for (const authority of manifest.files) {
    const real = validateExistingRegularFileRealpath(authority.path);
    if (comparablePath(real) !== comparablePath(authority.path)) {
      throw new AgentIdentityValidationError(`${authority.surface_key}/${authority.role} does not resolve to its plan-bound exact path`);
    }
    const bytes = readFileSync(real);
    if (bytes.byteLength < authority.minimum_bytes) {
      throw new AgentIdentityValidationError(`${authority.surface_key}/${authority.role} is a documentary stub (${bytes.byteLength} bytes)`);
    }
    const content = Buffer.from(bytes).toString('utf8');
    const nonemptyLines = content.replaceAll('\r\n', '\n').split('\n').filter(line => line.trim().length > 0).length;
    if (nonemptyLines < authority.minimum_nonempty_lines) {
      throw new AgentIdentityValidationError(
        `${authority.surface_key}/${authority.role} is a one-line or structurally incomplete documentary stub`,
      );
    }
    for (const clause of authority.required_clauses) {
      if (!content.includes(clause.exact_text)) {
        throw new AgentIdentityValidationError(`${authority.surface_key}/${authority.role} is missing required clause ${clause.id}`);
      }
    }
    for (const clause of authority.forbidden_clauses) {
      if (content.includes(clause.exact_text)) {
        throw new AgentIdentityValidationError(`${authority.surface_key}/${authority.role} contains forbidden stale clause ${clause.id}`);
      }
    }
    if (authority.skill_contract) verifyCp060SkillForDocumentaryContract(content, real, authority.skill_contract);
    const normalized = normalizeDocumentaryText(content, authority.normalization);
    normalizedByPath.set(comparablePath(real), normalized);
    observations.push(fullDocumentObservationSchema.parse({
      surface_key: authority.surface_key,
      role: authority.role,
      path: real,
      sha256: sha256ExactBytes(bytes),
      normalized_sha256: sha256ExactBytes(new TextEncoder().encode(normalized)),
      equality_group: authority.equality_group,
      matched_clause_ids: authority.required_clauses.map(clause => clause.id),
    }));
  }
  for (const group of manifest.equality_groups) {
    const normalized = group.member_paths.map(path => normalizedByPath.get(comparablePath(path)));
    if (normalized.some(value => value === undefined) || new Set(normalized).size !== 1) {
      throw new AgentIdentityValidationError(`${group.id}: source/staging/deployed documentary equality mismatch`);
    }
  }
  const installer = readFileSync(validateExistingRegularFileRealpath(manifest.installer_manifest_path), 'utf8');
  for (const mapping of manifest.installer_mappings) {
    if (!installerMappingExists(installer, mapping.source, mapping.target)) {
      throw new AgentIdentityValidationError(`installer mapping missing or altered: ${mapping.id}`);
    }
  }
  return observations;
}

function inventoryTableMap(inventory: Cp060LogicalInventory): Map<string, Cp060LogicalInventory['tables'][number]> {
  return new Map(inventory.tables.map(table => [table.name, table]));
}

const CP060_FTS_OPAQUE_INTERNALS = new Set([
  'state_entries_fts_data', 'state_entries_fts_idx', 'state_entries_fts_docsize', 'state_entries_fts_config',
]);

function rawCanonicalRows(db: Database, table: string): string[] {
  const columns = queryAll<{ name: string }>(db, `PRAGMA table_info(${quoteSqlIdentifier(table)})`).map(row => row.name);
  const rows = queryAll<Record<string, unknown>>(db, `SELECT * FROM ${quoteSqlIdentifier(table)}`);
  return rows.map(row => canonicalInventoryRow(row, columns)).sort(compareText);
}

function rawRows(db: Database, table: string): Record<string, unknown>[] {
  return queryAll<Record<string, unknown>>(db, `SELECT * FROM ${quoteSqlIdentifier(table)}`);
}

function sameCanonicalRows(a: readonly Record<string, unknown>[], b: readonly Record<string, unknown>[]): boolean {
  const columns = [...new Set([...a.flatMap(row => Object.keys(row)), ...b.flatMap(row => Object.keys(row))])].sort(compareText);
  const normalize = (rows: readonly Record<string, unknown>[]) => rows
    .map(row => canonicalInventoryRow(row, columns)).sort(compareText);
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

interface ExactDeltaChecks {
  sessionsUnchanged: boolean;
  sessionCounterUnchanged: boolean;
  ftsIntegrity: boolean;
}

/**
 * Reconstructs the immutable pre-semantic database by normalizing only the
 * exact approved deltas. There are no whole-table exemptions: every other
 * pre-existing row/column/key must compare byte-logically to the snapshot.
 */
export function verifyCp060ExactProjectDelta(input: {
  snapshotDb: Database;
  liveDb: Database;
  project: StructuredProjectPlan;
  semanticPlan: SemanticPlan;
  semanticResults: readonly SemanticActionResult[];
}): ExactDeltaChecks {
  const { snapshotDb, liveDb, project, semanticPlan, semanticResults } = input;
  const projectName = project.project_name as ApprovedAgentIdentityProject;
  const actions = semanticPlan.actions.filter(action => action.project_name === projectName);
  const resultsById = new Map(semanticResults.map(result => [result.action_id, result]));
  const violations: string[] = [];
  for (const action of actions) {
    const result = resultsById.get(action.action_id);
    if (result && result.terminal_outcome !== 'STOPPED_MISMATCH') {
      violations.push(...validateCp060CompleteCoreFootprint(liveDb, semanticPlan, action, result));
    }
  }

  const snapshotSchema = queryAll<{ type: string; name: string; sql: string | null }>(snapshotDb,
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY type,name");
  const liveSchema = queryAll<{ type: string; name: string; sql: string | null }>(liveDb,
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY type,name");
  const derivedSchemaNames = new Set([...CP060_FTS_OPAQUE_INTERNALS, 'state_entries_fts_update', 'state_entries_fts_vocab']);
  const stableSchema = (rows: typeof snapshotSchema) => rows.filter(row => !derivedSchemaNames.has(row.name));
  if (JSON.stringify(stableSchema(snapshotSchema)) !== JSON.stringify(stableSchema(liveSchema))) violations.push('schema universe changed');
  const ftsUpdateTrigger = liveSchema.find(row => row.name === 'state_entries_fts_update' && row.type === 'trigger');
  const normalizeTriggerSql = (sql: string): string => sql.replace(/\s+/gu, ' ').trim().replace(/;\s*$/u, '');
  const governedFtsUpdateSql = normalizeTriggerSql(`CREATE TRIGGER state_entries_fts_update
    AFTER UPDATE OF title, content, section, tags, triggers ON state_entries BEGIN
      INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
      VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
      INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
      VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
    END`);
  if (!ftsUpdateTrigger?.sql || normalizeTriggerSql(ftsUpdateTrigger.sql) !== governedFtsUpdateSql) {
    violations.push('state_entries_fts_update trigger is absent or not the governed-core definition');
  }

  // Structured approved mutation: normalize only the exact planned agent_id cells.
  const protectedBaselineReasons = readProtectedBaselineReasons(liveDb, project);
  for (const reason of protectedBaselineReasons) {
    violations.push(`protected session-agent baseline: ${reason}`);
  }
  const plannedSessionAgentIds = new Set(project.rows.map(row => row.id));
  const snapshotSessionAgents = rawRows(snapshotDb, 'session_agents');
  const normalizedLiveSessionAgents = rawRows(liveDb, 'session_agents').map(row =>
    plannedSessionAgentIds.has(Number(row.id)) && row.agent_id === AGENT_IDENTITY_TARGET
      ? { ...row, agent_id: AGENT_IDENTITY_SOURCE }
      : row
  );
  if (!sameCanonicalRows(snapshotSessionAgents, normalizedLiveSessionAgents)) {
    violations.push('session_agents contains a non-approved row/column delta');
  }

  const snapshotEntries = rawRows(snapshotDb, 'state_entries');
  let normalizedLiveEntries = rawRows(liveDb, 'state_entries').map(row => ({ ...row }));
  const snapshotEntryById = new Map(snapshotEntries.map(row => [String(row.entry_id), row]));
  for (const action of actions) {
    const result = resultsById.get(action.action_id);
    if (!result || result.terminal_outcome === 'STOPPED_MISMATCH') continue;
    if (action.disposition === 'UPDATE') {
      const row = normalizedLiveEntries.find(candidate => candidate.entry_id === action.expected_before.entry_id);
      const before = snapshotEntryById.get(action.expected_before.entry_id);
      if (!row || !before) { violations.push(`${action.action_id}: approved UPDATE row missing`); continue; }
      if (!sqliteTimestampWithinAction(row.modified_at, result)) {
        violations.push(`${action.action_id}: approved UPDATE modified_at escapes governed action bounds`);
      }
      for (const column of ['version', 'tags', 'subject_type', 'subject_id', 'modified_at']) row[column] = before[column];
    } else if (action.disposition === 'SUPERSEDE') {
      const row = normalizedLiveEntries.find(candidate => candidate.entry_id === action.expected_before.entry_id);
      const before = snapshotEntryById.get(action.expected_before.entry_id);
      if (!row || !before) { violations.push(`${action.action_id}: approved predecessor missing`); continue; }
      for (const column of [
        'invalid_at', 'expired_at', 'injection_priority', 'epistemic_status', 'confidence',
        'confidence_source', 'modified_at',
      ]) row[column] = before[column];
      normalizedLiveEntries = normalizedLiveEntries.filter(candidate => candidate.entry_id !== action.expected_successor_entry_id);
    } else if (action.disposition === 'BOOTSTRAP') {
      normalizedLiveEntries = normalizedLiveEntries.filter(candidate => candidate.entry_id !== action.candidate_key);
    }
  }
  if (!sameCanonicalRows(snapshotEntries, normalizedLiveEntries)) {
    violations.push('state_entries contains a non-approved existing/new row or column delta');
  }

  const approvedHistory = new Set(semanticResults.flatMap(result => result.history_ids));
  const approvedAudit = new Set(semanticResults.flatMap(result => result.audit_ids));
  const approvedLineage = new Set(semanticResults.flatMap(result =>
    result.disposition === 'SUPERSEDE' ? [result.lineage.id] : []
  ));
  const compareAppendOnly = (table: string, approvedIds: Set<number>): void => {
    const snapshot = rawRows(snapshotDb, table);
    const live = rawRows(liveDb, table);
    const approved = live.filter(row => approvedIds.has(Number(row.id)));
    const remainder = live.filter(row => !approvedIds.has(Number(row.id)));
    if (approved.length !== approvedIds.size || !sameCanonicalRows(snapshot, remainder)) {
      violations.push(`${table} contains missing, altered, or unapproved rows`);
    }
  };
  compareAppendOnly('state_history', approvedHistory);
  compareAppendOnly('write_audit_log', approvedAudit);
  compareAppendOnly('state_lineage', approvedLineage);

  let snapshotSequence: Record<string, unknown>[] = [];
  let normalizedLiveSequence: Record<string, unknown>[] = [];
  try {
    snapshotSequence = rawRows(snapshotDb, 'sqlite_sequence');
    normalizedLiveSequence = rawRows(liveDb, 'sqlite_sequence').map(row => ({ ...row }));
  } catch {
    // sqlite_sequence is absent when the schema has no AUTOINCREMENT table.
  }
  const approvedSequenceTables = new Map<string, number>([
    ['state_entries', semanticResults.filter(result => result.disposition === 'SUPERSEDE' || result.disposition === 'BOOTSTRAP').length],
    ['state_history', approvedHistory.size],
    ['write_audit_log', approvedAudit.size],
    ['state_lineage', approvedLineage.size],
  ]);
  const sequenceBefore = new Map(snapshotSequence.map(row => [String(row.name), Number(row.seq)]));
  for (const [name, delta] of approvedSequenceTables) {
    const row = normalizedLiveSequence.find(candidate => candidate.name === name);
    const before = sequenceBefore.get(name) ?? 0;
    if (snapshotSequence.length > 0 && delta > 0 && (!row || Number(row.seq) !== before + delta)) violations.push(`sqlite_sequence.${name} delta mismatch`);
    if (row) row.seq = before;
  }
  if (!sameCanonicalRows(snapshotSequence, normalizedLiveSequence)) violations.push('sqlite_sequence contains an unapproved delta');

  const expectedEntrySequenceDelta = actions.reduce((sum, action) => {
    const result = resultsById.get(action.action_id);
    return result && result.terminal_outcome !== 'STOPPED_MISMATCH' &&
      (action.disposition === 'SUPERSEDE' || action.disposition === 'BOOTSTRAP') ? sum + 1 : sum;
  }, 0);
  const expectedBackupDelta = actions.reduce((sum, action) => {
    const result = resultsById.get(action.action_id);
    if (!result || result.terminal_outcome === 'STOPPED_MISMATCH') return sum;
    if (result.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE') return sum + 1;
    return sum + stableEffectsForAction(action).backup_change_counter_delta;
  }, 0);
  const snapshotMeta = rawRows(snapshotDb, 'project_meta');
  const normalizedLiveMeta = rawRows(liveDb, 'project_meta').map(row => ({ ...row }));
  const metaByKey = new Map(snapshotMeta.map(row => [String(row.key), row]));
  const entrySequence = normalizedLiveMeta.find(row => row.key === 'entry_sequence');
  const backupCounter = normalizedLiveMeta.find(row => row.key === 'backup_change_counter');
  const expectedEntry = Number(metaByKey.get('entry_sequence')?.value) + expectedEntrySequenceDelta;
  const expectedBackup = Number(metaByKey.get('backup_change_counter')?.value) + expectedBackupDelta;
  if (!entrySequence || Number(entrySequence.value) !== expectedEntry) violations.push('project_meta.entry_sequence delta mismatch');
  if (!backupCounter || Number(backupCounter.value) !== expectedBackup) violations.push('project_meta.backup_change_counter delta mismatch');
  for (const row of [entrySequence, backupCounter]) {
    if (!row) continue;
    const baseline = metaByKey.get(String(row.key));
    if (baseline) { row.value = baseline.value; row.modified_at = baseline.modified_at; }
  }
  if (!sameCanonicalRows(snapshotMeta, normalizedLiveMeta)) violations.push('project_meta contains a non-approved key/column delta');

  const affinity = queryActualAffinity({ db: liveDb } as ExactSnapshotConnection);
  if (JSON.stringify(affinity) !== JSON.stringify(project.expected_agent_task_affinity)) {
    violations.push('agent_task_affinity exact derived projection mismatch');
  }

  const handled = new Set([
    'session_agents', 'agent_task_affinity', 'state_entries', 'state_entries_fts',
    'state_entries_fts_vocab', 'state_entries_fts_update', 'state_history', 'write_audit_log',
    'state_lineage', 'project_meta', 'sqlite_sequence', ...CP060_FTS_OPAQUE_INTERNALS,
  ]);
  const schemaObjects = snapshotSchema.filter(row => row.type === 'table' || row.type === 'view');
  for (const object of schemaObjects) {
    if (handled.has(object.name)) continue;
    if (JSON.stringify(rawCanonicalRows(snapshotDb, object.name)) !== JSON.stringify(rawCanonicalRows(liveDb, object.name))) {
      violations.push(`${object.name} contains an ambient mutation`);
    }
  }

  let ftsIntegrity = true;
  try {
    const integrity = queryGet<{ integrity_check: string }>(liveDb, 'PRAGMA integrity_check')?.integrity_check;
    if (integrity !== 'ok') ftsIntegrity = false;
    captureCp060LogicalInventory({ db: liveDb, databaseKind: 'project', projectName, projectUuid: project.project_uuid });
  } catch { ftsIntegrity = false; }
  if (!ftsIntegrity) violations.push('FTS/source or SQLite integrity check failed');

  const sessionsUnchanged = JSON.stringify(rawCanonicalRows(snapshotDb, 'sessions')) === JSON.stringify(rawCanonicalRows(liveDb, 'sessions'));
  const sessionCounterBefore = metaByKey.get('session_counter')?.value ?? null;
  const sessionCounterAfter = normalizedLiveMeta.find(row => row.key === 'session_counter')?.value ?? null;
  const sessionCounterUnchanged = sessionCounterBefore === sessionCounterAfter;
  if (!sessionsUnchanged) violations.push('sessions changed');
  if (!sessionCounterUnchanged) violations.push('project_meta.session_counter changed');
  if (violations.length) throw new AgentIdentityValidationError(`${projectName}: ${violations.join('; ')}`);
  return { sessionsUnchanged, sessionCounterUnchanged, ftsIntegrity };
}

function assertPendingWithoutNewVec(
  db: Database,
  plan: SemanticPlan,
  projectName: ApprovedAgentIdentityProject,
): void {
  const created = plan.actions.filter(action =>
    action.project_name === projectName &&
    (action.disposition === 'SUPERSEDE' || action.disposition === 'BOOTSTRAP')
  ).map(action => action.disposition === 'SUPERSEDE' ? action.expected_successor_entry_id : action.candidate_key);
  for (const entryId of created) {
    const row = queryGet<{ id: number; embedding_status: string }>(
      db,
      'SELECT id, embedding_status FROM state_entries WHERE entry_id = ?',
      entryId,
    );
    if (!row || row.embedding_status !== 'pending') {
      throw new AgentIdentityValidationError(`${projectName}: ${entryId} is not pending embedding after null-provider execution`);
    }
    try {
      const vecCount = queryGet<{ cnt: number }>(db, 'SELECT COUNT(*) AS cnt FROM vec_state_entries WHERE rowid = ?', row.id)?.cnt ?? 0;
      if (vecCount !== 0) throw new AgentIdentityValidationError(`${projectName}: ${entryId} unexpectedly has a vec row`);
    } catch (error) {
      if (error instanceof AgentIdentityValidationError) throw error;
      // Projects without a vec table satisfy the no-new-vec invariant.
    }
  }
}

export async function verifyCp060Full(input: {
  planBytes: Uint8Array;
  approvedPlanSha256: string;
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
  semanticPlanBytes: Uint8Array;
  approvedSemanticPlanSha256: string;
  semanticExecutionInputBytes: Uint8Array;
  runnerSourceBytes: Uint8Array;
  documentaryContractBytes: Uint8Array;
  semanticResultsBytes: Uint8Array;
  frozenMarkdownBaselineBytes: Uint8Array;
  resultDirectory: string;
  rollbackResultDirectory: string;
  stateModelRoot: string;
  attemptDirectory: string;
}): Promise<FullVerificationArtifact> {
  const plan = parseStructuredPlan(input.planBytes);
  assertApprovedDigest(plan.sha256, input.approvedPlanSha256, 'Full structured plan');
  const targets = parseTargetsManifest(input.targetsBytes);
  const snapshots = parseSnapshotsManifest(input.snapshotsBytes);
  const semantic = parseSemanticPlan(input.semanticPlanBytes);
  assertApprovedDigest(semantic.sha256, input.approvedSemanticPlanSha256, 'Full semantic plan');
  const packet = parseSemanticExecutionInput(input.semanticExecutionInputBytes);
  const runner = parseRunnerSourceManifest(input.runnerSourceBytes);
  const documentary = parseDocumentaryContractManifest(input.documentaryContractBytes);
  const results = parseSemanticResults(input.semanticResultsBytes);
  const frozen = parseFrozenMarkdownBaseline(input.frozenMarkdownBaselineBytes);
  const bindings: Array<[string, string, string]> = [
    [plan.value.targets_sha256, targets.sha256, 'plan/targets'],
    [plan.value.snapshots_sha256, snapshots.sha256, 'plan/snapshots'],
    [plan.value.semantic_plan_sha256, semantic.sha256, 'plan/semantic'],
    [plan.value.semantic_execution_input_sha256, packet.sha256, 'plan/packet'],
    [plan.value.runner_source_sha256, runner.sha256, 'plan/runner'],
    [plan.value.frozen_markdown_baseline_sha256, frozen.sha256, 'plan/frozen baseline'],
    [plan.value.documentary_contract_sha256, documentary.sha256, 'plan/documentary contract'],
    [results.value.structured_plan_sha256, plan.sha256, 'results/plan'],
    [results.value.semantic_plan_sha256, semantic.sha256, 'results/semantic'],
    [results.value.semantic_execution_input_sha256, packet.sha256, 'results/packet'],
    [results.value.runner_source_sha256, runner.sha256, 'results/runner'],
  ];
  for (const [actual, expected, label] of bindings) assertApprovedDigest(actual, expected, label);
  const recompiledDocumentary = compileCp060DocumentaryContractManifest({
    stateModelRoot: input.stateModelRoot,
    deployedConfigRoot: documentary.value.deployed_config_root,
  });
  if (!Buffer.from(recompiledDocumentary.bytes).equals(Buffer.from(documentary.bytes))) {
    throw new AgentIdentityValidationError('Full documentary contract is not the exact plan-bound compilation');
  }
  if (
    results.value.runner_source.git_revision !== runner.value.git_revision ||
    results.value.runner_source.git_tree_id !== runner.value.git_tree_id ||
    results.value.runner_source.tracked_files_index_sha256 !== runner.value.tracked_files_index_sha256 ||
    JSON.stringify(results.value.runner_source.files) !== JSON.stringify(runner.value.files)
  ) throw new AgentIdentityValidationError('Full semantic results runner-source evidence mismatch');
  if (runner.value.authority_kind !== 'committed' || runner.value.dirty) {
    throw new AgentIdentityValidationError('Full requires committed clean runner source authority');
  }
  if (comparablePath(runner.value.source_root) !== comparablePath(cp060ExecutingSourceRoot())) {
    throw new AgentIdentityValidationError('Full runner source root differs from the actually executing module root');
  }
  const observedSource = captureRunnerSourceManifest({
    gitExecutable: runner.value.git_executable_path,
    expectedGitExecutableSha256: runner.value.git_executable_sha256,
    externalAuthoritySha256: runner.value.external_authority_sha256,
  });
  if (JSON.stringify(observedSource.value) !== JSON.stringify(runner.value)) {
    throw new AgentIdentityValidationError('Full runner source no longer matches immutable authority');
  }

  for (const project of plan.value.projects) {
    const structured = await verifyFullStructuredProject({
      planBytes: input.planBytes,
      approvedPlanSha256: input.approvedPlanSha256,
      targetsBytes: input.targetsBytes,
      snapshotsBytes: input.snapshotsBytes,
      projectName: project.project_name,
      resultDirectory: input.resultDirectory,
      rollbackResultDirectory: input.rollbackResultDirectory,
    });
    if (!structured.passed) {
      throw new AgentIdentityValidationError(`${project.project_name}: Full structured verification failed: ${structured.violations.join('; ')}`);
    }
  }
  const semanticCheck = verifySemanticDatabase({
    structuredPlanBytes: input.planBytes,
    semanticPlanBytes: input.semanticPlanBytes,
    approvedSemanticPlanSha256: input.approvedSemanticPlanSha256,
    semanticResultsBytes: input.semanticResultsBytes,
    targetsBytes: input.targetsBytes,
    snapshotsBytes: input.snapshotsBytes,
    semanticExecutionInputBytes: input.semanticExecutionInputBytes,
    runnerSourceBytes: input.runnerSourceBytes,
    documentaryContractBytes: input.documentaryContractBytes,
    frozenMarkdownBaselineBytes: input.frozenMarkdownBaselineBytes,
    attemptDirectory: input.attemptDirectory,
  });
  if (!semanticCheck.passed) {
    throw new AgentIdentityValidationError(`Full semantic verification failed: ${semanticCheck.violations.join('; ')}`);
  }
  // Documentary acceptance is direct: caller-supplied PASS labels or frozen
  // file hashes cannot authorize missing, unequal, or substantively incomplete
  // Phase-3 surfaces.
  const documentaryObservations = verifyCp060DocumentaryContract(documentary.value);
  const frozenViolations = verifyFrozenMarkdownBaseline(frozen.value, targets.value);
  if (frozenViolations.length > 0) {
    throw new AgentIdentityValidationError(`Full frozen-markdown verification failed: ${frozenViolations.join('; ')}`);
  }

  const projectInventorySha256: Record<ApprovedAgentIdentityProject, string> = {} as Record<ApprovedAgentIdentityProject, string>;
  let sessionsUnchanged = true;
  let sessionCounterUnchanged = true;
  let ftsIntegrity = true;
  for (const project of plan.value.projects) {
    if (JSON.stringify(captureCp060StableFileIdentity(project.db_path)) !== JSON.stringify(project.source_file_identity)) {
      throw new AgentIdentityValidationError(`${project.project_name}: Full target file identity differs from plan authority`);
    }
    const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
    const snapshot = openExistingDatabaseReadOnlyForVerification({ path: project.snapshot_path, kind: 'project' });
    try {
      inspectOpenDatabaseForExactSnapshot(connection, {
        expectedProjectUuid: project.project_uuid,
        expectedSchemaVersion: project.expected_schema_version,
      });
      const observed = captureCp060LogicalInventory({
        db: connection.db,
        databaseKind: 'project',
        projectName: project.project_name as ApprovedAgentIdentityProject,
        projectUuid: project.project_uuid,
        structuredProject: project,
      });
      const exact = verifyCp060ExactProjectDelta({
        snapshotDb: snapshot.db,
        liveDb: connection.db,
        project,
        semanticPlan: semantic.value,
        semanticResults: results.value.results.filter(result => result.project_name === project.project_name),
      });
      sessionsUnchanged = sessionsUnchanged && exact.sessionsUnchanged;
      sessionCounterUnchanged = sessionCounterUnchanged && exact.sessionCounterUnchanged;
      ftsIntegrity = ftsIntegrity && exact.ftsIntegrity;
      assertPendingWithoutNewVec(connection.db, semantic.value, project.project_name as ApprovedAgentIdentityProject);
      projectInventorySha256[project.project_name as ApprovedAgentIdentityProject] = sha256ExactBytes(
        serializeDeterministicJson(observed),
      );
    } finally {
      closeExactSnapshotConnection(snapshot);
      closeExactSnapshotConnection(connection);
    }
  }

  if (
    JSON.stringify(captureCp060StableFileIdentity(targets.value.federation_db_path)) !==
    JSON.stringify(plan.value.federation_snapshot.source_file_identity)
  ) throw new AgentIdentityValidationError('Full federation file identity differs from plan authority');
  const federationLive = openExistingDatabaseReadOnlyForVerification({ path: targets.value.federation_db_path, kind: 'federation' });
  const federationSnapshot = openExistingDatabaseReadOnlyForVerification({ path: snapshots.value.federation.snapshot_path, kind: 'federation' });
  let federationInventorySha256: string;
  try {
    const liveInventory = captureCp060LogicalInventory({ db: federationLive.db, databaseKind: 'federation' });
    const snapshotInventory = captureCp060LogicalInventory({ db: federationSnapshot.db, databaseKind: 'federation' });
    if (JSON.stringify(liveInventory) !== JSON.stringify(snapshotInventory)) {
      throw new AgentIdentityValidationError('Full federation inventory changed');
    }
    federationInventorySha256 = sha256ExactBytes(serializeDeterministicJson(liveInventory));
  } finally {
    closeExactSnapshotConnection(federationSnapshot);
    closeExactSnapshotConnection(federationLive);
  }
  return FullVerificationArtifactSchema.parse({
    format_version: AGENT_IDENTITY_VERIFY_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    stage: 'full',
    generated_at: new Date().toISOString(),
    structured_plan_sha256: plan.sha256,
    semantic_plan_sha256: semantic.sha256,
    semantic_execution_input_sha256: packet.sha256,
    semantic_results_sha256: results.sha256,
    runner_source_sha256: runner.sha256,
    frozen_markdown_baseline_sha256: frozen.sha256,
    documentary_contract_sha256: documentary.sha256,
    project_inventory_sha256: projectInventorySha256,
    federation_inventory_sha256: federationInventorySha256,
    documentary_observations: documentaryObservations,
    checks: {
      structured: true,
      semantic: true,
      logical_inventories: true,
      sessions_unchanged: sessionsUnchanged,
      session_counter_unchanged: sessionCounterUnchanged,
      federation_unchanged: federationInventorySha256.length === 64,
      fts_integrity: ftsIntegrity,
      pending_without_new_vec: true,
      protected_session_agent_rows_unchanged: true,
      frozen_markdown_no_net_change: true,
      documentary_contract: true,
    },
    status: 'PASS',
  });
}

const StructuredRehearsalReportSchema = z.object({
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
  protected_session_agent_baseline_unchanged: z.literal(true),
  status: z.literal('PASS'),
}).strict();

export const RehearsalReportSchema = StructuredRehearsalReportSchema.extend({
  semantic_rehearsal: z.object({
    migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
    executor_kind: z.literal('cp060-deterministic-migration-runner'),
    project_name: z.literal(AGENT_IDENTITY_REPRESENTATIVE),
    candidate_source_sha256: hashSchema,
    semantic_plan_sha256: hashSchema,
    semantic_execution_input_sha256: hashSchema,
    structured_plan_sha256: hashSchema,
    target_file_identity: stableFileIdentitySchema,
    started_at: z.string().datetime({ offset: true }),
    completed_at: z.string().datetime({ offset: true }),
    strict_close_verified: z.literal(true),
    action_results_sha256: hashSchema,
    action_results: z.array(SemanticActionResultSchema).min(1),
    status: z.literal('PASS'),
  }).strict(),
}).strict();

export type RehearsalReport = z.infer<typeof RehearsalReportSchema>;
export type StructuredRehearsalReport = z.infer<typeof StructuredRehearsalReportSchema>;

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
      protectedSessionAgentRowsVerified: classification.protectedRowsVerified,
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
      protectedSessionAgentRowsVerified: classification.protectedRowsVerified,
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
}): Promise<StructuredRehearsalReport> {
  const plan = await validatePlanAuthority(input);
  const sourceProject = findProject(plan, AGENT_IDENTITY_REPRESENTATIVE);
  const rehearsalPath = ensureSafeRehearsalPath(input.rehearsalDatabasePath, plan);
  if (sha256ExactFile(rehearsalPath) !== sourceProject.snapshot_sha256) {
    throw new AgentIdentityValidationError('representative clone does not exactly match the pinned snapshot');
  }
  const project: StructuredProjectPlan = { ...sourceProject, db_path: rehearsalPath };
  const lifecycle: StructuredRehearsalReport['lifecycle'][number][] = [];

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
    const protectedReasons = readProtectedBaselineReasons(finalConnection.db, project);
    if (protectedReasons.length > 0) {
      throw new AgentIdentityValidationError(
        `representative protected baseline changed during rehearsal: ${protectedReasons.join('; ')}`,
      );
    }
  } finally {
    closeExactSnapshotConnection(finalConnection);
  }

  return StructuredRehearsalReportSchema.parse({
    format_version: AGENT_IDENTITY_REHEARSAL_REPORT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    plan_sha256: input.approvedPlanSha256,
    representative_project: AGENT_IDENTITY_REPRESENTATIVE,
    rehearsal_database_path: rehearsalPath,
    initial_snapshot_sha256: sourceProject.snapshot_sha256,
    lifecycle,
    protected_session_agent_baseline_unchanged: true,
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
