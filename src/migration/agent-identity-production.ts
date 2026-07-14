/**
 * CP-060 production-stage authority and evidence contracts.
 *
 * These contracts are deliberately migration-specific. They do not create a
 * reusable migration framework, discover targets, or infer package approval.
 */

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  APPROVED_AGENT_IDENTITY_PROJECTS,
  AgentIdentityValidationError,
  FullVerificationArtifactSchema,
  RunnerSourceManifestSchema,
  captureCp060StableFileIdentity,
  parseRunnerSourceManifest,
  parseStructuredPlan,
  serializeDeterministicJson,
  sha256ExactBytes,
  sha256ExactFile,
  writeExactArtifactAtomically,
  type ApprovedAgentIdentityProject,
  type ExactJsonArtifact,
  type RunnerSourceManifest,
  type StructuredPlan,
  type TargetsManifest,
} from './agent-identity.js';
import { validateExistingRegularFileRealpath } from './exact-snapshot.js';

export const CP060_PRODUCTION_CONTRACT_FORMAT_VERSION = 2;
export const CP060_PREPARE_FAILURE_FORMAT_VERSION = 1;
export const CP060_EXTERNAL_AUTHORITY_FORMAT_VERSION = 1;
export const CP060_PACKAGE_MANIFEST_FORMAT_VERSION = 2;
export const CP060_RUNTIME_MANIFEST_FORMAT_VERSION = 2;

export const CP060_TRUSTED_LOCAL_OPERATOR_LIMIT =
  'Interactive TTY confirmation proves operator presence only within the trusted-local-operator model; it is not cryptographic personhood and cannot exclude a malicious local administrator.';
export const CP060_PRODUCTION_RESPONSE_PREFIX = 'AUTHORIZE CP-060 PRODUCTION';

const CP060_STATE_MODEL_ROOT = String.raw`C:\ai-work\DTD\state-model`;
const CP060_NESTED_SOURCE_ROOT = String.raw`C:\ai-work\DTD\state-model\sams`;
const CP060_DEPLOYED_CONFIG_ROOT = String.raw`C:\ai-work\DTD\test-home\config\opencode`;
const CP060_EXPECTED_XDG_CONFIG_HOME = String.raw`C:\ai-work\DTD\test-home\config`;
const CP060_EXPECTED_DEPLOYED_REVISION = 'c7f128804e81e85eb45af2f0992300b83bee52de';
export const CP060_EXPECTED_BUN_EXECUTABLE_PATH = String.raw`C:\Users\Sean\AppData\Roaming\npm\node_modules\bun\bin\bun.exe`;
const CP060_EXPECTED_BUN_EXECUTABLE_SHA256 = '648b29d72198fabde1300863f9ea0511f186d3a7996db12aa5a33ecddb3a9b0d';
export const CP060_EXPECTED_GIT_EXECUTABLE_PATH = String.raw`C:\Program Files\Git\cmd\git.exe`;
const CP060_EXPECTED_GIT_EXECUTABLE_SHA256 = '34a408843194be320d8a87a3c12cd5c7d2e08d03b24567a41db32e21d12569d2';
const CP060_SPEC_TAG = 'spec-v0.21.60';
const CP060_SPEC_COMMIT = '6f948f1c85deedf03b9bd211ee8f366df30304d8';
const CP060_PACKAGE_RELATIVE_ROOT = 'Artifacts_Agents/migration/cp-060/prepare-package';
const CP060_PACKAGE_MANIFEST_RELATIVE_PATH = `${CP060_PACKAGE_RELATIVE_ROOT}/package-manifest.json`;
const CP060_RUNTIME_MANIFEST_RELATIVE_PATH = `${CP060_PACKAGE_RELATIVE_ROOT}/runtime-manifest.json`;
const CP060_GIT_TIMEOUT_MS = 30_000;

export const CP060_SOURCE_OWNED_PACKAGE_FILES = [
  'approval-record.md',
  'cp060-authority-lib.ts',
  'cp060-launcher-lib.ps1',
  'cp060-runtime-lib.ts',
  'cp060-tooling-lib.ts',
  'freeze-checklist.md',
  'package-manifest.ts',
  'prepare-runbook.md',
  'run-prepare.ps1',
  'run-production.ps1',
  'runtime-manifest.json',
  'runtime-manifest.ts',
  'targets.json',
  'targets.sha256',
  'validate-live-prestate.ts',
  'validate-package.ts',
  'validate-prepared.ts',
] as const;

export const CP060_SOURCE_OWNED_SEMANTIC_FILES = [
  'Artifacts_Agents/migration/cp-060/semantic-plan-proposed/opencode-partner-opus-profile-evidence.md',
  'Artifacts_Agents/migration/cp-060/semantic-plan-proposed/semantic-census-report.md',
  'Artifacts_Agents/migration/cp-060/semantic-plan-proposed/semantic-plan.json',
  'Artifacts_Agents/migration/cp-060/semantic-plan-proposed/semantic-plan.md',
  'Artifacts_Agents/migration/cp-060/semantic-plan-proposed/semantic-plan.sha256',
] as const;

export const CP060_SOURCE_OWNED_PARENT_STATUS_ALLOWLIST = [
  ' ? muninndb',
  '?? Artifacts_Agents/relay-files/2026-07-05T2235_report_s3-liveness-tripwire-design.md',
  '?? Artifacts_Agents/relay-files/2026-07-05T2240_report_s3-implementation-map.md',
] as const;

const CP060_DIRECT_RUNTIME_PACKAGES = ['gray-matter', 'sqlite-vec', 'zod'] as const;
const CP060_EXPECTED_RUNTIME_PACKAGE_CLOSURE = [
  'argparse',
  'esprima',
  'extend-shallow',
  'gray-matter',
  'is-extendable',
  'js-yaml',
  'kind-of',
  'section-matter',
  'sprintf-js',
  'sqlite-vec',
  'sqlite-vec-windows-x64',
  'strip-bom-string',
  'zod',
] as const;

export const CP060_PRODUCTION_PROJECT_ROOTS = {
  'state-model': String.raw`C:\ai-work\DTD\state-model`,
  'opencode-pr': String.raw`C:\ai-work\DTD\opencode-pr`,
  'context-management': String.raw`C:\ai-work\DTD\context-management`,
  'agentic-design': String.raw`C:\ai-work\DTD\agentic-design`,
} as const satisfies Record<ApprovedAgentIdentityProject, string>;

export const CP060_PRODUCTION_FEDERATION_DB_PATH = String.raw`C:\ai-work\DTD\.sams\federation.db`;

export const CP060_PRODUCTION_ARTIFACT_PATHS = {
  externalAuthority: 'external-authority.json',
  externalAuthoritySidecar: 'external-authority.sha256',
  preparedReview: 'prepared-review.json',
  preparedReviewSidecar: 'prepared-review.sha256',
  attemptMarker: 'production-attempt.json',
  attemptMarkerSidecar: 'production-attempt.sha256',
  livePrestate: 'live-prestate.json',
  livePrestateSidecar: 'live-prestate.sha256',
  fullEvidence: join('verify', 'production-full.json'),
  fullEvidenceSidecar: join('verify', 'production-full.sha256'),
  productionStage: 'production-stage.json',
  productionStageSidecar: 'production-stage.sha256',
  prepareFailure: 'prepare-failure.json',
  prepareFailureSidecar: 'prepare-failure.sha256',
  operatorProductionInvocation: 'operator-production-invocation.json',
  operatorProductionInvocationSidecar: 'operator-production-invocation.sha256',
  operatorProductionAuthorization: 'operator-production-authorization.json',
  operatorProductionAuthorizationSidecar: 'operator-production-authorization.sha256',
} as const;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const TRUST_TAG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]{0,126}[A-Za-z0-9])?$/u;
const hashSchema = z.string().regex(SHA256_PATTERN, 'must be a lowercase SHA-256 digest');
const absolutePathSchema = z.string().min(1).refine(isAbsolute, 'path must be absolute');
const cstTimestampSchema = z.string().datetime({ offset: true }).refine(
  value => value.endsWith('-06:00'),
  'must use the exact CST UTC-06:00 offset',
);
const stableFileIdentitySchema = z.object({
  dev: z.string().regex(/^\d+$/u),
  ino: z.string().regex(/^[1-9]\d*$/u),
}).strict();
const projectOrderSchema = z.array(z.enum(APPROVED_AGENT_IDENTITY_PROJECTS)).length(4).superRefine((value, context) => {
  if (new Set(value).size !== APPROVED_AGENT_IDENTITY_PROJECTS.length) {
    context.addIssue({ code: 'custom', message: 'project_order must contain each approved project exactly once' });
  }
});

const packageManifestEntrySchema = z.object({
  path: z.string().min(1).refine(value => !isAbsolute(value) && !value.includes('\\') && !value.split('/').includes('..'), 'must be a safe parent-relative slash path'),
  role: z.enum(['operational-package', 'semantic-authority']),
  sha256: hashSchema,
}).strict();

export const Cp060PackageManifestSchema = z.object({
  format_version: z.literal(CP060_PACKAGE_MANIFEST_FORMAT_VERSION),
  authority: z.literal('cp-060-package-manifest'),
  package_trust_tag: z.string().min(1).max(128).regex(TRUST_TAG_PATTERN),
  spec_authority: z.object({
    tag: z.literal(CP060_SPEC_TAG),
    commit: z.literal(CP060_SPEC_COMMIT),
  }).strict(),
  nested_git_authority: z.object({
    root: absolutePathSchema,
    commit: z.string().regex(COMMIT_PATTERN),
  }).strict(),
  deployed_git_authority: z.object({
    root: absolutePathSchema,
    commit: z.literal(CP060_EXPECTED_DEPLOYED_REVISION),
  }).strict(),
  runtime_authority: z.object({
    manifest_path: z.literal(CP060_RUNTIME_MANIFEST_RELATIVE_PATH),
    manifest_sha256: hashSchema,
  }).strict(),
  parent_status_allowlist: z.array(z.string()).length(CP060_SOURCE_OWNED_PARENT_STATUS_ALLOWLIST.length),
  excluded_self_paths: z.array(z.string()).length(2),
  entries: z.array(packageManifestEntrySchema).length(
    CP060_SOURCE_OWNED_PACKAGE_FILES.length + CP060_SOURCE_OWNED_SEMANTIC_FILES.length,
  ),
}).strict();

const runtimeWorkspaceArtifactSchema = z.object({
  name: z.enum(['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml', 'bunfig.local.toml']),
  path: absolutePathSchema,
  presence: z.enum(['present', 'absent']),
  realpath: absolutePathSchema.nullable(),
  size: z.number().int().nonnegative().nullable(),
  sha256: hashSchema.nullable(),
}).strict().superRefine((value, context) => {
  const absent = value.presence === 'absent';
  if (absent !== (value.realpath === null && value.size === null && value.sha256 === null)) {
    context.addIssue({ code: 'custom', message: 'workspace artifact presence metadata is inconsistent' });
  }
});

const runtimeTreeSchema = z.object({
  directory_count: z.number().int().nonnegative(),
  file_count: z.number().int().positive(),
  total_file_bytes: z.number().int().positive(),
  tree_sha256: hashSchema,
}).strict();

const runtimePackageSchema = z.object({
  package_name: z.string().min(1),
  package_version: z.string().min(1),
  direct_runtime_import: z.boolean(),
  package_root: absolutePathSchema,
  package_json_path: absolutePathSchema,
  package_json_sha256: hashSchema,
  declared_dependencies: z.record(z.string(), z.string().min(1)),
  declared_optional_dependencies: z.record(z.string(), z.string().min(1)),
  full_tree: runtimeTreeSchema,
}).strict();

export const Cp060RuntimeManifestSchema = z.object({
  format_version: z.literal(CP060_RUNTIME_MANIFEST_FORMAT_VERSION),
  authority: z.literal('cp-060-runtime-manifest'),
  invocation_contract: z.object({
    runtime: z.literal('bun'),
    required_runtime_flags: z.tuple([z.literal('--no-env-file'), z.literal('--no-install'), z.literal('--cwd')]),
    cwd: absolutePathSchema,
    source_prepare_git_flag: z.literal('--git-executable'),
  }).strict(),
  environment: z.object({
    XDG_CONFIG_HOME: z.literal(CP060_EXPECTED_XDG_CONFIG_HOME),
    SAMS_DEBUG: z.literal(''),
  }).strict(),
  bun: z.object({
    executable_path: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_PATH),
    executable_realpath: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_PATH),
    version: z.string().min(1),
    sha256: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_SHA256),
  }).strict(),
  git: z.object({
    executable_path: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_PATH),
    executable_realpath: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_PATH),
    sha256: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_SHA256),
  }).strict(),
  nested_workspace: z.object({
    root: absolutePathSchema,
    artifacts: z.array(runtimeWorkspaceArtifactSchema).length(5),
  }).strict(),
  direct_runtime_packages: z.tuple([
    z.literal('gray-matter'), z.literal('sqlite-vec'), z.literal('zod'),
  ]),
  dependency_closure: z.array(runtimePackageSchema).length(CP060_EXPECTED_RUNTIME_PACKAGE_CLOSURE.length),
  sqlite_vec_native_binary: z.object({
    requested_path: absolutePathSchema,
    realpath: absolutePathSchema,
    sha256: hashSchema,
    package_name: z.literal('sqlite-vec-windows-x64'),
    package_version: z.string().min(1),
    package_tree_sha256: hashSchema,
  }).strict(),
}).strict().superRefine((value, context) => {
  const workspaceNames = value.nested_workspace.artifacts.map(item => item.name);
  const expectedWorkspace = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml', 'bunfig.local.toml'];
  if (JSON.stringify(workspaceNames) !== JSON.stringify(expectedWorkspace)) {
    context.addIssue({ code: 'custom', message: 'runtime workspace artifact order/set differs from source authority' });
  }
  const closureNames = value.dependency_closure.map(item => item.package_name);
  if (JSON.stringify(closureNames) !== JSON.stringify(CP060_EXPECTED_RUNTIME_PACKAGE_CLOSURE)) {
    context.addIssue({ code: 'custom', message: 'runtime dependency closure order/set differs from source authority' });
  }
});

export const Cp060ExternalAuthorityArtifactSchema = z.object({
  format_version: z.literal(CP060_EXTERNAL_AUTHORITY_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('external-authority'),
  parent_root: z.literal(CP060_STATE_MODEL_ROOT),
  approved_package_commit: z.string().regex(COMMIT_PATTERN),
  package_manifest_path: z.literal(`${CP060_STATE_MODEL_ROOT}\\${CP060_PACKAGE_MANIFEST_RELATIVE_PATH.replaceAll('/', '\\')}`),
  package_manifest_sha256: hashSchema,
  package_trust_tag: z.string().min(1).max(128).regex(TRUST_TAG_PATTERN),
  spec_tag: z.literal(CP060_SPEC_TAG),
  spec_commit: z.literal(CP060_SPEC_COMMIT),
  nested_source_root: z.literal(CP060_NESTED_SOURCE_ROOT),
  nested_source_commit: z.string().regex(COMMIT_PATTERN),
  deployed_config_root: z.literal(CP060_DEPLOYED_CONFIG_ROOT),
  deployed_config_commit: z.literal(CP060_EXPECTED_DEPLOYED_REVISION),
  runtime_manifest_path: z.literal(`${CP060_STATE_MODEL_ROOT}\\${CP060_RUNTIME_MANIFEST_RELATIVE_PATH.replaceAll('/', '\\')}`),
  runtime_manifest_sha256: hashSchema,
  bun_executable_path: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_PATH),
  bun_executable_sha256: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_SHA256),
  git_executable_path: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_PATH),
  git_executable_sha256: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_SHA256),
  xdg_config_home: z.literal(CP060_EXPECTED_XDG_CONFIG_HOME),
  sams_debug: z.literal(''),
  runtime_flags_verified: z.literal(true),
  package_files_verified: z.literal(true),
  tracked_blob_equality_verified: z.literal(true),
  repository_cleanliness_verified: z.literal(true),
}).strict();

export const Cp060PackageAuthoritySchema = z.object({
  approved_package_commit: z.string().regex(COMMIT_PATTERN, 'must be a full lowercase Git commit ID'),
  package_manifest_path: absolutePathSchema,
  package_manifest_sha256: hashSchema,
  package_trust_tag: z.string().min(1).max(128).regex(TRUST_TAG_PATTERN, 'contains forbidden trust-tag characters'),
  runtime_manifest_path: absolutePathSchema,
  runtime_manifest_sha256: hashSchema,
  bun_executable_path: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_PATH),
  bun_executable_sha256: z.literal(CP060_EXPECTED_BUN_EXECUTABLE_SHA256),
  git_executable_path: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_PATH),
  git_executable_sha256: z.literal(CP060_EXPECTED_GIT_EXECUTABLE_SHA256),
  nested_source_root: absolutePathSchema,
  nested_source_commit: z.string().regex(COMMIT_PATTERN),
  deployed_config_root: absolutePathSchema,
  deployed_config_commit: z.string().regex(COMMIT_PATTERN),
  external_authority_sha256: hashSchema,
}).strict();

export const OperatorProductionInvocationSchema = z.object({
  format_version: z.literal(CP060_PRODUCTION_CONTRACT_FORMAT_VERSION),
  receipt_kind: z.literal('cp060-operator-production-invocation'),
  status: z.literal('STARTED'),
  execution_id: z.string().uuid(),
  created_at_cst: cstTimestampSchema,
  run_dir: absolutePathSchema,
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  prepared_review_sha256: hashSchema,
  package_authority: Cp060PackageAuthoritySchema,
  source_attempt_marker_precreated: z.literal(false),
  retry_or_resume_permitted: z.literal(false),
  authorization_boundary: z.literal('This source-created invocation marker is non-authorizing; attached interactive TTY challenge confirmation is still required.'),
  operator_presence_limit: z.literal(CP060_TRUSTED_LOCAL_OPERATOR_LIMIT),
}).strict();

const productionChallengeEvidenceSchema = z.object({
  algorithm: z.literal('random-256-bit-nonce+canonical-sha256-binding-v1'),
  response_format: z.literal(`${CP060_PRODUCTION_RESPONSE_PREFIX} <challenge>`),
  nonce_sha256: hashSchema,
  binding_sha256: hashSchema,
  challenge_sha256: hashSchema,
  exact_response_sha256: hashSchema,
  exact_case_sensitive_response_matched: z.literal(true),
}).strict();

const productionChallengeBindingSchema = z.object({
  format_version: z.literal(1),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  purpose: z.literal('cp060-production-operator-presence'),
  execution_id: z.string().uuid(),
  run_dir: absolutePathSchema,
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  prepared_review_sha256: hashSchema,
  operator_invocation_sha256: hashSchema,
  package_authority: Cp060PackageAuthoritySchema,
  nonce_sha256: hashSchema,
}).strict();

export const OperatorProductionAuthorizationSchema = z.object({
  format_version: z.literal(CP060_PRODUCTION_CONTRACT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('operator-production-authorization'),
  status: z.literal('AUTHORIZED'),
  authorized_at_cst: cstTimestampSchema,
  run_dir: absolutePathSchema,
  execution_id: z.string().uuid(),
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  prepared_review_sha256: hashSchema,
  operator_invocation_sha256: hashSchema,
  package_authority: Cp060PackageAuthoritySchema,
  challenge_evidence: productionChallengeEvidenceSchema,
  operator_presence_limit: z.literal(CP060_TRUSTED_LOCAL_OPERATOR_LIMIT),
  authorization_scope: z.literal('SOLE_CP060_PRODUCTION_STAGE_ONCE'),
}).strict();


const producerAuthoritySchema = z.object({
  runner_source_sha256: hashSchema,
  git_revision: z.string().regex(COMMIT_PATTERN),
  git_tree_id: z.string().regex(COMMIT_PATTERN),
  git_executable_path: absolutePathSchema,
  git_executable_sha256: hashSchema,
}).strict();

const preparedArtifactDigestsSchema = z.object({
  external_authority_sha256: hashSchema,
  targets_sha256: hashSchema,
  snapshots_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  semantic_plan_markdown_sha256: hashSchema,
  semantic_execution_input_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  frozen_markdown_baseline_sha256: hashSchema,
  documentary_contract_sha256: hashSchema,
  rehearsal_report_sha256: hashSchema,
  structured_plan_sha256: hashSchema,
}).strict();

export const PreparedReviewArtifactSchema = z.object({
  format_version: z.literal(CP060_PRODUCTION_CONTRACT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('prepared-review'),
  status: z.literal('PASS'),
  reviewed_at: z.string().datetime({ offset: true }),
  run_dir: absolutePathSchema,
  project_order: projectOrderSchema,
  artifacts: preparedArtifactDigestsSchema,
  producer: producerAuthoritySchema,
  package_authority: Cp060PackageAuthoritySchema,
}).strict();

export const ProductionAttemptMarkerSchema = z.object({
  format_version: z.literal(CP060_PRODUCTION_CONTRACT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('production-attempt'),
  status: z.literal('STARTED'),
  attempt_id: z.string().uuid(),
  created_at: z.string().datetime({ offset: true }),
  run_dir: absolutePathSchema,
  project_order: projectOrderSchema,
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  prepared_review_sha256: hashSchema,
  live_prestate_sha256: hashSchema,
  operator_invocation_sha256: hashSchema,
  production_authorization_sha256: hashSchema,
  producer: producerAuthoritySchema,
  package_authority: Cp060PackageAuthoritySchema,
  operator_presence_limit: z.literal(CP060_TRUSTED_LOCAL_OPERATOR_LIMIT),
}).strict();

const livePrestateProjectSchema = z.object({
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  project_root: absolutePathSchema,
  db_path: absolutePathSchema,
  project_uuid: z.string().uuid(),
  source_file_identity: stableFileIdentitySchema,
  identity_state: z.literal('PENDING'),
  logical_inventory_sha256: hashSchema,
}).strict();

export const LivePrestateEvidenceSchema = z.object({
  format_version: z.literal(CP060_PRODUCTION_CONTRACT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('live-prestate'),
  status: z.literal('PASS'),
  captured_at: z.string().datetime({ offset: true }),
  run_dir: absolutePathSchema,
  project_order: projectOrderSchema,
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  prepared_review_sha256: hashSchema,
  operator_invocation_sha256: hashSchema,
  production_authorization_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  frozen_markdown_baseline_sha256: hashSchema,
  frozen_markdown_verified: z.literal(true),
  package_authority: Cp060PackageAuthoritySchema,
  operator_presence_limit: z.literal(CP060_TRUSTED_LOCAL_OPERATOR_LIMIT),
  projects: z.array(livePrestateProjectSchema).length(4),
  federation: z.object({
    db_path: absolutePathSchema,
    source_file_identity: stableFileIdentitySchema,
    logical_inventory_sha256: hashSchema,
  }).strict(),
}).strict().superRefine((value, context) => {
  if (JSON.stringify(value.projects.map(project => project.project_name)) !== JSON.stringify(value.project_order)) {
    context.addIssue({ code: 'custom', message: 'live-prestate projects must use exact plan project order' });
  }
});

const structuredResultEvidenceSchema = z.object({
  project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
  result_path: absolutePathSchema,
  result_sha256: hashSchema,
  outcome: z.literal('APPLIED'),
}).strict();

export const ProductionStageEvidenceSchema = z.object({
  format_version: z.literal(CP060_PRODUCTION_CONTRACT_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('production-stage'),
  status: z.literal('PASS'),
  attempt_id: z.string().uuid(),
  started_at: z.string().datetime({ offset: true }),
  completed_at: z.string().datetime({ offset: true }),
  run_dir: absolutePathSchema,
  project_order: projectOrderSchema,
  structured_plan_sha256: hashSchema,
  semantic_plan_sha256: hashSchema,
  prepared_review_sha256: hashSchema,
  production_attempt_sha256: hashSchema,
  live_prestate_sha256: hashSchema,
  operator_invocation_sha256: hashSchema,
  production_authorization_sha256: hashSchema,
  runner_source_sha256: hashSchema,
  package_authority: Cp060PackageAuthoritySchema,
  operator_presence_limit: z.literal(CP060_TRUSTED_LOCAL_OPERATOR_LIMIT),
  structured_results: z.array(structuredResultEvidenceSchema).length(4),
  structured_verification: z.array(z.object({
    project_name: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
    identity_state: z.literal('APPLIED'),
    passed: z.literal(true),
  }).strict()).length(4),
  semantic_results_sha256: hashSchema,
  semantic_verification: z.object({
    passed: z.literal(true),
    violations: z.array(z.never()).length(0),
    recovery_required_action_ids: z.array(z.never()).length(0),
  }).strict(),
  full_verification_sha256: hashSchema,
}).strict().superRefine((value, context) => {
  const structuredOrder = value.structured_results.map(result => result.project_name);
  const verificationOrder = value.structured_verification.map(result => result.project_name);
  if (JSON.stringify(structuredOrder) !== JSON.stringify(value.project_order)) {
    context.addIssue({ code: 'custom', message: 'structured results must use exact plan project order' });
  }
  if (JSON.stringify(verificationOrder) !== JSON.stringify(value.project_order)) {
    context.addIssue({ code: 'custom', message: 'structured verification must use exact plan project order' });
  }
});

export const ProductionFullEvidenceSchema = FullVerificationArtifactSchema.extend({
  external_authority_sha256: hashSchema,
  operator_invocation_sha256: hashSchema,
  production_authorization_sha256: hashSchema,
  package_authority: Cp060PackageAuthoritySchema,
  operator_presence_limit: z.literal(CP060_TRUSTED_LOCAL_OPERATOR_LIMIT),
}).strict();

const prepareFailureStageSchema = z.enum([
  'run-directory-creation',
  'copy-authority',
  'runner-source',
  'frozen-markdown',
  'project-snapshots',
  'federation-snapshot',
  'semantic-preflight',
  'semantic-packet',
  'representative-rehearsal',
  'final-plan',
]);

const completedArtifactSchema = z.object({
  relative_path: z.string().min(1).refine(value => !isAbsolute(value) && !value.split('/').includes('..'), 'must remain below run directory'),
  size_bytes: z.number().int().nonnegative(),
  sha256: hashSchema,
}).strict();

export const PrepareFailureArtifactSchema = z.object({
  format_version: z.literal(CP060_PREPARE_FAILURE_FORMAT_VERSION),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  artifact_type: z.literal('prepare-failure'),
  status: z.literal('FAILURE'),
  recorded_at: z.string().datetime({ offset: true }),
  run_dir: absolutePathSchema,
  failed_stage: prepareFailureStageSchema,
  error: z.object({
    kind: z.enum(['VALIDATION', 'CONFLICT', 'IO', 'UNEXPECTED']),
    safe_message: z.string().min(1).max(256),
  }).strict(),
  known_authority: z.object({
    approved_semantic_plan_sha256: hashSchema,
    targets_sha256: hashSchema,
    semantic_plan_sha256: hashSchema,
    documentary_contract_sha256: hashSchema.nullable(),
    frozen_markdown_baseline_sha256: hashSchema.nullable(),
    runner_source_sha256: hashSchema.nullable(),
    snapshots_sha256: hashSchema.nullable(),
    semantic_execution_input_sha256: hashSchema.nullable(),
    rehearsal_report_sha256: hashSchema.nullable(),
  }).strict(),
  completed_artifacts: z.array(completedArtifactSchema),
}).strict().superRefine((value, context) => {
  const paths = value.completed_artifacts.map(item => item.relative_path);
  if (new Set(paths).size !== paths.length) {
    context.addIssue({ code: 'custom', message: 'completed artifact paths must be unique' });
  }
  if (JSON.stringify(paths) !== JSON.stringify([...paths].sort())) {
    context.addIssue({ code: 'custom', message: 'completed artifacts must be sorted by relative path' });
  }
});

export type Cp060PackageAuthority = z.infer<typeof Cp060PackageAuthoritySchema>;
export type Cp060PackageManifest = z.infer<typeof Cp060PackageManifestSchema>;
export type Cp060RuntimeManifest = z.infer<typeof Cp060RuntimeManifestSchema>;
export type Cp060ExternalAuthorityArtifact = z.infer<typeof Cp060ExternalAuthorityArtifactSchema>;
export type OperatorProductionInvocation = z.infer<typeof OperatorProductionInvocationSchema>;
export type OperatorProductionAuthorization = z.infer<typeof OperatorProductionAuthorizationSchema>;
export type PreparedReviewArtifact = z.infer<typeof PreparedReviewArtifactSchema>;
export type ProductionAttemptMarker = z.infer<typeof ProductionAttemptMarkerSchema>;
export type LivePrestateEvidence = z.infer<typeof LivePrestateEvidenceSchema>;
export type ProductionStageEvidence = z.infer<typeof ProductionStageEvidenceSchema>;
export type PrepareFailureArtifact = z.infer<typeof PrepareFailureArtifactSchema>;
export type PrepareFailureStage = z.infer<typeof prepareFailureStageSchema>;

function comparablePath(path: string): string {
  const normalized = resolve(path).replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  return pathIsWithin(a, b) || pathIsWithin(b, a);
}

function exactDirectory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new AgentIdentityValidationError(`${label} must be absolute`);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new AgentIdentityValidationError(`${label} must be a real non-link directory`);
  }
  const real = realpathSync.native(path);
  if (comparablePath(real) !== comparablePath(path)) {
    throw new AgentIdentityValidationError(`${label} must be supplied by exact realpath`);
  }
  return real;
}

function exactRegularFile(path: string, label: string): string {
  if (!isAbsolute(path)) throw new AgentIdentityValidationError(`${label} must be absolute`);
  let real: string;
  try {
    real = validateExistingRegularFileRealpath(path);
  } catch (error) {
    throw new AgentIdentityValidationError(`${label} must be an existing regular non-link file`, { cause: error });
  }
  if (comparablePath(real) !== comparablePath(path)) {
    throw new AgentIdentityValidationError(`${label} must be supplied by exact realpath`);
  }
  return real;
}

function exactSingleLinkRegularFile(path: string, label: string): string {
  const real = exactRegularFile(path, label);
  let linkCount: number;
  try {
    linkCount = statSync(real).nlink;
  } catch (error) {
    throw new AgentIdentityValidationError(`${label} link count could not be established`, { cause: error });
  }
  if (linkCount !== 1) {
    throw new AgentIdentityValidationError(`${label} must be a single-link fixture file`);
  }
  return real;
}

function decodeExactJson(bytes: Uint8Array, label: string): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new AgentIdentityValidationError(`${label} is not valid UTF-8`, { cause: error });
  }
  if (text.startsWith('\uFEFF') || text.includes('\r') || !text.endsWith('\n')) {
    throw new AgentIdentityValidationError(`${label} must be BOM-free UTF-8 with LF line endings and trailing LF`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new AgentIdentityValidationError(`${label} is not valid JSON`, { cause: error });
  }
}

function parseCanonicalArtifact<T>(
  bytes: Uint8Array,
  schema: z.ZodType<T>,
  label: string,
): ExactJsonArtifact<T> {
  const result = schema.safeParse(decodeExactJson(bytes, label));
  if (!result.success) {
    throw new AgentIdentityValidationError(`${label} failed strict validation: ${result.error.message}`);
  }
  const canonical = serializeDeterministicJson(result.data);
  if (!Buffer.from(canonical).equals(Buffer.from(bytes))) {
    throw new AgentIdentityValidationError(`${label} is not in the canonical byte representation`);
  }
  return { value: result.data, bytes, sha256: sha256ExactBytes(bytes) };
}

function exactDigestSidecar(path: string, expectedDigest: string, label: string): void {
  const bytes = readFileSync(exactRegularFile(path, `${label} sidecar`));
  const expected = new TextEncoder().encode(`${expectedDigest}\n`);
  if (!Buffer.from(bytes).equals(Buffer.from(expected))) {
    throw new AgentIdentityValidationError(`${label} sidecar does not contain the exact artifact digest`);
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function exactPathEqual(actual: string, expected: string, label: string): void {
  if (comparablePath(actual) !== comparablePath(expected)) {
    throw new AgentIdentityValidationError(`${label} differs from source-owned exact path authority`);
  }
}

/**
 * Validates Bun's exact file-mode process vectors without reading globals.
 * Production capture supplies the real process/Bun arrays; the pure boundary
 * exists only so each authority drift can be tested independently.
 */
export function validateCp060BunFileModeVectors(input: {
  execArgv: readonly string[];
  processArgv: readonly string[];
  bunArgv: readonly string[];
  nestedRoot: string;
  bunExecutablePath: string;
  expectedScriptArgs: readonly string[];
}): string[] {
  const expectedExecArgv = ['--no-env-file', '--no-install', '--cwd', input.nestedRoot];
  if (
    input.execArgv.length !== expectedExecArgv.length ||
    input.execArgv.some((argument, index) => argument !== expectedExecArgv[index])
  ) {
    throw new AgentIdentityValidationError('current Bun process.execArgv differs from the exact source-owned file-mode runtime vector');
  }
  if (
    input.processArgv.length !== input.bunArgv.length ||
    input.processArgv.some((argument, index) => argument !== input.bunArgv[index])
  ) {
    throw new AgentIdentityValidationError('process.argv and Bun.argv differ from each other');
  }
  if (input.processArgv[0] !== input.bunExecutablePath) {
    throw new AgentIdentityValidationError('current Bun argv[0] differs from the exact pinned Bun executable');
  }
  const expectedEntrypoint = resolve(input.nestedRoot, 'src', 'cli', 'agent-identity-migration.ts');
  if (input.processArgv[1] !== expectedEntrypoint) {
    throw new AgentIdentityValidationError('current Bun argv[1] differs from the exact nested source entrypoint');
  }
  const scriptArgs = input.processArgv.slice(2);
  if (
    scriptArgs.length !== input.expectedScriptArgs.length ||
    scriptArgs.some((argument, index) => argument !== input.expectedScriptArgs[index])
  ) {
    throw new AgentIdentityValidationError(
      'current Bun script argv differs from the exact canonical parsed CP-060 source-authority command vector',
    );
  }
  return scriptArgs;
}

function runCp060ExternalGit(input: {
  gitExecutable: string;
  approvedGitSha256: string;
  repo: string;
  args: readonly string[];
  allowFailure?: boolean;
}): { status: number; stdout: string; stderr: string } {
  const before = sha256ExactFile(input.gitExecutable);
  if (before !== input.approvedGitSha256) {
    throw new AgentIdentityValidationError('exact Git executable differs from externally approved bytes before invocation');
  }
  const env: NodeJS.ProcessEnv = {
    XDG_CONFIG_HOME: CP060_EXPECTED_XDG_CONFIG_HOME,
    SAMS_DEBUG: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'PATH', 'PATHEXT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const result = spawnSync(input.gitExecutable, ['-C', input.repo, ...input.args], {
    cwd: input.repo,
    env,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: CP060_GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    throw new AgentIdentityValidationError('source-owned external-authority Git command could not be started', { cause: result.error });
  }
  if (result.signal !== null) {
    throw new AgentIdentityValidationError('source-owned external-authority Git command terminated unexpectedly');
  }
  if (sha256ExactFile(input.gitExecutable) !== input.approvedGitSha256) {
    throw new AgentIdentityValidationError('exact Git executable differs from externally approved bytes after invocation');
  }
  const status = result.status ?? -1;
  if (status !== 0 && !input.allowFailure) {
    throw new AgentIdentityValidationError(`source-owned Git authority command failed with exit code ${status}`);
  }
  return { status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function gitText(gitExecutable: string, approvedGitSha256: string, repo: string, args: readonly string[]): string {
  return runCp060ExternalGit({ gitExecutable, approvedGitSha256, repo, args }).stdout.trim();
}

function gitPorcelain(gitExecutable: string, approvedGitSha256: string, repo: string): string[] {
  const output = runCp060ExternalGit({
    gitExecutable,
    approvedGitSha256,
    repo,
    args: ['status', '--short', '--untracked-files=all'],
  }).stdout;
  return output.length === 0 ? [] : output.split(/\r?\n/u).filter(Boolean);
}

interface RuntimePackageJson {
  name?: unknown;
  version?: unknown;
  dependencies?: unknown;
  optionalDependencies?: unknown;
}

interface RuntimePackageRecord {
  name: string;
  root: string;
  packageJsonPath: string;
  packageJsonBytes: Uint8Array;
  packageJson: RuntimePackageJson;
}

function runtimeDependencyRecord(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AgentIdentityValidationError(`${label} must be an object when present`);
  }
  const names = Object.keys(value).sort(compareText);
  const result: Record<string, string> = {};
  for (const name of names) {
    const constraint = (value as Record<string, unknown>)[name];
    if (typeof constraint !== 'string' || constraint.length === 0) {
      throw new AgentIdentityValidationError(`${label}.${name} lacks an exact declared constraint`);
    }
    result[name] = constraint;
  }
  return result;
}

function runtimePackageRoot(nestedRoot: string, name: string): string {
  if (!/^(?:@[^/]+\/)?[^/]+$/u.test(name) || name.includes('..')) {
    throw new AgentIdentityValidationError(`unsafe runtime package name: ${name}`);
  }
  return resolve(nestedRoot, 'node_modules', ...name.split('/'));
}

function readRuntimePackage(nestedRoot: string, name: string): RuntimePackageRecord {
  const expectedRoot = runtimePackageRoot(nestedRoot, name);
  const root = exactDirectory(expectedRoot, `${name} package root`);
  exactPathEqual(root, expectedRoot, `${name} package root`);
  const packageJsonPath = exactRegularFile(join(root, 'package.json'), `${name} package.json`);
  const packageJsonBytes = readFileSync(packageJsonPath);
  let packageJson: RuntimePackageJson;
  try {
    packageJson = JSON.parse(Buffer.from(packageJsonBytes).toString('utf8')) as RuntimePackageJson;
  } catch (error) {
    throw new AgentIdentityValidationError(`${name} package.json is not valid JSON`, { cause: error });
  }
  if (packageJson.name !== name || typeof packageJson.version !== 'string' || packageJson.version.length === 0) {
    throw new AgentIdentityValidationError(`${name} package metadata differs from exact name/version authority`);
  }
  return { name, root, packageJsonPath, packageJsonBytes, packageJson };
}

function runtimeTreeAuthority(rootInput: string): z.infer<typeof runtimeTreeSchema> {
  const root = exactDirectory(rootInput, 'runtime package tree root');
  const vector: string[] = [];
  let directoryCount = 0;
  let fileCount = 0;
  let totalFileBytes = 0;
  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const relativePath = relative(root, path).split(sep).join('/');
      if (relativePath.length === 0 || relativePath.startsWith('../') || isAbsolute(relativePath)) {
        throw new AgentIdentityValidationError(`runtime package tree entry escapes root: ${path}`);
      }
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new AgentIdentityValidationError(`runtime package tree contains a link: ${path}`);
      const real = realpathSync.native(path);
      if (!pathIsWithin(root, real) || comparablePath(real) !== comparablePath(path)) {
        throw new AgentIdentityValidationError(`runtime package tree entry differs from exact realpath: ${path}`);
      }
      if (entry.isDirectory() && stat.isDirectory()) {
        directoryCount++;
        vector.push(`D\0${relativePath}`);
        walk(path);
      } else if (entry.isFile() && stat.isFile()) {
        fileCount++;
        totalFileBytes += stat.size;
        vector.push(`F\0${relativePath}\0${stat.size}\0${sha256ExactFile(path)}`);
      } else {
        throw new AgentIdentityValidationError(`runtime package tree contains a non-file/non-directory entry: ${path}`);
      }
    }
  };
  walk(root);
  return runtimeTreeSchema.parse({
    directory_count: directoryCount,
    file_count: fileCount,
    total_file_bytes: totalFileBytes,
    tree_sha256: sha256ExactBytes(serializeDeterministicJson(vector)),
  });
}

function captureSourceOwnedRuntimeManifest(input: {
  nestedRoot: string;
  bunExecutablePath: string;
  bunExecutableSha256: string;
  gitExecutablePath: string;
  gitExecutableSha256: string;
  expectedScriptArgs: readonly string[];
}): Cp060RuntimeManifest {
  const nestedRoot = exactDirectory(input.nestedRoot, 'runtime nested SAMS root');
  exactPathEqual(nestedRoot, CP060_NESTED_SOURCE_ROOT, 'runtime nested SAMS root');
  const bun = exactRegularFile(input.bunExecutablePath, 'approved Bun executable');
  const git = exactRegularFile(input.gitExecutablePath, 'approved Git executable');
  if (sha256ExactFile(bun) !== input.bunExecutableSha256) {
    throw new AgentIdentityValidationError('approved Bun executable hash differs from current bytes');
  }
  if (sha256ExactFile(git) !== input.gitExecutableSha256) {
    throw new AgentIdentityValidationError('approved Git executable hash differs from current bytes');
  }
  exactPathEqual(process.execPath, bun, 'current Bun process executable');
  exactPathEqual(process.cwd(), nestedRoot, 'current runtime cwd');
  if (process.env.XDG_CONFIG_HOME !== CP060_EXPECTED_XDG_CONFIG_HOME) {
    throw new AgentIdentityValidationError('XDG_CONFIG_HOME differs from source-owned CP-060 runtime authority');
  }
  if ((process.env.SAMS_DEBUG ?? '') !== '') {
    throw new AgentIdentityValidationError('SAMS_DEBUG must be empty for CP-060 runtime authority');
  }
  if (typeof Bun === 'undefined') throw new AgentIdentityValidationError('CP-060 runtime authority requires Bun');
  validateCp060BunFileModeVectors({
    execArgv: process.execArgv,
    processArgv: process.argv,
    bunArgv: Bun.argv,
    nestedRoot: CP060_NESTED_SOURCE_ROOT,
    bunExecutablePath: CP060_EXPECTED_BUN_EXECUTABLE_PATH,
    expectedScriptArgs: input.expectedScriptArgs,
  });

  const records = new Map<string, RuntimePackageRecord>();
  const queue: string[] = [...CP060_DIRECT_RUNTIME_PACKAGES];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (records.has(name)) continue;
    const record = readRuntimePackage(nestedRoot, name);
    records.set(name, record);
    const dependencies = Object.keys(runtimeDependencyRecord(record.packageJson.dependencies, `${name}.dependencies`));
    const optional = Object.keys(runtimeDependencyRecord(record.packageJson.optionalDependencies, `${name}.optionalDependencies`))
      .filter(optionalName => existsSync(runtimePackageRoot(nestedRoot, optionalName)));
    queue.push(...dependencies, ...optional);
    queue.sort(compareText);
  }
  const closureNames = [...records.keys()].sort(compareText);
  if (JSON.stringify(closureNames) !== JSON.stringify(CP060_EXPECTED_RUNTIME_PACKAGE_CLOSURE)) {
    throw new AgentIdentityValidationError('current runtime dependency closure differs from source-owned exact closure');
  }
  const workspaceArtifact = (name: 'package.json' | 'bun.lock' | 'bun.lockb' | 'bunfig.toml' | 'bunfig.local.toml') => {
    const path = resolve(nestedRoot, name);
    if (!existsSync(path)) return { name, path, presence: 'absent' as const, realpath: null, size: null, sha256: null };
    const real = exactRegularFile(path, `runtime workspace ${name}`);
    exactPathEqual(real, path, `runtime workspace ${name}`);
    return {
      name,
      path,
      presence: 'present' as const,
      realpath: real,
      size: statSync(real).size,
      sha256: sha256ExactFile(real),
    };
  };
  const dependencyClosure = CP060_EXPECTED_RUNTIME_PACKAGE_CLOSURE.map(name => {
    const record = records.get(name)!;
    return {
      package_name: name,
      package_version: record.packageJson.version as string,
      direct_runtime_import: CP060_DIRECT_RUNTIME_PACKAGES.includes(name as never),
      package_root: record.root,
      package_json_path: record.packageJsonPath,
      package_json_sha256: sha256ExactBytes(record.packageJsonBytes),
      declared_dependencies: runtimeDependencyRecord(record.packageJson.dependencies, `${name}.dependencies`),
      declared_optional_dependencies: runtimeDependencyRecord(record.packageJson.optionalDependencies, `${name}.optionalDependencies`),
      full_tree: runtimeTreeAuthority(record.root),
    };
  });
  const nativePackage = records.get('sqlite-vec-windows-x64')!;
  const nativePath = exactRegularFile(join(nativePackage.root, 'vec0.dll'), 'sqlite-vec native binary');
  const nativeTree = runtimeTreeAuthority(nativePackage.root);
  const captured = Cp060RuntimeManifestSchema.parse({
    format_version: CP060_RUNTIME_MANIFEST_FORMAT_VERSION,
    authority: 'cp-060-runtime-manifest',
    invocation_contract: {
      runtime: 'bun',
      required_runtime_flags: ['--no-env-file', '--no-install', '--cwd'],
      cwd: nestedRoot,
      source_prepare_git_flag: '--git-executable',
    },
    environment: { XDG_CONFIG_HOME: CP060_EXPECTED_XDG_CONFIG_HOME, SAMS_DEBUG: '' },
    bun: {
      executable_path: bun,
      executable_realpath: bun,
      version: Bun.version,
      sha256: input.bunExecutableSha256,
    },
    git: {
      executable_path: git,
      executable_realpath: git,
      sha256: input.gitExecutableSha256,
    },
    nested_workspace: {
      root: nestedRoot,
      artifacts: [
        workspaceArtifact('package.json'), workspaceArtifact('bun.lock'), workspaceArtifact('bun.lockb'),
        workspaceArtifact('bunfig.toml'), workspaceArtifact('bunfig.local.toml'),
      ],
    },
    direct_runtime_packages: [...CP060_DIRECT_RUNTIME_PACKAGES],
    dependency_closure: dependencyClosure,
    sqlite_vec_native_binary: {
      requested_path: nativePath,
      realpath: nativePath,
      sha256: sha256ExactFile(nativePath),
      package_name: 'sqlite-vec-windows-x64',
      package_version: nativePackage.packageJson.version,
      package_tree_sha256: nativeTree.tree_sha256,
    },
  });
  if (
    sha256ExactFile(bun) !== input.bunExecutableSha256 ||
    sha256ExactFile(git) !== input.gitExecutableSha256
  ) {
    throw new AgentIdentityValidationError('approved Bun/Git executable bytes changed during runtime capture');
  }
  return captured;
}

export interface Cp060ExternalAuthorityInput {
  packageManifestPath: string;
  approvedPackageManifestSha256: string;
  approvedPackageCommit: string;
  packageTrustTag: string;
  runtimeManifestPath: string;
  approvedRuntimeManifestSha256: string;
  bunExecutablePath: string;
  approvedBunExecutableSha256: string;
  gitExecutablePath: string;
  approvedGitExecutableSha256: string;
  approvedSemanticPlanSha256: string;
  expectedScriptArgs: readonly string[];
}

export interface Cp060ValidatedExternalAuthority {
  artifact: ExactJsonArtifact<Cp060ExternalAuthorityArtifact>;
  packageAuthority: Cp060PackageAuthority;
}

/**
 * Source-owned validation of every external package/runtime trust anchor. This
 * code does not import package-local validators and invokes only the exact
 * externally hashed Git executable.
 */
export function validateCp060ExternalAuthority(input: Cp060ExternalAuthorityInput): Cp060ValidatedExternalAuthority {
  if (!COMMIT_PATTERN.test(input.approvedPackageCommit)) {
    throw new AgentIdentityValidationError('approved package commit must be a full lowercase Git commit ID');
  }
  for (const [value, label] of [
    [input.approvedPackageManifestSha256, 'approved package-manifest digest'],
    [input.approvedRuntimeManifestSha256, 'approved runtime-manifest digest'],
    [input.approvedBunExecutableSha256, 'approved Bun digest'],
    [input.approvedGitExecutableSha256, 'approved Git digest'],
    [input.approvedSemanticPlanSha256, 'approved semantic-plan digest'],
  ] as const) {
    if (!SHA256_PATTERN.test(value)) throw new AgentIdentityValidationError(`${label} must be lowercase SHA-256`);
  }
  if (!TRUST_TAG_PATTERN.test(input.packageTrustTag)) {
    throw new AgentIdentityValidationError('package trust tag has forbidden characters');
  }
  const expectedManifestPath = resolve(CP060_STATE_MODEL_ROOT, ...CP060_PACKAGE_MANIFEST_RELATIVE_PATH.split('/'));
  const expectedRuntimePath = resolve(CP060_STATE_MODEL_ROOT, ...CP060_RUNTIME_MANIFEST_RELATIVE_PATH.split('/'));
  const manifestPath = exactRegularFile(input.packageManifestPath, 'external package-manifest.json');
  const runtimePath = exactRegularFile(input.runtimeManifestPath, 'external runtime-manifest.json');
  exactPathEqual(manifestPath, expectedManifestPath, 'package-manifest path');
  exactPathEqual(runtimePath, expectedRuntimePath, 'runtime-manifest path');
  const parentRoot = exactDirectory(resolve(dirname(manifestPath), '..', '..', '..', '..'), 'derived parent root');
  exactPathEqual(parentRoot, CP060_STATE_MODEL_ROOT, 'derived parent root');
  const packageRoot = exactDirectory(dirname(manifestPath), 'prepare-package root');
  const nestedRoot = exactDirectory(CP060_NESTED_SOURCE_ROOT, 'nested SAMS source root');
  const deployedRoot = exactDirectory(CP060_DEPLOYED_CONFIG_ROOT, 'deployed config root');
  const bun = exactRegularFile(input.bunExecutablePath, 'externally approved Bun executable');
  const git = exactRegularFile(input.gitExecutablePath, 'externally approved Git executable');
  exactPathEqual(bun, CP060_EXPECTED_BUN_EXECUTABLE_PATH, 'externally approved Bun executable path');
  exactPathEqual(git, CP060_EXPECTED_GIT_EXECUTABLE_PATH, 'externally approved Git executable path');
  if (input.approvedBunExecutableSha256 !== CP060_EXPECTED_BUN_EXECUTABLE_SHA256) {
    throw new AgentIdentityValidationError('externally approved Bun digest differs from source-owned exact authority');
  }
  if (input.approvedGitExecutableSha256 !== CP060_EXPECTED_GIT_EXECUTABLE_SHA256) {
    throw new AgentIdentityValidationError('externally approved Git digest differs from source-owned exact authority');
  }
  if (sha256ExactFile(bun) !== input.approvedBunExecutableSha256) {
    throw new AgentIdentityValidationError('externally approved Bun digest differs from exact executable bytes');
  }
  if (sha256ExactFile(git) !== input.approvedGitExecutableSha256) {
    throw new AgentIdentityValidationError('externally approved Git digest differs from exact executable bytes');
  }

  const manifestBytes = readFileSync(manifestPath);
  const manifest = parseCanonicalArtifact(manifestBytes, Cp060PackageManifestSchema, 'package-manifest.json');
  if (manifest.sha256 !== input.approvedPackageManifestSha256) {
    throw new AgentIdentityValidationError('package-manifest bytes differ from external approved digest');
  }
  exactDigestSidecar(join(packageRoot, 'package-manifest.sha256'), manifest.sha256, 'package-manifest');
  if (manifest.value.package_trust_tag !== input.packageTrustTag) {
    throw new AgentIdentityValidationError('package manifest trust tag differs from external approved tag');
  }
  if (
    JSON.stringify(manifest.value.parent_status_allowlist) !==
    JSON.stringify(CP060_SOURCE_OWNED_PARENT_STATUS_ALLOWLIST)
  ) throw new AgentIdentityValidationError('package manifest parent-status allowlist differs from source authority');
  const expectedExcluded = [
    `${CP060_PACKAGE_RELATIVE_ROOT}/package-manifest.json`,
    `${CP060_PACKAGE_RELATIVE_ROOT}/package-manifest.sha256`,
  ].sort(compareText);
  if (JSON.stringify(manifest.value.excluded_self_paths) !== JSON.stringify(expectedExcluded)) {
    throw new AgentIdentityValidationError('package manifest self-exclusion set differs from source authority');
  }
  const expectedEntries = [
    ...CP060_SOURCE_OWNED_PACKAGE_FILES.map(name => `${CP060_PACKAGE_RELATIVE_ROOT}/${name}`),
    ...CP060_SOURCE_OWNED_SEMANTIC_FILES,
  ].sort(compareText);
  const entryPaths = manifest.value.entries.map(entry => entry.path);
  if (new Set(entryPaths).size !== entryPaths.length || JSON.stringify(entryPaths) !== JSON.stringify(expectedEntries)) {
    throw new AgentIdentityValidationError('package manifest entry set/order differs from source-owned complete set');
  }
  const observedPackageFiles = readdirSync(packageRoot, { withFileTypes: true });
  if (observedPackageFiles.some(entry => !entry.isFile())) {
    throw new AgentIdentityValidationError('prepare-package must contain only the exact flat file set');
  }
  const expectedPackageFiles = [...CP060_SOURCE_OWNED_PACKAGE_FILES, 'package-manifest.json', 'package-manifest.sha256'].sort(compareText);
  if (JSON.stringify(observedPackageFiles.map(entry => entry.name).sort(compareText)) !== JSON.stringify(expectedPackageFiles)) {
    throw new AgentIdentityValidationError('prepare-package flat file set differs from source-owned complete set');
  }

  const runtimeBytes = readFileSync(runtimePath);
  const runtime = parseCanonicalArtifact(runtimeBytes, Cp060RuntimeManifestSchema, 'runtime-manifest.json');
  if (
    runtime.sha256 !== input.approvedRuntimeManifestSha256 ||
    runtime.sha256 !== manifest.value.runtime_authority.manifest_sha256
  ) throw new AgentIdentityValidationError('runtime-manifest differs from external/package authority');
  const runtimeEntry = manifest.value.entries.find(entry => entry.path === CP060_RUNTIME_MANIFEST_RELATIVE_PATH);
  if (!runtimeEntry || runtimeEntry.sha256 !== runtime.sha256 || runtimeEntry.role !== 'operational-package') {
    throw new AgentIdentityValidationError('package manifest does not bind exact runtime-manifest bytes');
  }
  const currentRuntime = captureSourceOwnedRuntimeManifest({
    nestedRoot,
    bunExecutablePath: bun,
    bunExecutableSha256: input.approvedBunExecutableSha256,
    gitExecutablePath: git,
    gitExecutableSha256: input.approvedGitExecutableSha256,
    expectedScriptArgs: input.expectedScriptArgs,
  });
  if (!Buffer.from(serializeDeterministicJson(currentRuntime)).equals(Buffer.from(runtimeBytes))) {
    throw new AgentIdentityValidationError('current source-validated runtime differs from runtime-manifest.json');
  }

  const parentHead = gitText(git, input.approvedGitExecutableSha256, parentRoot, ['rev-parse', 'HEAD']);
  if (parentHead !== input.approvedPackageCommit) {
    throw new AgentIdentityValidationError('parent HEAD differs from externally approved package commit');
  }
  const tagType = runCp060ExternalGit({
    gitExecutable: git,
    approvedGitSha256: input.approvedGitExecutableSha256,
    repo: parentRoot,
    args: ['cat-file', '-t', `refs/tags/${input.packageTrustTag}`],
    allowFailure: true,
  });
  if (tagType.status !== 0 || tagType.stdout.trim() !== 'tag') {
    throw new AgentIdentityValidationError('externally approved package trust tag is absent or not annotated');
  }
  if (gitText(git, input.approvedGitExecutableSha256, parentRoot, ['rev-parse', `refs/tags/${input.packageTrustTag}^{commit}`]) !== parentHead) {
    throw new AgentIdentityValidationError('annotated package trust tag target differs from approved parent commit');
  }
  if (gitText(git, input.approvedGitExecutableSha256, parentRoot, ['rev-parse', `refs/tags/${CP060_SPEC_TAG}^{commit}`]) !== CP060_SPEC_COMMIT) {
    throw new AgentIdentityValidationError('spec-v0.21.60 no longer resolves to the exact source-owned commit');
  }
  if (runCp060ExternalGit({
    gitExecutable: git,
    approvedGitSha256: input.approvedGitExecutableSha256,
    repo: parentRoot,
    args: ['merge-base', '--is-ancestor', CP060_SPEC_COMMIT, parentHead],
    allowFailure: true,
  }).status !== 0) throw new AgentIdentityValidationError('exact SPEC commit is not an ancestor of approved package commit');

  for (const entry of manifest.value.entries) {
    const expectedRole = entry.path.startsWith(`${CP060_PACKAGE_RELATIVE_ROOT}/`)
      ? 'operational-package'
      : 'semantic-authority';
    if (entry.role !== expectedRole) throw new AgentIdentityValidationError(`package manifest role mismatch: ${entry.path}`);
    const fullPath = exactRegularFile(resolve(parentRoot, ...entry.path.split('/')), `package manifest entry ${entry.path}`);
    if (!pathIsWithin(parentRoot, fullPath) || sha256ExactFile(fullPath) !== entry.sha256) {
      throw new AgentIdentityValidationError(`package manifest worktree digest mismatch: ${entry.path}`);
    }
  }
  const trackedPaths = [...entryPaths, ...expectedExcluded];
  for (const relativePath of trackedPaths) {
    const fullPath = exactRegularFile(resolve(parentRoot, ...relativePath.split('/')), `tracked authority ${relativePath}`);
    const tracked = runCp060ExternalGit({
      gitExecutable: git,
      approvedGitSha256: input.approvedGitExecutableSha256,
      repo: parentRoot,
      args: ['cat-file', '-e', `HEAD:${relativePath}`],
      allowFailure: true,
    });
    if (tracked.status !== 0) throw new AgentIdentityValidationError(`authority file is not tracked at approved parent commit: ${relativePath}`);
    const headBlob = gitText(git, input.approvedGitExecutableSha256, parentRoot, ['rev-parse', `HEAD:${relativePath}`]);
    const worktreeBlob = gitText(git, input.approvedGitExecutableSha256, parentRoot, ['hash-object', '--no-filters', '--', fullPath]);
    if (headBlob !== worktreeBlob) throw new AgentIdentityValidationError(`tracked Git blob differs from worktree bytes: ${relativePath}`);
  }
  const semanticEntry = manifest.value.entries.find(entry => entry.path.endsWith('/semantic-plan.json'));
  if (!semanticEntry || semanticEntry.sha256 !== input.approvedSemanticPlanSha256) {
    throw new AgentIdentityValidationError('active semantic-plan bytes differ from external source authority');
  }
  const semanticSidecarPath = resolve(parentRoot, ...CP060_SOURCE_OWNED_SEMANTIC_FILES.find(path => path.endsWith('/semantic-plan.sha256'))!.split('/'));
  exactDigestSidecar(semanticSidecarPath, input.approvedSemanticPlanSha256, 'active semantic-plan');

  exactPathEqual(manifest.value.nested_git_authority.root, nestedRoot, 'manifest nested source root');
  exactPathEqual(manifest.value.deployed_git_authority.root, deployedRoot, 'manifest deployed config root');
  const nestedHead = gitText(git, input.approvedGitExecutableSha256, nestedRoot, ['rev-parse', 'HEAD']);
  const deployedHead = gitText(git, input.approvedGitExecutableSha256, deployedRoot, ['rev-parse', 'HEAD']);
  if (nestedHead !== manifest.value.nested_git_authority.commit) {
    throw new AgentIdentityValidationError('nested SAMS HEAD differs from package-manifest authority');
  }
  if (deployedHead !== CP060_EXPECTED_DEPLOYED_REVISION || deployedHead !== manifest.value.deployed_git_authority.commit) {
    throw new AgentIdentityValidationError('deployed config HEAD differs from source/package authority');
  }
  if (gitPorcelain(git, input.approvedGitExecutableSha256, nestedRoot).length !== 0) {
    throw new AgentIdentityValidationError('nested SAMS source repository is not clean');
  }
  if (gitPorcelain(git, input.approvedGitExecutableSha256, deployedRoot).length !== 0) {
    throw new AgentIdentityValidationError('deployed config repository is not clean');
  }
  const allowedParent = new Set<string>(CP060_SOURCE_OWNED_PARENT_STATUS_ALLOWLIST);
  const forbiddenParent = gitPorcelain(git, input.approvedGitExecutableSha256, parentRoot).filter(entry => !allowedParent.has(entry));
  if (forbiddenParent.length > 0) {
    throw new AgentIdentityValidationError(`parent worktree contains forbidden authority drift: ${forbiddenParent.join('; ')}`);
  }

  const artifactValue = Cp060ExternalAuthorityArtifactSchema.parse({
    format_version: CP060_EXTERNAL_AUTHORITY_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    artifact_type: 'external-authority',
    parent_root: parentRoot,
    approved_package_commit: parentHead,
    package_manifest_path: manifestPath,
    package_manifest_sha256: manifest.sha256,
    package_trust_tag: input.packageTrustTag,
    spec_tag: CP060_SPEC_TAG,
    spec_commit: CP060_SPEC_COMMIT,
    nested_source_root: nestedRoot,
    nested_source_commit: nestedHead,
    deployed_config_root: deployedRoot,
    deployed_config_commit: deployedHead,
    runtime_manifest_path: runtimePath,
    runtime_manifest_sha256: runtime.sha256,
    bun_executable_path: bun,
    bun_executable_sha256: input.approvedBunExecutableSha256,
    git_executable_path: git,
    git_executable_sha256: input.approvedGitExecutableSha256,
    xdg_config_home: CP060_EXPECTED_XDG_CONFIG_HOME,
    sams_debug: '',
    runtime_flags_verified: true,
    package_files_verified: true,
    tracked_blob_equality_verified: true,
    repository_cleanliness_verified: true,
  });
  const artifact = finalizeCp060CanonicalArtifact(artifactValue, Cp060ExternalAuthorityArtifactSchema);
  const packageAuthority = Cp060PackageAuthoritySchema.parse({
    approved_package_commit: parentHead,
    package_manifest_path: manifestPath,
    package_manifest_sha256: manifest.sha256,
    package_trust_tag: input.packageTrustTag,
    runtime_manifest_path: runtimePath,
    runtime_manifest_sha256: runtime.sha256,
    bun_executable_path: bun,
    bun_executable_sha256: input.approvedBunExecutableSha256,
    git_executable_path: git,
    git_executable_sha256: input.approvedGitExecutableSha256,
    nested_source_root: nestedRoot,
    nested_source_commit: nestedHead,
    deployed_config_root: deployedRoot,
    deployed_config_commit: deployedHead,
    external_authority_sha256: artifact.sha256,
  });
  return { artifact, packageAuthority };
}

export function finalizeCp060CanonicalArtifact<T>(
  value: T,
  schema: z.ZodType<T>,
): ExactJsonArtifact<T> {
  const parsed = schema.parse(value);
  const bytes = serializeDeterministicJson(parsed);
  return { value: parsed, bytes, sha256: sha256ExactBytes(bytes) };
}

export function writeCp060CanonicalArtifactWithSidecar<T>(input: {
  path: string;
  sidecarPath: string;
  value: T;
  schema: z.ZodType<T>;
  /** Fault-injection hook used only by source tests after durable sidecar publication. */
  afterSidecarWriteForTest?: () => void;
}): ExactJsonArtifact<T> {
  const artifact = finalizeCp060CanonicalArtifact(input.value, input.schema);
  if (existsSync(input.path) || existsSync(input.sidecarPath)) {
    throw new AgentIdentityValidationError('refusing to replace or repair an existing CP-060 artifact pair');
  }
  // Create-only two-phase publication: the corroborative sidecar is durable
  // first; canonical JSON is the final commit marker. This is not an atomic
  // pair, and interruption after phase one permanently consumes the path.
  writeExactArtifactAtomically(input.sidecarPath, new TextEncoder().encode(`${artifact.sha256}\n`));
  input.afterSidecarWriteForTest?.();
  writeExactArtifactAtomically(input.path, artifact.bytes);
  return artifact;
}

export function readCp060CanonicalArtifactWithSidecar<T>(input: {
  path: string;
  sidecarPath: string;
  schema: z.ZodType<T>;
  label: string;
  approvedSha256?: string;
}): ExactJsonArtifact<T> {
  const bytes = readFileSync(exactRegularFile(input.path, input.label));
  const artifact = parseCanonicalArtifact(bytes, input.schema, input.label);
  if (input.approvedSha256 !== undefined && (
    !SHA256_PATTERN.test(input.approvedSha256) || artifact.sha256 !== input.approvedSha256
  )) {
    throw new AgentIdentityValidationError(`${input.label} differs from the externally approved digest`);
  }
  exactDigestSidecar(input.sidecarPath, artifact.sha256, input.label);
  return artifact;
}

export function parsePreparedReviewArtifact(bytes: Uint8Array): ExactJsonArtifact<PreparedReviewArtifact> {
  return parseCanonicalArtifact(bytes, PreparedReviewArtifactSchema, 'prepared-review.json');
}

export function parseCp060ExternalAuthorityArtifact(bytes: Uint8Array): ExactJsonArtifact<Cp060ExternalAuthorityArtifact> {
  return parseCanonicalArtifact(bytes, Cp060ExternalAuthorityArtifactSchema, 'external-authority.json');
}

export function parseOperatorProductionAuthorization(bytes: Uint8Array): ExactJsonArtifact<OperatorProductionAuthorization> {
  return parseCanonicalArtifact(bytes, OperatorProductionAuthorizationSchema, 'operator-production-authorization.json');
}

export function cp060ProductionChallengeBindingSha256(input: {
  executionId: string;
  runDir: string;
  structuredPlanSha256: string;
  semanticPlanSha256: string;
  preparedReviewSha256: string;
  operatorInvocationSha256: string;
  packageAuthority: Cp060PackageAuthority;
  nonceSha256: string;
}): string {
  const binding = productionChallengeBindingSchema.parse({
    format_version: 1,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    purpose: 'cp060-production-operator-presence',
    execution_id: input.executionId,
    run_dir: input.runDir,
    structured_plan_sha256: input.structuredPlanSha256,
    semantic_plan_sha256: input.semanticPlanSha256,
    prepared_review_sha256: input.preparedReviewSha256,
    operator_invocation_sha256: input.operatorInvocationSha256,
    package_authority: input.packageAuthority,
    nonce_sha256: input.nonceSha256,
  });
  return sha256ExactBytes(serializeDeterministicJson(binding));
}

export function parseProductionAttemptMarker(bytes: Uint8Array): ExactJsonArtifact<ProductionAttemptMarker> {
  return parseCanonicalArtifact(bytes, ProductionAttemptMarkerSchema, 'production-attempt.json');
}

export function parseLivePrestateEvidence(bytes: Uint8Array): ExactJsonArtifact<LivePrestateEvidence> {
  return parseCanonicalArtifact(bytes, LivePrestateEvidenceSchema, 'live-prestate.json');
}

export function parseProductionStageEvidence(bytes: Uint8Array): ExactJsonArtifact<ProductionStageEvidence> {
  return parseCanonicalArtifact(bytes, ProductionStageEvidenceSchema, 'production-stage.json');
}

export function parsePrepareFailureArtifact(bytes: Uint8Array): ExactJsonArtifact<PrepareFailureArtifact> {
  return parseCanonicalArtifact(bytes, PrepareFailureArtifactSchema, 'prepare-failure.json');
}

/**
 * Compile review evidence from immutable run artifacts and externally supplied
 * package authority. This function does not approve or write either value.
 */
export function compileCp060PreparedReviewArtifact(input: {
  runDir: string;
  reviewedAt: string;
  packageAuthority: Cp060PackageAuthority;
}): ExactJsonArtifact<PreparedReviewArtifact> {
  const runDir = exactDirectory(input.runDir, 'prepared-review run directory');
  const read = (relativePath: string, label: string): Uint8Array =>
    readFileSync(exactRegularFile(join(runDir, relativePath), label));
  const plan = parseStructuredPlan(read('plan.json', 'plan.json'));
  const runner = parseRunnerSourceManifest(read('runner-source.json', 'runner-source.json'));
  const externalAuthority = parseCp060ExternalAuthorityArtifact(read('external-authority.json', 'external-authority.json'));
  if (runner.value.external_authority_sha256 !== externalAuthority.sha256) {
    throw new AgentIdentityValidationError('runner-source does not bind external-authority.json');
  }
  const semanticPlanSha256 = sha256ExactBytes(read('semantic-plan.json', 'semantic-plan.json'));
  exactDigestSidecar(join(runDir, 'plan.sha256'), plan.sha256, 'plan');
  exactDigestSidecar(join(runDir, 'semantic-plan.sha256'), semanticPlanSha256, 'semantic-plan');
  const value = PreparedReviewArtifactSchema.parse({
    format_version: CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    artifact_type: 'prepared-review',
    status: 'PASS',
    reviewed_at: input.reviewedAt,
    run_dir: runDir,
    project_order: cp060PlanProjectOrder(plan.value),
    artifacts: {
      external_authority_sha256: externalAuthority.sha256,
      targets_sha256: sha256ExactBytes(read('targets.json', 'targets.json')),
      snapshots_sha256: sha256ExactBytes(read('snapshots.json', 'snapshots.json')),
      semantic_plan_sha256: semanticPlanSha256,
      semantic_plan_markdown_sha256: sha256ExactBytes(read('semantic-plan.md', 'semantic-plan.md')),
      semantic_execution_input_sha256: sha256ExactBytes(read('semantic-execution-input.json', 'semantic-execution-input.json')),
      runner_source_sha256: runner.sha256,
      frozen_markdown_baseline_sha256: sha256ExactBytes(read('frozen-markdown-baseline.json', 'frozen-markdown-baseline.json')),
      documentary_contract_sha256: sha256ExactBytes(read('documentary-contract.json', 'documentary-contract.json')),
      rehearsal_report_sha256: sha256ExactBytes(read(join('rehearsal', 'rehearsal-report.json'), 'rehearsal-report.json')),
      structured_plan_sha256: plan.sha256,
    },
    producer: {
      runner_source_sha256: runner.sha256,
      git_revision: runner.value.git_revision,
      git_tree_id: runner.value.git_tree_id,
      git_executable_path: runner.value.git_executable_path,
      git_executable_sha256: runner.value.git_executable_sha256,
    },
    package_authority: Cp060PackageAuthoritySchema.parse(input.packageAuthority),
  });
  if (value.package_authority.external_authority_sha256 !== externalAuthority.sha256) {
    throw new AgentIdentityValidationError('prepared-review package authority does not bind external-authority.json');
  }
  return finalizeCp060CanonicalArtifact(value, PreparedReviewArtifactSchema);
}

export function readAndValidateCp060ProductionAuthorization(input: {
  runDir: string;
  sourceCreatedAuthorizationSha256: string;
  structuredPlanSha256: string;
  semanticPlanSha256: string;
  preparedReviewSha256: string;
  operatorInvocationSha256: string;
  executionId: string;
  packageAuthority: Cp060PackageAuthority;
}): ExactJsonArtifact<OperatorProductionAuthorization> {
  const runDir = exactDirectory(input.runDir, 'production authorization run directory');
  const expectedPath = join(runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization);
  const authorization = readCp060CanonicalArtifactWithSidecar({
    path: expectedPath,
    sidecarPath: join(runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorizationSidecar),
    schema: OperatorProductionAuthorizationSchema,
    label: 'operator-production-authorization.json',
    approvedSha256: input.sourceCreatedAuthorizationSha256,
  });
  if (
    comparablePath(authorization.value.run_dir) !== comparablePath(runDir) ||
    authorization.value.execution_id !== input.executionId ||
    authorization.value.structured_plan_sha256 !== input.structuredPlanSha256 ||
    authorization.value.semantic_plan_sha256 !== input.semanticPlanSha256 ||
    authorization.value.prepared_review_sha256 !== input.preparedReviewSha256 ||
    authorization.value.operator_invocation_sha256 !== input.operatorInvocationSha256
  ) throw new AgentIdentityValidationError('source-created production authorization differs from exact run/challenge authority');
  assertCp060PackageAuthorityEqual(authorization.value.package_authority, input.packageAuthority, 'operator authorization');

  const bindingSha256 = cp060ProductionChallengeBindingSha256({
    executionId: authorization.value.execution_id,
    runDir,
    structuredPlanSha256: input.structuredPlanSha256,
    semanticPlanSha256: input.semanticPlanSha256,
    preparedReviewSha256: input.preparedReviewSha256,
    operatorInvocationSha256: input.operatorInvocationSha256,
    packageAuthority: input.packageAuthority,
    nonceSha256: authorization.value.challenge_evidence.nonce_sha256,
  });
  if (authorization.value.challenge_evidence.binding_sha256 !== bindingSha256) {
    throw new AgentIdentityValidationError('source-created production authorization challenge binding is inconsistent');
  }

  const invocation = readCp060CanonicalArtifactWithSidecar({
    path: join(runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocation),
    sidecarPath: join(runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocationSidecar),
    schema: OperatorProductionInvocationSchema,
    label: 'operator-production-invocation.json',
    approvedSha256: input.operatorInvocationSha256,
  });
  if (
    comparablePath(invocation.value.run_dir) !== comparablePath(runDir) ||
    invocation.value.execution_id !== input.executionId ||
    invocation.value.structured_plan_sha256 !== input.structuredPlanSha256 ||
    invocation.value.semantic_plan_sha256 !== input.semanticPlanSha256 ||
    invocation.value.prepared_review_sha256 !== input.preparedReviewSha256
  ) throw new AgentIdentityValidationError('source-created invocation marker differs from authorization evidence');
  if (Date.parse(authorization.value.authorized_at_cst) < Date.parse(invocation.value.created_at_cst)) {
    throw new AgentIdentityValidationError('operator production authorization predates the non-authorizing invocation marker');
  }
  assertCp060PackageAuthorityEqual(invocation.value.package_authority, input.packageAuthority, 'operator invocation');
  return authorization;
}

export function cp060PlanProjectOrder(plan: StructuredPlan): ApprovedAgentIdentityProject[] {
  return plan.projects.map(project => project.project_name as ApprovedAgentIdentityProject);
}

/**
 * Direct structured/semantic/rollback paths are fixture-only. The production
 * stage either binds the fixed live cohort or proves a wholly disjoint fixture.
 */
export function assertCp060ProductionOrFixtureAuthority(input: {
  plan: StructuredPlan;
  targets: TargetsManifest;
  runDir: string;
  fixtureTestOnly: boolean;
}): void {
  const runDir = exactDirectory(input.runDir, 'CP-060 run directory');
  const planByName = new Map(input.plan.projects.map(project => [project.project_name, project]));
  const targetByName = new Map(input.targets.projects.map(project => [project.project_name, project]));

  if (!input.fixtureTestOnly) {
    for (const projectName of APPROVED_AGENT_IDENTITY_PROJECTS) {
      const expectedRoot = CP060_PRODUCTION_PROJECT_ROOTS[projectName];
      const expectedDb = join(expectedRoot, '.state', 'sams.db');
      const project = planByName.get(projectName)!;
      const target = targetByName.get(projectName)!;
      if (
        comparablePath(project.project_root) !== comparablePath(expectedRoot) ||
        comparablePath(target.project_root) !== comparablePath(expectedRoot) ||
        comparablePath(project.db_path) !== comparablePath(expectedDb) ||
        comparablePath(target.db_path) !== comparablePath(expectedDb)
      ) {
        throw new AgentIdentityValidationError(`${projectName}: production stage is not bound to the exact approved root/database`);
      }
    }
    if (
      comparablePath(input.targets.federation_db_path) !== comparablePath(CP060_PRODUCTION_FEDERATION_DB_PATH) ||
      comparablePath(input.plan.federation_snapshot.source_path) !== comparablePath(CP060_PRODUCTION_FEDERATION_DB_PATH)
    ) {
      throw new AgentIdentityValidationError('production stage is not bound to the exact approved federation database');
    }
    for (const root of Object.values(CP060_PRODUCTION_PROJECT_ROOTS)) {
      if (pathIsWithin(root, runDir)) {
        throw new AgentIdentityValidationError('production run directory must remain outside every approved project root');
      }
    }
    return;
  }

  const fixedRoots = Object.values(CP060_PRODUCTION_PROJECT_ROOTS);
  for (const fixedRoot of fixedRoots) {
    if (pathsOverlap(runDir, fixedRoot)) {
      throw new AgentIdentityValidationError('fixture run directory overlaps an approved production root');
    }
  }
  const fixtureProjects: Array<{
    projectName: ApprovedAgentIdentityProject;
    root: string;
  }> = [];
  for (const projectName of APPROVED_AGENT_IDENTITY_PROJECTS) {
    const project = planByName.get(projectName)!;
    const target = targetByName.get(projectName)!;
    for (const fixedRoot of fixedRoots) {
      if (
        pathsOverlap(project.project_root, fixedRoot) ||
        pathIsWithin(fixedRoot, project.db_path) ||
        pathsOverlap(target.project_root, fixedRoot) ||
        pathIsWithin(fixedRoot, target.db_path)
      ) {
        throw new AgentIdentityValidationError(`${projectName}: fixture authority overlaps an approved production root`);
      }
    }
    const root = exactDirectory(project.project_root, `${projectName} fixture project root`);
    const db = exactSingleLinkRegularFile(project.db_path, `${projectName} fixture database`);
    if (
      comparablePath(target.project_root) !== comparablePath(root) ||
      comparablePath(target.db_path) !== comparablePath(db) ||
      !pathIsWithin(root, db)
    ) {
      throw new AgentIdentityValidationError(`${projectName}: fixture target/plan path authority mismatch`);
    }
    fixtureProjects.push({ projectName, root });
  }

  for (let left = 0; left < fixtureProjects.length; left++) {
    const project = fixtureProjects[left]!;
    if (pathsOverlap(runDir, project.root)) {
      throw new AgentIdentityValidationError(`${project.projectName}: fixture run directory overlaps a fixture project root`);
    }
    for (let right = left + 1; right < fixtureProjects.length; right++) {
      const other = fixtureProjects[right]!;
      if (pathsOverlap(project.root, other.root)) {
        throw new AgentIdentityValidationError(
          `${project.projectName}/${other.projectName}: fixture project roots overlap`,
        );
      }
    }
  }

  for (const fixedRoot of fixedRoots) {
    if (
      pathIsWithin(fixedRoot, input.targets.federation_db_path) ||
      pathIsWithin(fixedRoot, input.plan.federation_snapshot.source_path)
    ) {
      throw new AgentIdentityValidationError('fixture federation authority reaches an approved production root');
    }
  }
  const federation = exactSingleLinkRegularFile(input.targets.federation_db_path, 'fixture federation database');
  if (comparablePath(federation) !== comparablePath(input.plan.federation_snapshot.source_path)) {
    throw new AgentIdentityValidationError('fixture federation target/plan path authority mismatch');
  }
  if (
    pathIsWithin(runDir, federation) ||
    fixtureProjects.some(project => pathIsWithin(project.root, federation))
  ) {
    throw new AgentIdentityValidationError('fixture federation database overlaps the run directory or a fixture project root');
  }
}

export function assertCp060FixtureOnlyAuthority(input: {
  plan: StructuredPlan;
  targets: TargetsManifest;
  runDir: string;
}): void {
  assertCp060ProductionOrFixtureAuthority({ ...input, fixtureTestOnly: true });
}

/** Revalidate bound source bytes without invoking Git or consulting ambient PATH. */
export function assertCp060BoundRunnerFiles(manifestInput: RunnerSourceManifest): void {
  const manifest = RunnerSourceManifestSchema.parse(manifestInput);
  const sourceRoot = exactDirectory(manifest.source_root, 'runner source root');
  const git = exactRegularFile(manifest.git_executable_path, 'bound Git executable');
  if (sha256ExactFile(git) !== manifest.git_executable_sha256) {
    throw new AgentIdentityValidationError('bound Git executable digest changed');
  }
  for (const file of manifest.files) {
    const expected = resolve(sourceRoot, file.path);
    const actual = exactRegularFile(expected, `runner source file ${file.path}`);
    if (!pathIsWithin(sourceRoot, actual) || comparablePath(actual) !== comparablePath(expected)) {
      throw new AgentIdentityValidationError(`runner source file escapes bound source root: ${file.path}`);
    }
    if (sha256ExactFile(actual) !== file.sha256) {
      throw new AgentIdentityValidationError(`runner source file digest changed: ${file.path}`);
    }
  }
}

export function capturePrepareCompletedArtifacts(runDirInput: string): PrepareFailureArtifact['completed_artifacts'] {
  const runDir = exactDirectory(runDirInput, 'failed prepare run directory');
  const excluded = new Set<string>([
    CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailure,
    CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailureSidecar,
  ]);
  const completed: PrepareFailureArtifact['completed_artifacts'] = [];
  const visit = (directory: string): void => {
    let entries: Array<import('node:fs').Dirent<string>>;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const relativePath = relative(runDir, path).replaceAll('\\', '/');
      if (excluded.has(relativePath) || /(?:^|\/)[^/]+\.tmp-\d+-[0-9a-f-]+$/iu.test(relativePath)) continue;
      try {
        const exact = exactRegularFile(path, `completed prepare artifact ${relativePath}`);
        completed.push({
          relative_path: relativePath,
          size_bytes: statSync(exact).size,
          sha256: sha256ExactFile(exact),
        });
      } catch {
        // A partial/unreadable artifact is not represented as completed evidence.
      }
    }
  };
  visit(runDir);
  return completed.sort((a, b) => a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0);
}

export function assertCp060PackageAuthorityEqual(
  actual: Cp060PackageAuthority,
  expected: Cp060PackageAuthority,
  label: string,
): void {
  const a = Cp060PackageAuthoritySchema.parse(actual);
  const e = Cp060PackageAuthoritySchema.parse(expected);
  if (JSON.stringify(a) !== JSON.stringify(e)) {
    throw new AgentIdentityValidationError(`${label} package authority differs from external command authority`);
  }
}

export function assertCp060StableIdentity(path: string, expected: { dev: string; ino: string }, label: string): void {
  if (JSON.stringify(captureCp060StableFileIdentity(path)) !== JSON.stringify(expected)) {
    throw new AgentIdentityValidationError(`${label} stable file identity changed`);
  }
}
