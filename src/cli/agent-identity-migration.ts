/**
 * CP-060 legacy agent identity migration implementation.
 *
 * Production completed under Rev12. Every executable CLI route is permanently
 * retired before argument parsing, database access, or artifact creation. The
 * retained implementation is reachable only through the explicit module-level
 * internal-test callback used by disposable regression fixtures.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_REPRESENTATIVE,
  AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION,
  AGENT_IDENTITY_VERIFY_FORMAT_VERSION,
  RehearsalReportSchema,
  SnapshotsManifestSchema,
  AgentIdentityConflictError,
  AgentIdentityValidationError,
  historicalCp060Contract,
  Cp060HistoricalContractError,
  applyProjectIdentity,
  buildStructuredPlan,
  captureCp060LogicalInventory,
  captureCp060StableFileIdentity,
  captureFrozenMarkdownBaseline,
  captureRunnerSourceManifest,
  classifyProjectState,
  compileCp060DocumentaryContractManifest,
  cp060ExecutingSourceRoot,
  compileSemanticExecutionInput,
  parseRehearsalReport,
  parseDocumentaryContractManifest,
  parseRunnerSourceManifest,
  parseSemanticPlan,
  parseSemanticExecutionInput,
  parseSnapshotsManifest,
  parseStructuredPlan,
  parseTargetsManifest,
  parseFrozenMarkdownBaseline,
  preflightSemanticPlanDatabases,
  readProtectedSessionAgentPreimages,
  renderSemanticPlanMarkdown,
  rollbackProjectIdentity,
  runRepresentativeRehearsal,
  serializeDeterministicJson,
  serializeFrozenMarkdownBaseline,
  sha256ExactBytes,
  sha256ExactFile,
  verifySemanticDatabase,
  validateSemanticPlanAgainstTargets,
  verifyCp060Full,
  verifyFrozenMarkdownBaseline,
  verifyFullStructuredProject,
  verifyStructuredProject,
  writeExactArtifactAtomically,
  type RehearsalReport,
  type ApprovedAgentIdentityProject,
  type ExactJsonArtifact,
  type SnapshotsManifest,
  type StructuredVerificationResult,
} from '../migration/agent-identity.js';
import {
  CP060_PRODUCTION_ARTIFACT_PATHS,
  CP060_PRODUCTION_PROJECT_ROOTS,
  CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
  CP060_PRODUCTION_RESPONSE_PREFIX,
  CP060_EXPECTED_BUN_EXECUTABLE_PATH,
  CP060_EXPECTED_GIT_EXECUTABLE_PATH,
  CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
  Cp060PackageAuthoritySchema,
  Cp060ExternalAuthorityArtifactSchema,
  LivePrestateEvidenceSchema,
  OperatorProductionInvocationSchema,
  OperatorProductionAuthorizationSchema,
  PrepareFailureArtifactSchema,
  PreparedReviewArtifactSchema,
  ProductionFullEvidenceSchema,
  ProductionAttemptMarkerSchema,
  ProductionStageEvidenceSchema,
  assertCp060BoundRunnerFiles,
  assertCp060FixtureOnlyAuthority,
  assertCp060PackageAuthorityEqual,
  assertCp060ProductionOrFixtureAuthority,
  assertCp060StableIdentity,
  capturePrepareCompletedArtifacts,
  cp060ProductionChallengeBindingSha256,
  cp060PlanProjectOrder,
  parseCp060ExternalAuthorityArtifact,
  readCp060CanonicalArtifactWithSidecar,
  readAndValidateCp060ProductionAuthorization,
  validateCp060ExternalAuthority,
  writeCp060CanonicalArtifactWithSidecar,
  type Cp060PackageAuthority,
  type Cp060ValidatedExternalAuthority,
  type LivePrestateEvidence,
  type OperatorProductionInvocation,
  type OperatorProductionAuthorization,
  type PrepareFailureStage,
  type PreparedReviewArtifact,
  type ProductionAttemptMarker,
  type ProductionStageEvidence,
} from '../migration/agent-identity-production.js';
import {
  cp060ProductionConsoleAfterAuthorityGate,
  emitCp060FixtureProductionEvent,
} from './internal/agent-identity-production-console.js';
import {
  closeExactSnapshotConnection,
  createExactSnapshot,
  openExistingDatabaseReadOnlyForVerification,
  validateExistingRegularFileRealpath,
} from '../migration/exact-snapshot.js';

type PrepareCommand = {
  command: 'prepare';
  targets: string;
  semanticPlan: string;
  approvedSemanticPlanSha256: string;
  runDir: string;
  gitExecutable: string;
  approvedGitExecutableSha256: string;
  bunExecutable: string;
  approvedBunExecutableSha256: string;
  packageManifest: string;
  approvedPackageManifestSha256: string;
  approvedPackageCommit: string;
  packageTrustTag: string;
  runtimeManifest: string;
  approvedRuntimeManifestSha256: string;
};
type ApplyCommand = {
  command: 'apply';
  plan: string;
  approvedPlanSha256: string;
  stage: 'structured' | 'semantic' | 'production';
  project?: string;
  semanticPlan?: string;
  approvedSemanticPlanSha256?: string;
  fixtureTestOnly: boolean;
  preparedReview?: string;
  approvedPreparedReviewSha256?: string;
  approvedPackageCommit?: string;
  approvedPackageManifestSha256?: string;
  packageTrustTag?: string;
  gitExecutable?: string;
  approvedGitExecutableSha256?: string;
  bunExecutable?: string;
  approvedBunExecutableSha256?: string;
  packageManifest?: string;
  runtimeManifest?: string;
  approvedRuntimeManifestSha256?: string;
  live: true;
};
type VerifyCommand = {
  command: 'verify';
  plan: string;
  approvedPlanSha256: string;
  stage: 'structured' | 'semantic' | 'full';
  semanticPlan?: string;
  approvedSemanticPlanSha256?: string;
};
type RollbackCommand = {
  command: 'rollback';
  plan: string;
  approvedPlanSha256: string;
  project: string;
  fixtureTestOnly: true;
  live: true;
};

export type AgentIdentityCliCommand = PrepareCommand | ApplyCommand | VerifyCommand | RollbackCommand;

export interface AgentIdentityCliResult {
  command: AgentIdentityCliCommand['command'];
  /** HISTORICAL_CONTRACT (CP-stm-091 C7.6): a pre-v3 run, verifiable only at its recorded revision; neither PASS nor FAIL. */
  status: 'PASS' | 'HISTORICAL_CONTRACT';
  details: unknown;
}

export interface AgentIdentityCliInternalOptions {
  /** Test/prepare-only candidate source authority; never accepted by apply. */
  allowCandidateSourceForPrepare?: boolean;
  /** Disposable-test-only deployed config root; no public CLI flag exists. */
  documentaryDeployedConfigRootForPrepare?: string;
  /** Disposable-fixture-only probe invoked immediately before each production guard. */
  beforeProductionGuardForTest?: (action: string) => void | Promise<void>;
  /** Test-only immutable substitute; rejected by approved-root production. */
  externalAuthorityForTest?: Cp060ValidatedExternalAuthority;
}

export const CP060_CLI_RETIRED_MESSAGE =
  'CP-060 Rev12 is complete and APPLIED; Rev11/Rev12 execution authority is consumed. ' +
  'DO NOT rerun or roll back CP-060. Retained CLI code and artifacts are evidence and disposable-test support only.';

const HASH_RE = /^[a-f0-9]{64}$/u;
const ZERO_HASH = '0'.repeat(64);

function requireHash(value: string, flag: string): string {
  if (!HASH_RE.test(value)) throw new AgentIdentityValidationError(`${flag} must be a lowercase SHA-256 digest`);
  return value;
}

function parseFlags(tokens: string[], booleanFlags: ReadonlySet<string>): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token.startsWith('--')) throw new AgentIdentityValidationError(`Unexpected positional argument: ${token}`);
    if (flags.has(token)) throw new AgentIdentityValidationError(`Duplicate flag: ${token}`);
    if (booleanFlags.has(token)) {
      flags.set(token, true);
      continue;
    }
    const value = tokens[++index];
    if (!value || value.startsWith('--')) throw new AgentIdentityValidationError(`Missing value for ${token}`);
    flags.set(token, value);
  }
  return flags;
}

function assertAllowed(flags: Map<string, string | true>, allowed: ReadonlySet<string>): void {
  for (const flag of flags.keys()) {
    if (!allowed.has(flag)) throw new AgentIdentityValidationError(`Unknown flag: ${flag}`);
  }
}

function requiredString(flags: Map<string, string | true>, flag: string): string {
  const value = flags.get(flag);
  if (typeof value !== 'string') throw new AgentIdentityValidationError(`Required flag missing: ${flag}`);
  return value;
}

export function parseAgentIdentityCliArgs(argv: readonly string[]): AgentIdentityCliCommand {
  const [command, ...tokens] = argv;
  if (!command || !['prepare', 'apply', 'verify', 'rollback'].includes(command)) {
    throw new AgentIdentityValidationError('Expected exactly one command: prepare, apply, verify, or rollback');
  }
  const flags = parseFlags(tokens, new Set(['--live', '--fixture-test-only']));

  if (command === 'prepare') {
    assertAllowed(flags, new Set([
      '--targets', '--semantic-plan', '--approve-semantic-plan-sha256', '--run-dir', '--git-executable',
      '--approve-git-executable-sha256', '--bun-executable', '--approve-bun-executable-sha256',
      '--package-manifest', '--approve-package-manifest-sha256', '--approved-package-commit',
      '--package-trust-tag', '--runtime-manifest', '--approve-runtime-manifest-sha256',
    ]));
    const gitExecutable = requiredString(flags, '--git-executable');
    const bunExecutable = requiredString(flags, '--bun-executable');
    const packageManifest = requiredString(flags, '--package-manifest');
    const runtimeManifest = requiredString(flags, '--runtime-manifest');
    for (const [path, flag] of [[gitExecutable, '--git-executable'], [bunExecutable, '--bun-executable'], [packageManifest, '--package-manifest'], [runtimeManifest, '--runtime-manifest']] as const) {
      if (!isAbsolute(path)) throw new AgentIdentityValidationError(`${flag} must be an absolute exact path`);
    }
    const packageAuthority = Cp060PackageAuthoritySchema.pick({
      approved_package_commit: true,
      package_manifest_sha256: true,
      package_trust_tag: true,
    }).safeParse({
      approved_package_commit: flags.get('--approved-package-commit'),
      package_manifest_sha256: flags.get('--approve-package-manifest-sha256'),
      package_trust_tag: flags.get('--package-trust-tag'),
    });
    if (!packageAuthority.success) {
      throw new AgentIdentityValidationError(`prepare package authority flags failed strict validation: ${packageAuthority.error.message}`);
    }
    return {
      command,
      targets: resolve(requiredString(flags, '--targets')),
      semanticPlan: resolve(requiredString(flags, '--semantic-plan')),
      approvedSemanticPlanSha256: requireHash(
        requiredString(flags, '--approve-semantic-plan-sha256'),
        '--approve-semantic-plan-sha256',
      ),
      runDir: resolve(requiredString(flags, '--run-dir')),
      gitExecutable,
      approvedGitExecutableSha256: requireHash(requiredString(flags, '--approve-git-executable-sha256'), '--approve-git-executable-sha256'),
      bunExecutable,
      approvedBunExecutableSha256: requireHash(requiredString(flags, '--approve-bun-executable-sha256'), '--approve-bun-executable-sha256'),
      packageManifest: resolve(packageManifest),
      approvedPackageManifestSha256: requireHash(requiredString(flags, '--approve-package-manifest-sha256'), '--approve-package-manifest-sha256'),
      approvedPackageCommit: requiredString(flags, '--approved-package-commit'),
      packageTrustTag: requiredString(flags, '--package-trust-tag'),
      runtimeManifest: resolve(runtimeManifest),
      approvedRuntimeManifestSha256: requireHash(requiredString(flags, '--approve-runtime-manifest-sha256'), '--approve-runtime-manifest-sha256'),
    };
  }

  if (command === 'apply') {
    assertAllowed(flags, new Set([
      '--plan', '--approve-plan-sha256', '--stage', '--project', '--live',
      '--semantic-plan', '--approve-semantic-plan-sha256', '--fixture-test-only',
      '--prepared-review', '--approve-prepared-review-sha256',
      '--approved-package-commit', '--approved-package-manifest-sha256', '--package-trust-tag',
      '--package-manifest', '--runtime-manifest', '--approve-runtime-manifest-sha256',
      '--bun-executable', '--approve-bun-executable-sha256',
      '--git-executable', '--approve-git-executable-sha256',
    ]));
    if (flags.get('--live') !== true) {
      throw new AgentIdentityValidationError('apply requires explicit --live');
    }
    const stage = requiredString(flags, '--stage');
    if (stage !== 'structured' && stage !== 'semantic' && stage !== 'production') {
      throw new AgentIdentityValidationError('apply --stage must be structured, semantic, or production');
    }
    const project = flags.get('--project');
    const semanticPlan = flags.get('--semantic-plan');
    const semanticDigest = flags.get('--approve-semantic-plan-sha256');
    const fixtureTestOnly = flags.get('--fixture-test-only') === true;
    const productionOnlyFlags = [
      '--prepared-review', '--approve-prepared-review-sha256', '--approved-package-commit',
      '--approved-package-manifest-sha256', '--package-trust-tag',
      '--package-manifest', '--runtime-manifest', '--approve-runtime-manifest-sha256',
      '--bun-executable', '--approve-bun-executable-sha256',
      '--git-executable', '--approve-git-executable-sha256',
    ] as const;
    if (stage === 'structured') {
      if (typeof project !== 'string') throw new AgentIdentityValidationError('structured apply requires --project');
      if (!fixtureTestOnly) throw new AgentIdentityValidationError('direct structured apply requires --fixture-test-only');
      if (semanticPlan !== undefined || semanticDigest !== undefined || productionOnlyFlags.some(flag => flags.has(flag))) {
        throw new AgentIdentityValidationError('structured apply rejects semantic and production authority flags');
      }
    } else if (stage === 'semantic') {
      if (project !== undefined) throw new AgentIdentityValidationError('semantic apply rejects --project');
      if (!fixtureTestOnly) throw new AgentIdentityValidationError('direct semantic apply requires --fixture-test-only');
      if (typeof semanticPlan !== 'string' || typeof semanticDigest !== 'string') {
        throw new AgentIdentityValidationError('semantic apply requires both semantic-plan flags');
      }
      if (productionOnlyFlags.some(flag => flags.has(flag))) {
        throw new AgentIdentityValidationError('direct semantic apply rejects production authority flags');
      }
    } else {
      if (project !== undefined) throw new AgentIdentityValidationError('production apply rejects --project');
      if (typeof semanticPlan !== 'string' || typeof semanticDigest !== 'string') {
        throw new AgentIdentityValidationError('production apply requires both semantic-plan flags');
      }
      for (const flag of productionOnlyFlags) requiredString(flags, flag);
      for (const flag of [
        '--prepared-review', '--package-manifest', '--runtime-manifest', '--bun-executable', '--git-executable',
      ] as const) {
        if (!isAbsolute(requiredString(flags, flag))) {
          throw new AgentIdentityValidationError(`${flag} must be an absolute exact path`);
        }
      }
      const packageAuthority = Cp060PackageAuthoritySchema.pick({
        approved_package_commit: true,
        package_manifest_sha256: true,
        package_trust_tag: true,
      }).safeParse({
        approved_package_commit: flags.get('--approved-package-commit'),
        package_manifest_sha256: flags.get('--approved-package-manifest-sha256'),
        package_trust_tag: flags.get('--package-trust-tag'),
      });
      if (!packageAuthority.success) {
        throw new AgentIdentityValidationError(
          `production package authority flags failed strict validation: ${packageAuthority.error.message}`,
        );
      }
    }
    return {
      command: 'apply',
      plan: resolve(requiredString(flags, '--plan')),
      approvedPlanSha256: requireHash(requiredString(flags, '--approve-plan-sha256'), '--approve-plan-sha256'),
      stage,
      project: typeof project === 'string' ? project : undefined,
      semanticPlan: typeof semanticPlan === 'string' ? resolve(semanticPlan) : undefined,
      approvedSemanticPlanSha256: typeof semanticDigest === 'string'
        ? requireHash(semanticDigest, '--approve-semantic-plan-sha256')
        : undefined,
      fixtureTestOnly,
      preparedReview: typeof flags.get('--prepared-review') === 'string'
        ? resolve(flags.get('--prepared-review') as string)
        : undefined,
      approvedPreparedReviewSha256: typeof flags.get('--approve-prepared-review-sha256') === 'string'
        ? requireHash(flags.get('--approve-prepared-review-sha256') as string, '--approve-prepared-review-sha256')
        : undefined,
      approvedPackageCommit: typeof flags.get('--approved-package-commit') === 'string'
        ? flags.get('--approved-package-commit') as string
        : undefined,
      approvedPackageManifestSha256: typeof flags.get('--approved-package-manifest-sha256') === 'string'
        ? requireHash(flags.get('--approved-package-manifest-sha256') as string, '--approved-package-manifest-sha256')
        : undefined,
      packageTrustTag: typeof flags.get('--package-trust-tag') === 'string'
        ? flags.get('--package-trust-tag') as string
        : undefined,
      packageManifest: typeof flags.get('--package-manifest') === 'string' ? resolve(flags.get('--package-manifest') as string) : undefined,
      runtimeManifest: typeof flags.get('--runtime-manifest') === 'string' ? resolve(flags.get('--runtime-manifest') as string) : undefined,
      approvedRuntimeManifestSha256: typeof flags.get('--approve-runtime-manifest-sha256') === 'string'
        ? requireHash(flags.get('--approve-runtime-manifest-sha256') as string, '--approve-runtime-manifest-sha256') : undefined,
      bunExecutable: typeof flags.get('--bun-executable') === 'string' ? flags.get('--bun-executable') as string : undefined,
      approvedBunExecutableSha256: typeof flags.get('--approve-bun-executable-sha256') === 'string'
        ? requireHash(flags.get('--approve-bun-executable-sha256') as string, '--approve-bun-executable-sha256') : undefined,
      gitExecutable: typeof flags.get('--git-executable') === 'string' ? flags.get('--git-executable') as string : undefined,
      approvedGitExecutableSha256: typeof flags.get('--approve-git-executable-sha256') === 'string'
        ? requireHash(flags.get('--approve-git-executable-sha256') as string, '--approve-git-executable-sha256') : undefined,
      live: true,
    };
  }

  if (command === 'rollback') {
    assertAllowed(flags, new Set(['--plan', '--approve-plan-sha256', '--project', '--live', '--fixture-test-only']));
    if (flags.get('--live') !== true) throw new AgentIdentityValidationError('rollback requires explicit --live');
    if (flags.get('--fixture-test-only') !== true) {
      throw new AgentIdentityValidationError('direct rollback requires --fixture-test-only');
    }
    return {
      command: 'rollback',
      plan: resolve(requiredString(flags, '--plan')),
      approvedPlanSha256: requireHash(requiredString(flags, '--approve-plan-sha256'), '--approve-plan-sha256'),
      project: requiredString(flags, '--project'),
      fixtureTestOnly: true,
      live: true,
    };
  }

  assertAllowed(flags, new Set([
    '--plan', '--approve-plan-sha256', '--stage',
    '--semantic-plan', '--approve-semantic-plan-sha256',
  ]));
  const stage = requiredString(flags, '--stage');
  if (!['structured', 'semantic', 'full'].includes(stage)) {
    throw new AgentIdentityValidationError('--stage must be structured, semantic, or full');
  }
  const semanticPlan = flags.get('--semantic-plan');
  const semanticDigest = flags.get('--approve-semantic-plan-sha256');
  if (stage === 'structured') {
    if (semanticPlan !== undefined || semanticDigest !== undefined) {
      throw new AgentIdentityValidationError('structured verification is semantic-plan-independent');
    }
  } else if (typeof semanticPlan !== 'string' || typeof semanticDigest !== 'string') {
    throw new AgentIdentityValidationError(`${stage} verification requires both semantic-plan flags`);
  }
  return {
    command: 'verify',
    plan: resolve(requiredString(flags, '--plan')),
    approvedPlanSha256: requireHash(requiredString(flags, '--approve-plan-sha256'), '--approve-plan-sha256'),
    stage: stage as VerifyCommand['stage'],
    semanticPlan: typeof semanticPlan === 'string' ? resolve(semanticPlan) : undefined,
    approvedSemanticPlanSha256: typeof semanticDigest === 'string'
      ? requireHash(semanticDigest, '--approve-semantic-plan-sha256')
      : undefined,
  };
}

function requiredCanonicalSourceArgument(value: string | undefined, flag: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AgentIdentityValidationError(`parsed source-authority command lacks canonical ${flag}`);
  }
  return value;
}

function requiredExactCanonicalSourceArgument(
  value: string | undefined,
  flag: string,
  expected: string,
): string {
  const parsed = requiredCanonicalSourceArgument(value, flag);
  if (parsed !== expected) {
    throw new AgentIdentityValidationError(
      `parsed ${flag} must equal the exact source-owned executable path: ${expected}`,
    );
  }
  return expected;
}

/**
 * Reconstructs the one accepted script-argument vector for each source-owned
 * external-authority stage. The public parser may accept flags in another
 * order for disposable fixtures, but a real prepare/production invocation is
 * accepted only when its post-entrypoint argv equals this canonical vector.
 */
export function canonicalAgentIdentitySourceAuthorityArgs(
  command: AgentIdentityCliCommand,
): string[] {
  if (command.command === 'prepare') {
    return [
      'prepare',
      '--targets', command.targets,
      '--semantic-plan', command.semanticPlan,
      '--approve-semantic-plan-sha256', command.approvedSemanticPlanSha256,
      '--run-dir', command.runDir,
      '--package-manifest', command.packageManifest,
      '--approve-package-manifest-sha256', command.approvedPackageManifestSha256,
      '--approved-package-commit', command.approvedPackageCommit,
      '--package-trust-tag', command.packageTrustTag,
      '--runtime-manifest', command.runtimeManifest,
      '--approve-runtime-manifest-sha256', command.approvedRuntimeManifestSha256,
      '--bun-executable', requiredExactCanonicalSourceArgument(
        command.bunExecutable,
        '--bun-executable',
        CP060_EXPECTED_BUN_EXECUTABLE_PATH,
      ),
      '--approve-bun-executable-sha256', command.approvedBunExecutableSha256,
      '--git-executable', requiredExactCanonicalSourceArgument(
        command.gitExecutable,
        '--git-executable',
        CP060_EXPECTED_GIT_EXECUTABLE_PATH,
      ),
      '--approve-git-executable-sha256', command.approvedGitExecutableSha256,
    ];
  }
  if (command.command !== 'apply' || command.stage !== 'production' || command.fixtureTestOnly) {
    throw new AgentIdentityValidationError(
      'canonical source-authority argv exists only for real prepare or non-fixture production apply',
    );
  }
  return [
    'apply',
    '--plan', command.plan,
    '--approve-plan-sha256', command.approvedPlanSha256,
    '--stage', 'production',
    '--semantic-plan', requiredCanonicalSourceArgument(command.semanticPlan, '--semantic-plan'),
    '--approve-semantic-plan-sha256', requiredCanonicalSourceArgument(
      command.approvedSemanticPlanSha256,
      '--approve-semantic-plan-sha256',
    ),
    '--prepared-review', requiredCanonicalSourceArgument(command.preparedReview, '--prepared-review'),
    '--approve-prepared-review-sha256', requiredCanonicalSourceArgument(
      command.approvedPreparedReviewSha256,
      '--approve-prepared-review-sha256',
    ),
    '--approved-package-commit', requiredCanonicalSourceArgument(
      command.approvedPackageCommit,
      '--approved-package-commit',
    ),
    '--approved-package-manifest-sha256', requiredCanonicalSourceArgument(
      command.approvedPackageManifestSha256,
      '--approved-package-manifest-sha256',
    ),
    '--package-trust-tag', requiredCanonicalSourceArgument(command.packageTrustTag, '--package-trust-tag'),
    '--package-manifest', requiredCanonicalSourceArgument(command.packageManifest, '--package-manifest'),
    '--runtime-manifest', requiredCanonicalSourceArgument(command.runtimeManifest, '--runtime-manifest'),
    '--approve-runtime-manifest-sha256', requiredCanonicalSourceArgument(
      command.approvedRuntimeManifestSha256,
      '--approve-runtime-manifest-sha256',
    ),
    '--bun-executable', requiredExactCanonicalSourceArgument(
      command.bunExecutable,
      '--bun-executable',
      CP060_EXPECTED_BUN_EXECUTABLE_PATH,
    ),
    '--approve-bun-executable-sha256', requiredCanonicalSourceArgument(
      command.approvedBunExecutableSha256,
      '--approve-bun-executable-sha256',
    ),
    '--git-executable', requiredExactCanonicalSourceArgument(
      command.gitExecutable,
      '--git-executable',
      CP060_EXPECTED_GIT_EXECUTABLE_PATH,
    ),
    '--approve-git-executable-sha256', requiredCanonicalSourceArgument(
      command.approvedGitExecutableSha256,
      '--approve-git-executable-sha256',
    ),
    '--live',
  ];
}

function readBytes(path: string, label: string): Uint8Array {
  if (!existsSync(path)) throw new AgentIdentityValidationError(`${label} does not exist: ${path}`);
  return readFileSync(path);
}

function markdownPathForSemanticPlan(path: string): string {
  return path.endsWith('.json') ? `${path.slice(0, -5)}.md` : `${path}.md`;
}

function makeRunDirectories(runDir: string, onRootCreated: () => void): void {
  mkdirSync(runDir);
  onRootCreated();
  for (const relative of [
    'snapshots', 'results', 'results/structured', 'results/semantic', 'rollback-results', 'rehearsal',
    'rehearsal/results', 'rehearsal/rollback-results', 'rehearsal/semantic-authority',
    'rehearsal/semantic-authority/results', 'rehearsal/semantic-authority/results/semantic', 'verify',
  ]) {
    mkdirSync(join(runDir, relative));
  }
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function validateAbsentRunDirectory(runDir: string, liveRoots: readonly string[]): void {
  if (existsSync(runDir)) throw new AgentIdentityValidationError(`prepare requires an absent run directory: ${runDir}`);
  const parent = dirname(runDir);
  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new AgentIdentityValidationError('run-directory parent must be a real directory, not a link');
  }
  if (comparablePath(parent) !== comparablePath(realpathSync.native(parent))) {
    throw new AgentIdentityValidationError('run-directory parent must be supplied by exact realpath');
  }
  const candidate = comparablePath(runDir);
  for (const root of liveRoots) {
    const live = comparablePath(root);
    const rel = relative(live, candidate);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new AgentIdentityValidationError('run directory must not be inside an approved live project root');
    }
  }
}

function digestSidecarBytes(digest: string): Uint8Array {
  return new TextEncoder().encode(`${digest}\n`);
}

function defaultDeployedConfigRoot(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return resolve(xdg, 'opencode');
  if (process.platform === 'win32') {
    return resolve(process.env.APPDATA ?? join(process.env.HOME ?? '', 'AppData', 'Roaming'), 'opencode');
  }
  return resolve(process.env.HOME ?? '', '.config', 'opencode');
}

function commandExternalAuthority(
  command: PrepareCommand | ApplyCommand,
  approvedSemanticPlanSha256: string,
  internal: AgentIdentityCliInternalOptions,
): Cp060ValidatedExternalAuthority {
  if (internal.externalAuthorityForTest !== undefined) {
    if (command.command === 'apply' && command.stage === 'production' && !command.fixtureTestOnly) {
      throw new AgentIdentityValidationError(
        'test external authority is fixture-only and cannot replace source validation in approved-root production',
      );
    }
    const parsed = parseCp060ExternalAuthorityArtifact(internal.externalAuthorityForTest.artifact.bytes);
    if (parsed.sha256 !== internal.externalAuthorityForTest.artifact.sha256) {
      throw new AgentIdentityValidationError('test external authority artifact digest is inconsistent');
    }
    const packageAuthority = Cp060PackageAuthoritySchema.parse(internal.externalAuthorityForTest.packageAuthority);
    if (packageAuthority.external_authority_sha256 !== parsed.sha256) {
      throw new AgentIdentityValidationError('test package authority does not bind its external artifact');
    }
    return { artifact: parsed, packageAuthority };
  }
  return validateCp060ExternalAuthority({
    packageManifestPath: command.packageManifest!,
    approvedPackageManifestSha256: command.approvedPackageManifestSha256!,
    approvedPackageCommit: command.approvedPackageCommit!,
    packageTrustTag: command.packageTrustTag!,
    runtimeManifestPath: command.runtimeManifest!,
    approvedRuntimeManifestSha256: command.approvedRuntimeManifestSha256!,
    bunExecutablePath: command.bunExecutable!,
    approvedBunExecutableSha256: command.approvedBunExecutableSha256!,
    gitExecutablePath: command.gitExecutable!,
    approvedGitExecutableSha256: command.approvedGitExecutableSha256!,
    approvedSemanticPlanSha256,
    expectedScriptArgs: canonicalAgentIdentitySourceAuthorityArgs(command),
  });
}

async function prepare(
  command: PrepareCommand,
  internal: AgentIdentityCliInternalOptions,
): Promise<AgentIdentityCliResult> {
  // External package/runtime authority is source-verified before targets,
  // semantic authority, or any production database is read.
  const external = commandExternalAuthority(command, command.approvedSemanticPlanSha256, internal);
  const targetsBytes = readBytes(command.targets, 'targets.json');
  const targetsArtifact = parseTargetsManifest(targetsBytes);
  const stateModelRoot = targetsArtifact.value.projects.find(project => project.project_name === 'state-model')!.project_root;
  const documentaryContract = compileCp060DocumentaryContractManifest({
    stateModelRoot,
    deployedConfigRoot: internal.documentaryDeployedConfigRootForPrepare ?? defaultDeployedConfigRoot(),
  });
  validateAbsentRunDirectory(command.runDir, targetsArtifact.value.projects.map(project => project.project_root));
  const semanticBytes = readBytes(command.semanticPlan, 'semantic-plan.json');
  const semanticArtifact = parseSemanticPlan(semanticBytes);
  validateSemanticPlanAgainstTargets(semanticArtifact.value, targetsArtifact.value);
  if (semanticArtifact.sha256 !== command.approvedSemanticPlanSha256) {
    throw new AgentIdentityValidationError('semantic-plan bytes do not match the approved digest');
  }
  const reviewedMarkdownPath = markdownPathForSemanticPlan(command.semanticPlan);
  const reviewedMarkdown = readBytes(reviewedMarkdownPath, 'reviewed semantic Markdown');
  const renderedMarkdown = renderSemanticPlanMarkdown(semanticArtifact.value);
  if (!Buffer.from(reviewedMarkdown).equals(Buffer.from(renderedMarkdown))) {
    throw new AgentIdentityValidationError('reviewed semantic Markdown is not byte-identical to deterministic rendering');
  }

  let failedStage: PrepareFailureStage = 'run-directory-creation';
  const documentaryContractSha256 = documentaryContract.sha256;
  let frozenMarkdownBaselineSha256: string | null = null;
  let runnerSourceSha256: string | null = null;
  let snapshotsSha256: string | null = null;
  let semanticExecutionInputSha256: string | null = null;
  let rehearsalReportSha256: string | null = null;
  let runDirectoryCreated = false;
  try {
    makeRunDirectories(command.runDir, () => { runDirectoryCreated = true; });
    failedStage = 'copy-authority';
    writeCp060CanonicalArtifactWithSidecar({
      path: join(command.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.externalAuthority),
      sidecarPath: join(command.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.externalAuthoritySidecar),
      value: external.artifact.value,
      schema: Cp060ExternalAuthorityArtifactSchema,
    });
    writeExactArtifactAtomically(join(command.runDir, 'targets.json'), targetsBytes);
    writeExactArtifactAtomically(join(command.runDir, 'semantic-plan.json'), semanticBytes);
    writeExactArtifactAtomically(
      join(command.runDir, 'semantic-plan.sha256'),
      digestSidecarBytes(command.approvedSemanticPlanSha256),
    );
    writeExactArtifactAtomically(join(command.runDir, 'semantic-plan.md'), renderedMarkdown);
    writeExactArtifactAtomically(join(command.runDir, 'documentary-contract.json'), documentaryContract.bytes);

    failedStage = 'runner-source';
    const runnerSource = captureRunnerSourceManifest({
      gitExecutable: command.gitExecutable,
      expectedGitExecutableSha256: command.approvedGitExecutableSha256,
      externalAuthoritySha256: external.artifact.sha256,
      sourceRoot: resolve(import.meta.dir, '..', '..'),
      allowCandidate: internal.allowCandidateSourceForPrepare === true,
    });
    runnerSourceSha256 = runnerSource.sha256;
    writeExactArtifactAtomically(join(command.runDir, 'runner-source.json'), runnerSource.bytes);
    failedStage = 'frozen-markdown';
    const frozenBaseline = captureFrozenMarkdownBaseline(targetsArtifact.value);
    const frozenBytes = serializeFrozenMarkdownBaseline(frozenBaseline);
    frozenMarkdownBaselineSha256 = sha256ExactBytes(frozenBytes);
    writeExactArtifactAtomically(join(command.runDir, 'frozen-markdown-baseline.json'), frozenBytes);

    const forbiddenLiveDirectories = targetsArtifact.value.projects.map(project => project.project_root);
    const projectSnapshots: SnapshotsManifest['projects'] = [];
    failedStage = 'project-snapshots';
    for (const project of targetsArtifact.value.projects) {
      const sourceFileIdentity = captureCp060StableFileIdentity(project.db_path);
      const snapshotPath = join(command.runDir, 'snapshots', `${project.project_name}.sams.db`);
      const result = await createExactSnapshot({
        sourcePath: project.db_path,
        destinationPath: snapshotPath,
        kind: 'project',
        sourceAgentId: targetsArtifact.value.source_agent_id,
        expectedProjectUuid: project.project_uuid,
        expectedSchemaVersion: project.expected_schema_version,
        forbiddenLiveDirectories,
      });
      const snapshotConnection = openExistingDatabaseReadOnlyForVerification({
        path: result.destinationPath,
        kind: 'project',
      });
      let protectedPreimages;
      try {
        protectedPreimages = readProtectedSessionAgentPreimages(
          snapshotConnection,
          project.protected_agent_id_counts,
        );
      } finally {
        closeExactSnapshotConnection(snapshotConnection);
      }
      projectSnapshots.push({
        project_name: project.project_name,
        project_uuid: project.project_uuid,
        source_path: result.sourcePath,
        source_file_identity: sourceFileIdentity,
        snapshot_path: result.destinationPath,
        snapshot_sha256: result.snapshotSha256,
        schema_version: result.snapshotInspection.schemaVersion,
        source_exact_count: result.snapshotInspection.identityCounts?.exact ?? -1,
        source_case_insensitive_count: result.snapshotInspection.identityCounts?.caseInsensitive ?? -1,
        protected_session_agent_preimages: protectedPreimages,
      });
      if (JSON.stringify(captureCp060StableFileIdentity(project.db_path)) !== JSON.stringify(sourceFileIdentity)) {
        throw new AgentIdentityValidationError(`${project.project_name}: source database file identity changed during snapshot capture`);
      }
    }
    failedStage = 'federation-snapshot';
    const federationPath = join(command.runDir, 'snapshots', 'federation.db');
    const federationSourceFileIdentity = captureCp060StableFileIdentity(targetsArtifact.value.federation_db_path);
    const federationResult = await createExactSnapshot({
      sourcePath: targetsArtifact.value.federation_db_path,
      destinationPath: federationPath,
      kind: 'federation',
      forbiddenLiveDirectories,
    });
    const snapshots = SnapshotsManifestSchema.parse({
      format_version: AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION,
      migration_id: AGENT_IDENTITY_MIGRATION_ID,
      targets_sha256: targetsArtifact.sha256,
      projects: projectSnapshots,
      federation: {
        source_path: federationResult.sourcePath,
        source_file_identity: federationSourceFileIdentity,
        snapshot_path: federationResult.destinationPath,
        snapshot_sha256: federationResult.snapshotSha256,
        schema_version: federationResult.snapshotInspection.schemaVersion,
      },
    });
    if (JSON.stringify(captureCp060StableFileIdentity(targetsArtifact.value.federation_db_path)) !== JSON.stringify(federationSourceFileIdentity)) {
      throw new AgentIdentityValidationError('federation source database file identity changed during snapshot capture');
    }
    const snapshotsBytes = serializeDeterministicJson(snapshots);
    snapshotsSha256 = sha256ExactBytes(snapshotsBytes);
    failedStage = 'semantic-preflight';
    const semanticPreflight = preflightSemanticPlanDatabases({
      semanticPlanBytes: semanticBytes,
      approvedSemanticPlanSha256: command.approvedSemanticPlanSha256,
      targetsBytes,
      databasePaths: Object.fromEntries(
        projectSnapshots.map(snapshot => [snapshot.project_name, snapshot.snapshot_path]),
      ) as Record<ApprovedAgentIdentityProject, string>,
    });
    if (!semanticPreflight.passed) {
      throw new AgentIdentityValidationError(
        `semantic preflight failed: ${semanticPreflight.violations.join('; ')}`,
      );
    }
    writeExactArtifactAtomically(join(command.runDir, 'snapshots.json'), snapshotsBytes);
    writeExactArtifactAtomically(
      join(command.runDir, 'semantic-preflight.json'),
      serializeDeterministicJson(semanticPreflight),
    );

    failedStage = 'semantic-packet';
    const draftPlan = await buildStructuredPlan({
      targetsBytes,
      snapshotsBytes,
      semanticPlanSha256: semanticArtifact.sha256,
      semanticExecutionInputSha256: ZERO_HASH,
      runnerSourceSha256: runnerSource.sha256,
      frozenMarkdownBaselineSha256: sha256ExactBytes(frozenBytes),
      documentaryContractSha256: documentaryContract.sha256,
      rehearsalAuthoritySha256: ZERO_HASH,
      rehearsalReportSha256: ZERO_HASH,
    });
    const preSemanticInventories = [];
    for (const project of draftPlan.plan.projects) {
      const connection = openExistingDatabaseReadOnlyForVerification({ path: project.snapshot_path, kind: 'project' });
      try {
        preSemanticInventories.push(captureCp060LogicalInventory({
          db: connection.db,
          databaseKind: 'project',
          projectName: project.project_name as ApprovedAgentIdentityProject,
          projectUuid: project.project_uuid,
          structuredProject: project,
        }));
      } finally {
        closeExactSnapshotConnection(connection);
      }
    }

    const representative = draftPlan.plan.projects.find(
      project => project.project_name === AGENT_IDENTITY_REPRESENTATIVE,
    );
    if (!representative) throw new AgentIdentityValidationError('representative project missing from plan');
    const clonePath = join(command.runDir, 'rehearsal', `${AGENT_IDENTITY_REPRESENTATIVE}.sams.db`);
    copyFileSync(representative.snapshot_path, clonePath, 1 /* COPYFILE_EXCL */);
    const cloneFileIdentity = captureCp060StableFileIdentity(clonePath);

    const semanticExecutionInput = compileSemanticExecutionInput({
      semanticPlanBytes: semanticBytes,
      approvedSemanticPlanSha256: semanticArtifact.sha256,
      targetsBytes,
      snapshotsBytes,
      runnerSourceBytes: runnerSource.bytes,
      preSemanticInventories,
      representativeClonePath: clonePath,
      representativeCloneFileIdentity: cloneFileIdentity,
    });
    semanticExecutionInputSha256 = semanticExecutionInput.sha256;
    writeExactArtifactAtomically(
      join(command.runDir, 'semantic-execution-input.json'),
      semanticExecutionInput.bytes,
    );

    failedStage = 'representative-rehearsal';
    const rehearsalAuthorityPlan = await buildStructuredPlan({
      targetsBytes,
      snapshotsBytes,
      semanticPlanSha256: semanticArtifact.sha256,
      semanticExecutionInputSha256: semanticExecutionInput.sha256,
      runnerSourceSha256: runnerSource.sha256,
      frozenMarkdownBaselineSha256: sha256ExactBytes(frozenBytes),
      documentaryContractSha256: documentaryContract.sha256,
      rehearsalAuthoritySha256: ZERO_HASH,
      rehearsalReportSha256: ZERO_HASH,
    });
    const structuredRehearsal = await runRepresentativeRehearsal({
      planBytes: rehearsalAuthorityPlan.bytes,
      approvedPlanSha256: rehearsalAuthorityPlan.sha256,
      targetsBytes,
      snapshotsBytes,
      rehearsalDatabasePath: clonePath,
      resultDirectory: join(command.runDir, 'rehearsal', 'results'),
      rollbackResultDirectory: join(command.runDir, 'rehearsal', 'rollback-results'),
    });
    const semanticAuthorityDir = join(command.runDir, 'rehearsal', 'semantic-authority');
    const semanticAuthorityFiles: Array<[string, Uint8Array]> = [
      ['plan.json', rehearsalAuthorityPlan.bytes],
      ['targets.json', targetsBytes],
      ['snapshots.json', snapshotsBytes],
      ['semantic-plan.json', semanticBytes],
      ['semantic-execution-input.json', semanticExecutionInput.bytes],
      ['runner-source.json', runnerSource.bytes],
      ['frozen-markdown-baseline.json', frozenBytes],
      ['documentary-contract.json', documentaryContract.bytes],
    ];
    for (const [name, bytes] of semanticAuthorityFiles) {
      writeExactArtifactAtomically(join(semanticAuthorityDir, name), bytes);
    }
    const { executeCp060RepresentativeSemanticRehearsal } = await import(
      '../migration/agent-identity-semantic-executor.js'
    );
    const semanticRehearsal = await executeCp060RepresentativeSemanticRehearsal({
      runDir: semanticAuthorityDir,
      approvedStructuredPlanSha256: rehearsalAuthorityPlan.sha256,
      approvedSemanticPlanSha256: semanticArtifact.sha256,
    });
    const rehearsal = RehearsalReportSchema.parse({
      ...structuredRehearsal,
      semantic_rehearsal: semanticRehearsal,
    });
    const rehearsalBytes = serializeDeterministicJson(rehearsal);
    rehearsalReportSha256 = sha256ExactBytes(rehearsalBytes);
    writeExactArtifactAtomically(join(command.runDir, 'rehearsal', 'rehearsal-report.json'), rehearsalBytes);

    failedStage = 'final-plan';
    const planArtifact = await buildStructuredPlan({
      targetsBytes,
      snapshotsBytes,
      semanticPlanSha256: semanticArtifact.sha256,
      semanticExecutionInputSha256: semanticExecutionInput.sha256,
      runnerSourceSha256: runnerSource.sha256,
      frozenMarkdownBaselineSha256: sha256ExactBytes(frozenBytes),
      documentaryContractSha256: documentaryContract.sha256,
      rehearsalAuthoritySha256: rehearsalAuthorityPlan.sha256,
      rehearsalReportSha256: sha256ExactBytes(rehearsalBytes),
    });
    // The final structured plan is the last prepare artifact written. This
    // avoids self-hash cycles while binding the rehearsal authority projection.
    writeExactArtifactAtomically(join(command.runDir, 'plan.json'), planArtifact.bytes);
    writeExactArtifactAtomically(join(command.runDir, 'plan.sha256'), digestSidecarBytes(planArtifact.sha256));
    return {
      command: 'prepare',
      status: 'PASS',
      details: {
        run_dir: command.runDir,
        plan_sha256: planArtifact.sha256,
        semantic_plan_sha256: semanticArtifact.sha256,
        semantic_execution_input_sha256: semanticExecutionInput.sha256,
        runner_source_sha256: runnerSource.sha256,
        external_authority_sha256: external.artifact.sha256,
        package_manifest_sha256: external.packageAuthority.package_manifest_sha256,
        runtime_manifest_sha256: external.packageAuthority.runtime_manifest_sha256,
        snapshots: 5,
        semantic_preflight: 'PASS',
        rehearsal: 'PASS',
      },
    };
  } catch (error) {
    if (!runDirectoryCreated || !existsSync(command.runDir)) throw error;
    const nodeCode = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as NodeJS.ErrnoException).code ?? '')
      : '';
    const kind = error instanceof AgentIdentityConflictError
      ? 'CONFLICT'
      : error instanceof AgentIdentityValidationError
        ? 'VALIDATION'
      : nodeCode.length > 0
        ? 'IO'
        : 'UNEXPECTED';
    const failure = PrepareFailureArtifactSchema.parse({
      format_version: 1,
      migration_id: AGENT_IDENTITY_MIGRATION_ID,
      artifact_type: 'prepare-failure',
      status: 'FAILURE',
      recorded_at: new Date().toISOString(),
      run_dir: realpathSync.native(command.runDir),
      failed_stage: failedStage,
      error: {
        kind,
        safe_message: `CP-060 prepare failed during ${failedStage}; inspect preserved artifacts and operator-visible error`,
      },
      known_authority: {
        approved_semantic_plan_sha256: command.approvedSemanticPlanSha256,
        targets_sha256: targetsArtifact.sha256,
        semantic_plan_sha256: semanticArtifact.sha256,
        documentary_contract_sha256: documentaryContractSha256,
        frozen_markdown_baseline_sha256: frozenMarkdownBaselineSha256,
        runner_source_sha256: runnerSourceSha256,
        snapshots_sha256: snapshotsSha256,
        semantic_execution_input_sha256: semanticExecutionInputSha256,
        rehearsal_report_sha256: rehearsalReportSha256,
      },
      completed_artifacts: capturePrepareCompletedArtifacts(command.runDir),
    });
    try {
      writeCp060CanonicalArtifactWithSidecar({
        path: join(command.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailure),
        sidecarPath: join(command.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailureSidecar),
        value: failure,
        schema: PrepareFailureArtifactSchema,
      });
    } catch (evidenceError) {
      throw new AgentIdentityValidationError(
        'CP-060 prepare failed and immutable prepare-failure evidence could not be recorded; run directory was preserved',
        { cause: new AggregateError([error, evidenceError]) },
      );
    }
    throw error;
  }
}

interface RunAuthority {
  runDir: string;
  planBytes: Uint8Array;
  plan: ReturnType<typeof parseStructuredPlan>;
  targetsBytes: Uint8Array;
  targets: ReturnType<typeof parseTargetsManifest>;
  snapshotsBytes: Uint8Array;
  snapshots: ReturnType<typeof parseSnapshotsManifest>;
  semanticExecutionInput: ReturnType<typeof parseSemanticExecutionInput>;
  externalAuthority: ReturnType<typeof parseCp060ExternalAuthorityArtifact>;
  runnerSource: ReturnType<typeof parseRunnerSourceManifest>;
  frozenBaseline: ReturnType<typeof parseFrozenMarkdownBaseline>;
  documentaryContract: ReturnType<typeof parseDocumentaryContractManifest>;
  report: RehearsalReport;
}

function loadRunAuthority(
  planPath: string,
  approvedPlanSha256: string,
  options: { validateLiveFileIdentities?: boolean } = {},
): RunAuthority {
  if (basename(planPath) !== 'plan.json') {
    throw new AgentIdentityValidationError('--plan must identify the canonical run-dir plan.json');
  }
  const exactPlanPath = validateExistingRegularFileRealpath(planPath);
  if (comparablePath(exactPlanPath) !== comparablePath(planPath)) {
    throw new AgentIdentityValidationError('--plan must be supplied by exact realpath');
  }
  const runDir = realpathSync.native(dirname(exactPlanPath));
  const planBytes = readBytes(exactPlanPath, 'plan.json');
  if (sha256ExactBytes(planBytes) !== approvedPlanSha256) {
    throw new AgentIdentityValidationError('plan bytes do not match the approved digest');
  }
  const plan = parseStructuredPlan(planBytes);
  const targetsBytes = readBytes(join(runDir, 'targets.json'), 'run targets.json');
  const targets = parseTargetsManifest(targetsBytes);
  const snapshotsBytes = readBytes(join(runDir, 'snapshots.json'), 'run snapshots.json');
  const snapshots = parseSnapshotsManifest(snapshotsBytes);
  const reportBytes = readBytes(
    join(runDir, 'rehearsal', 'rehearsal-report.json'),
    'rehearsal PASS report',
  );
  // CP-stm-091 C7.6: the report is bound by digest before it is parsed. Its nested semantic snapshots follow the
  // semantic contract version, so a run prepared under an older contract must reach the historical stop below before
  // the current strict report schema sees it.
  if (sha256ExactBytes(reportBytes) !== plan.value.rehearsal_report_sha256) {
    throw new AgentIdentityValidationError('rehearsal PASS report does not bind the approved rehearsal authority projection');
  }
  const boundArtifacts: Array<[string, string, string]> = [
    [plan.value.targets_sha256, sha256ExactBytes(targetsBytes), 'targets'],
    [plan.value.snapshots_sha256, sha256ExactBytes(snapshotsBytes), 'snapshots'],
    [plan.value.semantic_plan_sha256, sha256ExactBytes(readBytes(join(runDir, 'semantic-plan.json'), 'semantic-plan.json')), 'semantic plan'],
    [plan.value.semantic_execution_input_sha256, sha256ExactBytes(readBytes(join(runDir, 'semantic-execution-input.json'), 'semantic-execution-input.json')), 'semantic packet'],
    [plan.value.runner_source_sha256, sha256ExactBytes(readBytes(join(runDir, 'runner-source.json'), 'runner-source.json')), 'runner source'],
    [plan.value.frozen_markdown_baseline_sha256, sha256ExactBytes(readBytes(join(runDir, 'frozen-markdown-baseline.json'), 'frozen baseline')), 'frozen baseline'],
  ];
  for (const [expected, actual, label] of boundArtifacts) {
    if (expected !== actual) throw new AgentIdentityValidationError(`run ${label} differs from final plan binding`);
  }
  // CP-stm-091 C7.6: once the run's bytes are bound, and before any versioned artifact is strictly parsed, a run
  // prepared under an older semantic contract stops with its recorded runner revision. verify() reports it as
  // HISTORICAL_CONTRACT; apply and rollback refuse with the same typed error.
  const historical = historicalCp060Contract(
    readBytes(join(runDir, 'semantic-plan.json'), 'semantic-plan.json'),
    readBytes(join(runDir, 'runner-source.json'), 'runner-source.json'),
  );
  if (historical) throw new Cp060HistoricalContractError(historical);
  // Current contract: the unchanged strict report checks.
  const reportArtifact = parseRehearsalReport(reportBytes);
  const canonicalReport = serializeDeterministicJson(reportArtifact.value);
  if (!Buffer.from(canonicalReport).equals(Buffer.from(reportBytes))) {
    throw new AgentIdentityValidationError('rehearsal report is not canonical');
  }
  if (
    reportArtifact.value.plan_sha256 !== plan.value.rehearsal_authority_sha256 ||
    sha256ExactBytes(reportBytes) !== plan.value.rehearsal_report_sha256 ||
    reportArtifact.value.status !== 'PASS'
  ) {
    throw new AgentIdentityValidationError('rehearsal PASS report does not bind the approved rehearsal authority projection');
  }
  const semanticExecutionInput = parseSemanticExecutionInput(
    readBytes(join(runDir, 'semantic-execution-input.json'), 'semantic-execution-input.json'),
  );
  const externalAuthority = parseCp060ExternalAuthorityArtifact(
    readBytes(join(runDir, CP060_PRODUCTION_ARTIFACT_PATHS.externalAuthority), 'external-authority.json'),
  );
  assertExactDigestSidecar(
    join(runDir, CP060_PRODUCTION_ARTIFACT_PATHS.externalAuthoritySidecar),
    externalAuthority.sha256,
    'external-authority',
  );
  const runnerSource = parseRunnerSourceManifest(readBytes(join(runDir, 'runner-source.json'), 'runner-source.json'));
  if (runnerSource.value.external_authority_sha256 !== externalAuthority.sha256) {
    throw new AgentIdentityValidationError('runner source does not bind exact external-authority artifact');
  }
  const frozenBaseline = parseFrozenMarkdownBaseline(
    readBytes(join(runDir, 'frozen-markdown-baseline.json'), 'frozen-markdown-baseline.json'),
  );
  const documentaryContract = parseDocumentaryContractManifest(
    readBytes(join(runDir, 'documentary-contract.json'), 'documentary-contract.json'),
  );
  if (documentaryContract.sha256 !== plan.value.documentary_contract_sha256) {
    throw new AgentIdentityValidationError('documentary contract does not match approved plan');
  }
  if (runnerSource.value.authority_kind === 'committed') {
    const currentSource = captureRunnerSourceManifest({
      gitExecutable: runnerSource.value.git_executable_path,
      expectedGitExecutableSha256: runnerSource.value.git_executable_sha256,
      externalAuthoritySha256: runnerSource.value.external_authority_sha256,
      sourceRoot: cp060ExecutingSourceRoot(),
      allowCandidate: false,
    });
    if (currentSource.sha256 !== runnerSource.sha256) {
      throw new AgentIdentityValidationError('current executing repository differs from committed clean runner source authority');
    }
  }
  if (options.validateLiveFileIdentities !== false) {
    for (const project of plan.value.projects) {
      if (JSON.stringify(captureCp060StableFileIdentity(project.db_path)) !== JSON.stringify(project.source_file_identity)) {
        throw new AgentIdentityValidationError(`${project.project_name}: live database file identity differs from approved plan`);
      }
    }
    if (
      JSON.stringify(captureCp060StableFileIdentity(plan.value.federation_snapshot.source_path)) !==
      JSON.stringify(plan.value.federation_snapshot.source_file_identity)
    ) {
      throw new AgentIdentityValidationError('federation database file identity differs from approved plan');
    }
  }
  return {
    runDir,
    planBytes,
    plan,
    targetsBytes,
    targets,
    snapshotsBytes,
    snapshots,
    semanticExecutionInput,
    externalAuthority,
    runnerSource,
    frozenBaseline,
    documentaryContract,
    report: reportArtifact.value,
  };
}

function strictRunFileHash(path: string, label: string): string {
  const exact = validateExistingRegularFileRealpath(path);
  if (comparablePath(exact) !== comparablePath(path)) {
    throw new AgentIdentityValidationError(`${label} must be supplied by exact realpath`);
  }
  return sha256ExactFile(exact);
}

function assertExactDigestSidecar(path: string, digest: string, label: string): void {
  const exact = validateExistingRegularFileRealpath(path);
  if (comparablePath(exact) !== comparablePath(path)) {
    throw new AgentIdentityValidationError(`${label} sidecar must be supplied by exact realpath`);
  }
  const expected = new TextEncoder().encode(`${digest}\n`);
  if (!Buffer.from(readFileSync(exact)).equals(Buffer.from(expected))) {
    throw new AgentIdentityValidationError(`${label} sidecar differs from the externally approved digest`);
  }
}

function expectedPreparedReviewArtifacts(authority: RunAuthority): PreparedReviewArtifact['artifacts'] {
  return {
    external_authority_sha256: authority.externalAuthority.sha256,
    targets_sha256: authority.targets.sha256,
    snapshots_sha256: authority.snapshots.sha256,
    semantic_plan_sha256: strictRunFileHash(join(authority.runDir, 'semantic-plan.json'), 'semantic-plan.json'),
    semantic_plan_markdown_sha256: strictRunFileHash(join(authority.runDir, 'semantic-plan.md'), 'semantic-plan.md'),
    semantic_execution_input_sha256: authority.semanticExecutionInput.sha256,
    runner_source_sha256: authority.runnerSource.sha256,
    frozen_markdown_baseline_sha256: authority.frozenBaseline.sha256,
    documentary_contract_sha256: authority.documentaryContract.sha256,
    rehearsal_report_sha256: strictRunFileHash(
      join(authority.runDir, 'rehearsal', 'rehearsal-report.json'),
      'rehearsal-report.json',
    ),
    structured_plan_sha256: authority.plan.sha256,
  };
}

function expectedProducerAuthority(authority: RunAuthority): PreparedReviewArtifact['producer'] {
  const runner = authority.runnerSource.value;
  return {
    runner_source_sha256: authority.runnerSource.sha256,
    git_revision: runner.git_revision,
    git_tree_id: runner.git_tree_id,
    git_executable_path: runner.git_executable_path,
    git_executable_sha256: runner.git_executable_sha256,
  };
}

function assertPreparedReviewBindings(input: {
  authority: RunAuthority;
  prepared: PreparedReviewArtifact;
  preparedSha256: string;
  externalPackage: Cp060PackageAuthority;
  approvedPreparedReviewSha256: string;
}): void {
  const { authority, prepared } = input;
  if (input.preparedSha256 !== input.approvedPreparedReviewSha256) {
    throw new AgentIdentityValidationError('prepared-review differs from its externally approved digest');
  }
  if (comparablePath(prepared.run_dir) !== comparablePath(authority.runDir)) {
    throw new AgentIdentityValidationError('prepared-review run directory differs from exact plan run directory');
  }
  if (JSON.stringify(prepared.project_order) !== JSON.stringify(cp060PlanProjectOrder(authority.plan.value))) {
    throw new AgentIdentityValidationError('prepared-review project order differs from canonical plan.projects order');
  }
  if (JSON.stringify(prepared.artifacts) !== JSON.stringify(expectedPreparedReviewArtifacts(authority))) {
    throw new AgentIdentityValidationError('prepared-review bound artifact digests differ from exact run artifacts');
  }
  if (JSON.stringify(prepared.producer) !== JSON.stringify(expectedProducerAuthority(authority))) {
    throw new AgentIdentityValidationError('prepared-review producer authority differs from runner-source authority');
  }
  assertCp060PackageAuthorityEqual(prepared.package_authority, input.externalPackage, 'prepared-review');
  assertExactDigestSidecar(join(authority.runDir, 'plan.sha256'), authority.plan.sha256, 'plan');
  assertExactDigestSidecar(
    join(authority.runDir, 'semantic-plan.sha256'),
    authority.plan.value.semantic_plan_sha256,
    'semantic-plan',
  );
}

function assertNoPriorProductionMutationEvidence(
  authority: RunAuthority,
  options: { allowCurrentInvocationAndAuthorization?: boolean } = {},
): void {
  const requiredEmpty = [
    [join(authority.runDir, 'results', 'structured'), 'structured result directory'],
    [join(authority.runDir, 'results', 'semantic'), 'semantic attempt directory'],
    [join(authority.runDir, 'rollback-results'), 'rollback result directory'],
    [join(authority.runDir, 'verify'), 'verification directory'],
  ] as const;
  for (const [path, label] of requiredEmpty) {
    if (readdirSync(path).length !== 0) {
      throw new AgentIdentityValidationError(`production stage requires an empty ${label}`);
    }
  }
  const oneShotArtifacts = [
    'semantic-results.json',
    'semantic-results.md',
    CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker,
    CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarkerSidecar,
    CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate,
    CP060_PRODUCTION_ARTIFACT_PATHS.livePrestateSidecar,
    CP060_PRODUCTION_ARTIFACT_PATHS.fullEvidence,
    CP060_PRODUCTION_ARTIFACT_PATHS.fullEvidenceSidecar,
    CP060_PRODUCTION_ARTIFACT_PATHS.productionStage,
    CP060_PRODUCTION_ARTIFACT_PATHS.productionStageSidecar,
  ];
  if (!options.allowCurrentInvocationAndAuthorization) {
    oneShotArtifacts.push(
      CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocation,
      CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocationSidecar,
      CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization,
      CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorizationSidecar,
    );
  }
  for (const relativePath of oneShotArtifacts) {
    if (existsSync(join(authority.runDir, relativePath))) {
      throw new AgentIdentityValidationError(`production stage rejects existing one-shot artifact: ${relativePath}`);
    }
  }
}

function logicalInventorySha256(input: Parameters<typeof captureCp060LogicalInventory>[0]): string {
  return sha256ExactBytes(serializeDeterministicJson(captureCp060LogicalInventory(input)));
}

function captureLivePrestate(input: {
  authority: RunAuthority;
  semanticPlanSha256: string;
  preparedReviewSha256: string;
  operatorInvocationSha256: string;
  productionAuthorizationSha256: string;
  packageAuthority: Cp060PackageAuthority;
}): LivePrestateEvidence {
  const { authority } = input;
  const frozenViolations = verifyFrozenMarkdownBaseline(authority.frozenBaseline.value, authority.targets.value);
  if (frozenViolations.length > 0) {
    throw new AgentIdentityValidationError(`live-prestate frozen markdown mismatch: ${frozenViolations.join('; ')}`);
  }
  const projects: LivePrestateEvidence['projects'] = [];
  const preparedInventories = new Map(
    authority.semanticExecutionInput.value.pre_semantic_inventories.map(inventory => [inventory.project_name, inventory]),
  );
  for (const project of authority.plan.value.projects) {
    assertCp060StableIdentity(project.db_path, project.source_file_identity, `${project.project_name} live-prestate`);
    const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
    try {
      const classification = classifyProjectState(connection, project);
      if (classification.state !== 'PENDING') {
        throw new AgentIdentityValidationError(
          `${project.project_name}: production live-prestate is ${classification.state}, expected fresh PENDING`,
        );
      }
      const inventorySha256 = logicalInventorySha256({
        db: connection.db,
        databaseKind: 'project',
        projectName: project.project_name as ApprovedAgentIdentityProject,
        projectUuid: project.project_uuid,
        structuredProject: project,
      });
      const preparedInventory = preparedInventories.get(project.project_name as ApprovedAgentIdentityProject);
      const preparedInventorySha256 = preparedInventory === undefined
        ? null
        : sha256ExactBytes(serializeDeterministicJson(preparedInventory));
      if (inventorySha256 !== preparedInventorySha256) {
        throw new AgentIdentityValidationError(
          `${project.project_name}: fresh live prestate differs from the prepared snapshot inventory`,
        );
      }
      projects.push({
        project_name: project.project_name as ApprovedAgentIdentityProject,
        project_root: project.project_root,
        db_path: project.db_path,
        project_uuid: project.project_uuid,
        source_file_identity: project.source_file_identity,
        identity_state: 'PENDING',
        logical_inventory_sha256: inventorySha256,
      });
    } finally {
      closeExactSnapshotConnection(connection);
    }
  }
  assertCp060StableIdentity(
    authority.plan.value.federation_snapshot.source_path,
    authority.plan.value.federation_snapshot.source_file_identity,
    'federation live-prestate',
  );
  const federation = openExistingDatabaseReadOnlyForVerification({
    path: authority.plan.value.federation_snapshot.source_path,
    kind: 'federation',
  });
  let federationInventorySha256: string;
  try {
    federationInventorySha256 = logicalInventorySha256({ db: federation.db, databaseKind: 'federation' });
  } finally {
    closeExactSnapshotConnection(federation);
  }
  const federationSnapshot = openExistingDatabaseReadOnlyForVerification({
    path: authority.plan.value.federation_snapshot.snapshot_path,
    kind: 'federation',
  });
  let preparedFederationInventorySha256: string;
  try {
    preparedFederationInventorySha256 = logicalInventorySha256({
      db: federationSnapshot.db,
      databaseKind: 'federation',
    });
  } finally {
    closeExactSnapshotConnection(federationSnapshot);
  }
  if (federationInventorySha256 !== preparedFederationInventorySha256) {
    throw new AgentIdentityValidationError('fresh federation prestate differs from the prepared snapshot inventory');
  }
  return LivePrestateEvidenceSchema.parse({
    format_version: CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    artifact_type: 'live-prestate',
    status: 'PASS',
    captured_at: new Date().toISOString(),
    run_dir: authority.runDir,
    project_order: cp060PlanProjectOrder(authority.plan.value),
    structured_plan_sha256: authority.plan.sha256,
    semantic_plan_sha256: input.semanticPlanSha256,
    prepared_review_sha256: input.preparedReviewSha256,
    operator_invocation_sha256: input.operatorInvocationSha256,
    production_authorization_sha256: input.productionAuthorizationSha256,
    runner_source_sha256: authority.runnerSource.sha256,
    frozen_markdown_baseline_sha256: authority.frozenBaseline.sha256,
    frozen_markdown_verified: true,
    package_authority: input.packageAuthority,
    operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
    projects,
    federation: {
      db_path: authority.plan.value.federation_snapshot.source_path,
      source_file_identity: authority.plan.value.federation_snapshot.source_file_identity,
      logical_inventory_sha256: federationInventorySha256,
    },
  });
}

function cp060CstTimestamp(date = new Date()): string {
  return new Date(date.getTime() - 6 * 60 * 60 * 1000)
    .toISOString()
    .replace(/Z$/u, '-06:00');
}

function assertAttachedInteractiveProductionConsole(
  terminal: ReturnType<typeof cp060ProductionConsoleAfterAuthorityGate>['terminal'],
): void {
  if (
    !terminal.stdinAttached ||
    !terminal.stdoutAttached ||
    !terminal.stdinIsTty ||
    !terminal.stdoutIsTty ||
    !terminal.stdinIsCharacterDevice ||
    !terminal.stdoutIsCharacterDevice
  ) {
    throw new AgentIdentityValidationError(
      `CP-060 production requires attached, non-redirected interactive TTY stdin and stdout before any live database/path read. ${CP060_TRUSTED_LOCAL_OPERATOR_LIMIT}`,
    );
  }
}

function exactBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

function assertRunAuthorityUnchanged(before: RunAuthority, after: RunAuthority): void {
  const bindings: Array<[Uint8Array, Uint8Array, string]> = [
    [before.planBytes, after.planBytes, 'structured plan'],
    [before.targetsBytes, after.targetsBytes, 'targets'],
    [before.snapshotsBytes, after.snapshotsBytes, 'snapshots'],
    [before.semanticExecutionInput.bytes, after.semanticExecutionInput.bytes, 'semantic execution input'],
    [before.externalAuthority.bytes, after.externalAuthority.bytes, 'external authority'],
    [before.runnerSource.bytes, after.runnerSource.bytes, 'runner source'],
    [before.frozenBaseline.bytes, after.frozenBaseline.bytes, 'frozen markdown baseline'],
    [before.documentaryContract.bytes, after.documentaryContract.bytes, 'documentary contract'],
  ];
  for (const [expected, actual, label] of bindings) {
    if (!exactBytesEqual(expected, actual)) {
      throw new AgentIdentityValidationError(`post-approval ${label} differs from pre-challenge authority`);
    }
  }
  if (
    comparablePath(before.runDir) !== comparablePath(after.runDir) ||
    JSON.stringify(before.report) !== JSON.stringify(after.report)
  ) {
    throw new AgentIdentityValidationError('post-approval run/rehearsal authority differs from pre-challenge authority');
  }
}

function assertProductionSemanticAuthority(
  command: ApplyCommand,
  authority: RunAuthority,
): Uint8Array {
  const suppliedSemantic = readBytes(command.semanticPlan!, 'semantic-plan.json');
  const runSemantic = readBytes(join(authority.runDir, 'semantic-plan.json'), 'run semantic-plan.json');
  if (
    sha256ExactBytes(suppliedSemantic) !== command.approvedSemanticPlanSha256 ||
    !exactBytesEqual(suppliedSemantic, runSemantic) ||
    command.approvedSemanticPlanSha256 !== authority.plan.value.semantic_plan_sha256
  ) {
    throw new AgentIdentityValidationError('production semantic-plan authority differs from exact approved run bytes');
  }
  return suppliedSemantic;
}

function createProductionChallenge(input: {
  authority: RunAuthority;
  command: ApplyCommand;
  invocation: ExactJsonArtifact<OperatorProductionInvocation>;
  preparedReviewSha256: string;
  packageAuthority: Cp060PackageAuthority;
}): {
  challenge: string;
  expectedResponse: string;
  nonceSha256: string;
  bindingSha256: string;
  challengeSha256: string;
  exactResponseSha256: string;
} {
  const nonce = randomBytes(32);
  const nonceSha256 = sha256ExactBytes(nonce);
  const bindingSha256 = cp060ProductionChallengeBindingSha256({
    executionId: input.invocation.value.execution_id,
    runDir: input.authority.runDir,
    structuredPlanSha256: input.authority.plan.sha256,
    semanticPlanSha256: input.command.approvedSemanticPlanSha256!,
    preparedReviewSha256: input.preparedReviewSha256,
    operatorInvocationSha256: input.invocation.sha256,
    packageAuthority: input.packageAuthority,
    nonceSha256,
  });
  const challenge = `CP060-${Buffer.from(nonce).toString('hex')}-${bindingSha256}`;
  const expectedResponse = `${CP060_PRODUCTION_RESPONSE_PREFIX} ${challenge}`;
  return {
    challenge,
    expectedResponse,
    nonceSha256,
    bindingSha256,
    challengeSha256: sha256ExactBytes(new TextEncoder().encode(challenge)),
    exactResponseSha256: sha256ExactBytes(new TextEncoder().encode(expectedResponse)),
  };
}

interface ProductionGuardContext {
  command: ApplyCommand;
  authority: RunAuthority;
  externalPackage: Cp060PackageAuthority;
  externalAuthority: Cp060ValidatedExternalAuthority;
  invocation: ExactJsonArtifact<OperatorProductionInvocation>;
  authorization: ExactJsonArtifact<OperatorProductionAuthorization>;
  prepared: ExactJsonArtifact<PreparedReviewArtifact>;
  marker: ExactJsonArtifact<ProductionAttemptMarker>;
  livePrestate: ExactJsonArtifact<LivePrestateEvidence>;
  internal: AgentIdentityCliInternalOptions;
}

async function assertProductionGuard(
  context: ProductionGuardContext,
  action: string,
  completedStructuredProjects: number,
  phase: 'structured' | 'semantic-in-progress' | 'semantic-complete',
): Promise<void> {
  emitCp060FixtureProductionEvent(context.command.fixtureTestOnly, `guard:${action}`);
  if (context.command.fixtureTestOnly) {
    await context.internal.beforeProductionGuardForTest?.(action);
  }
  const { authority, command } = context;
  const currentExternal = commandExternalAuthority(
    command,
    command.approvedSemanticPlanSha256!,
    context.internal,
  );
  if (
    currentExternal.artifact.sha256 !== context.externalAuthority.artifact.sha256 ||
    !Buffer.from(currentExternal.artifact.bytes).equals(Buffer.from(context.externalAuthority.artifact.bytes))
  ) throw new AgentIdentityValidationError('source-validated package/runtime authority changed during production');
  assertCp060PackageAuthorityEqual(currentExternal.packageAuthority, context.externalPackage, 'production guard');
  const authorization = readAndValidateCp060ProductionAuthorization({
    runDir: authority.runDir,
    sourceCreatedAuthorizationSha256: context.authorization.sha256,
    structuredPlanSha256: authority.plan.sha256,
    semanticPlanSha256: command.approvedSemanticPlanSha256!,
    preparedReviewSha256: command.approvedPreparedReviewSha256!,
    operatorInvocationSha256: context.invocation.sha256,
    executionId: context.invocation.value.execution_id,
    packageAuthority: context.externalPackage,
  });
  if (
    authorization.sha256 !== context.authorization.sha256 ||
    !Buffer.from(authorization.bytes).equals(Buffer.from(context.authorization.bytes))
  ) throw new AgentIdentityValidationError('operator production authorization changed during production');
  const prepared = readCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.preparedReview),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.preparedReviewSidecar),
    schema: PreparedReviewArtifactSchema,
    label: 'prepared-review.json',
    approvedSha256: command.approvedPreparedReviewSha256,
  });
  assertPreparedReviewBindings({
    authority,
    prepared: prepared.value,
    preparedSha256: prepared.sha256,
    externalPackage: context.externalPackage,
    approvedPreparedReviewSha256: command.approvedPreparedReviewSha256!,
  });
  const marker = readCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarkerSidecar),
    schema: ProductionAttemptMarkerSchema,
    label: 'production-attempt.json',
    approvedSha256: context.marker.sha256,
  });
  const livePrestate = readCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.livePrestateSidecar),
    schema: LivePrestateEvidenceSchema,
    label: 'live-prestate.json',
    approvedSha256: context.livePrestate.sha256,
  });
  if (JSON.stringify(marker.value) !== JSON.stringify(context.marker.value)) {
    throw new AgentIdentityValidationError('production-attempt marker content changed');
  }
  if (JSON.stringify(livePrestate.value) !== JSON.stringify(context.livePrestate.value)) {
    throw new AgentIdentityValidationError('live-prestate evidence content changed');
  }
  assertCp060PackageAuthorityEqual(marker.value.package_authority, context.externalPackage, 'production-attempt');
  assertCp060PackageAuthorityEqual(livePrestate.value.package_authority, context.externalPackage, 'live-prestate');
  if (
    marker.value.prepared_review_sha256 !== prepared.sha256 ||
    livePrestate.value.prepared_review_sha256 !== prepared.sha256 ||
    marker.value.live_prestate_sha256 !== livePrestate.sha256 ||
    marker.value.operator_invocation_sha256 !== context.invocation.sha256 ||
    livePrestate.value.operator_invocation_sha256 !== context.invocation.sha256 ||
    marker.value.production_authorization_sha256 !== authorization.sha256 ||
    livePrestate.value.production_authorization_sha256 !== authorization.sha256
  ) {
    throw new AgentIdentityValidationError('production attempt/live-prestate evidence chain is misbound');
  }
  if (
    strictRunFileHash(join(authority.runDir, 'plan.json'), 'plan.json') !== authority.plan.sha256 ||
    strictRunFileHash(join(authority.runDir, 'semantic-plan.json'), 'semantic-plan.json') !== command.approvedSemanticPlanSha256 ||
    strictRunFileHash(join(authority.runDir, 'runner-source.json'), 'runner-source.json') !== authority.runnerSource.sha256 ||
    strictRunFileHash(join(authority.runDir, 'frozen-markdown-baseline.json'), 'frozen-markdown-baseline.json') !== authority.frozenBaseline.sha256
  ) {
    throw new AgentIdentityValidationError('immutable production authority artifact changed');
  }
  assertCp060BoundRunnerFiles(authority.runnerSource.value);
  const frozenViolations = verifyFrozenMarkdownBaseline(authority.frozenBaseline.value, authority.targets.value);
  if (frozenViolations.length > 0) {
    throw new AgentIdentityValidationError(`production frozen-markdown guard failed: ${frozenViolations.join('; ')}`);
  }
  const prestateByName = new Map(livePrestate.value.projects.map(project => [project.project_name, project]));
  for (let index = 0; index < authority.plan.value.projects.length; index++) {
    const project = authority.plan.value.projects[index]!;
    const prestate = prestateByName.get(project.project_name as ApprovedAgentIdentityProject)!;
    assertCp060StableIdentity(project.db_path, project.source_file_identity, `${project.project_name} production guard`);
    const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
    try {
      const classification = classifyProjectState(connection, project);
      const expectedState = index < completedStructuredProjects ? 'APPLIED' : 'PENDING';
      if (classification.state !== expectedState) {
        throw new AgentIdentityValidationError(
          `${project.project_name}: production guard state is ${classification.state}, expected ${expectedState}`,
        );
      }
      if (phase === 'structured') {
        const inventory = logicalInventorySha256({
          db: connection.db,
          databaseKind: 'project',
          projectName: project.project_name as ApprovedAgentIdentityProject,
          projectUuid: project.project_uuid,
          structuredProject: project,
        });
        if (inventory !== prestate.logical_inventory_sha256) {
          throw new AgentIdentityValidationError(`${project.project_name}: live logical inventory drifted before semantic execution`);
        }
      }
    } finally {
      closeExactSnapshotConnection(connection);
    }
  }
  assertCp060StableIdentity(
    livePrestate.value.federation.db_path,
    livePrestate.value.federation.source_file_identity,
    'federation production guard',
  );
  const federation = openExistingDatabaseReadOnlyForVerification({
    path: livePrestate.value.federation.db_path,
    kind: 'federation',
  });
  try {
    const inventory = logicalInventorySha256({ db: federation.db, databaseKind: 'federation' });
    if (inventory !== livePrestate.value.federation.logical_inventory_sha256) {
      throw new AgentIdentityValidationError('federation logical inventory changed during production stage');
    }
  } finally {
    closeExactSnapshotConnection(federation);
  }
  if (phase === 'semantic-complete') {
    const semanticResultsBytes = readBytes(join(authority.runDir, 'semantic-results.json'), 'semantic-results.json');
    const semantic = verifySemanticDatabase({
      structuredPlanBytes: authority.planBytes,
      semanticPlanBytes: readBytes(join(authority.runDir, 'semantic-plan.json'), 'semantic-plan.json'),
      approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
      semanticResultsBytes,
      targetsBytes: authority.targetsBytes,
      snapshotsBytes: authority.snapshotsBytes,
      semanticExecutionInputBytes: authority.semanticExecutionInput.bytes,
      runnerSourceBytes: authority.runnerSource.bytes,
      documentaryContractBytes: authority.documentaryContract.bytes,
      frozenMarkdownBaselineBytes: authority.frozenBaseline.bytes,
      attemptDirectory: join(authority.runDir, 'results', 'semantic'),
    });
    if (!semantic.passed || semantic.recoveryRequiredActionIds.length !== 0) {
      throw new AgentIdentityValidationError('completed semantic authority drifted after governed execution');
    }
  }
}

async function applyProduction(
  command: ApplyCommand,
  authority: RunAuthority,
  internal: AgentIdentityCliInternalOptions,
  externalAuthority: Cp060ValidatedExternalAuthority,
): Promise<AgentIdentityCliResult> {
  // This gate proves artifact/path/source state, not OS-level writer exclusion.
  // The accepted manual continuous writer freeze remains a prerequisite.
  if ((process.env.SAMS_DEBUG ?? '').length > 0) {
    throw new AgentIdentityValidationError('production apply requires SAMS_DEBUG to be empty');
  }
  if (authority.runnerSource.value.authority_kind !== 'committed' || authority.runnerSource.value.dirty) {
    throw new AgentIdentityValidationError('production apply requires committed clean runner source authority');
  }
  assertCp060ProductionOrFixtureAuthority({
    plan: authority.plan.value,
    targets: authority.targets.value,
    runDir: authority.runDir,
    fixtureTestOnly: command.fixtureTestOnly,
  });
  const suppliedSemantic = assertProductionSemanticAuthority(command, authority);
  if (
    authority.externalAuthority.sha256 !== externalAuthority.artifact.sha256 ||
    !Buffer.from(authority.externalAuthority.bytes).equals(Buffer.from(externalAuthority.artifact.bytes))
  ) throw new AgentIdentityValidationError('run external-authority artifact differs from current source validation');
  const externalPackage = externalAuthority.packageAuthority;
  if (
    comparablePath(command.preparedReview!) !==
    comparablePath(join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.preparedReview))
  ) {
    throw new AgentIdentityValidationError('--prepared-review must identify the fixed run-dir prepared-review.json');
  }
  const prepared = readCp060CanonicalArtifactWithSidecar({
    path: command.preparedReview!,
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.preparedReviewSidecar),
    schema: PreparedReviewArtifactSchema,
    label: 'prepared-review.json',
    approvedSha256: command.approvedPreparedReviewSha256,
  });
  assertPreparedReviewBindings({
    authority,
    prepared: prepared.value,
    preparedSha256: prepared.sha256,
    externalPackage,
    approvedPreparedReviewSha256: command.approvedPreparedReviewSha256!,
  });
  assertCp060BoundRunnerFiles(authority.runnerSource.value);
  assertNoPriorProductionMutationEvidence(authority);

  const projectOrder = cp060PlanProjectOrder(authority.plan.value);
  const invocationValue = OperatorProductionInvocationSchema.parse({
    format_version: CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
    receipt_kind: 'cp060-operator-production-invocation',
    status: 'STARTED',
    execution_id: crypto.randomUUID(),
    created_at_cst: cp060CstTimestamp(),
    run_dir: authority.runDir,
    structured_plan_sha256: authority.plan.sha256,
    semantic_plan_sha256: command.approvedSemanticPlanSha256,
    prepared_review_sha256: prepared.sha256,
    package_authority: externalPackage,
    source_attempt_marker_precreated: false,
    retry_or_resume_permitted: false,
    authorization_boundary: 'This source-created invocation marker is non-authorizing; attached interactive TTY challenge confirmation is still required.',
    operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
  });
  const invocation = writeCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocation),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocationSidecar),
    value: invocationValue,
    schema: OperatorProductionInvocationSchema,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'invocation-created');

  // The production console is selected only after exact production binding or
  // complete disposable-fixture isolation has been established above.
  const productionConsole = cp060ProductionConsoleAfterAuthorityGate(command.fixtureTestOnly);
  assertAttachedInteractiveProductionConsole(productionConsole.terminal);
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'tty-validated');
  const challenge = createProductionChallenge({
    authority,
    command,
    invocation,
    preparedReviewSha256: prepared.sha256,
    packageAuthority: externalPackage,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'challenge-displayed');
  let response: string;
  try {
    response = await productionConsole.displayAndReadExactResponse({
      challenge: challenge.challenge,
      expectedResponse: challenge.expectedResponse,
      operatorPresenceLimit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
    });
  } catch (error) {
    throw new AgentIdentityValidationError(
      `CP-060 production challenge response could not be read from the attached source-owned console; no authorization or live database/path read occurred. ${CP060_TRUSTED_LOCAL_OPERATOR_LIMIT}`,
      { cause: error },
    );
  }
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'response-read');
  if (response !== challenge.expectedResponse) {
    throw new AgentIdentityValidationError(
      `CP-060 production challenge response did not exactly match the displayed case-sensitive value; no authorization or live database/path read occurred. ${CP060_TRUSTED_LOCAL_OPERATOR_LIMIT}`,
    );
  }

  const authorizationValue = OperatorProductionAuthorizationSchema.parse({
    format_version: CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    artifact_type: 'operator-production-authorization',
    status: 'AUTHORIZED',
    authorized_at_cst: cp060CstTimestamp(),
    run_dir: authority.runDir,
    execution_id: invocation.value.execution_id,
    structured_plan_sha256: authority.plan.sha256,
    semantic_plan_sha256: command.approvedSemanticPlanSha256,
    prepared_review_sha256: prepared.sha256,
    operator_invocation_sha256: invocation.sha256,
    package_authority: externalPackage,
    challenge_evidence: {
      algorithm: 'random-256-bit-nonce+canonical-sha256-binding-v1',
      response_format: `${CP060_PRODUCTION_RESPONSE_PREFIX} <challenge>`,
      nonce_sha256: challenge.nonceSha256,
      binding_sha256: challenge.bindingSha256,
      challenge_sha256: challenge.challengeSha256,
      exact_response_sha256: challenge.exactResponseSha256,
      exact_case_sensitive_response_matched: true,
    },
    operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
    authorization_scope: 'SOLE_CP060_PRODUCTION_STAGE_ONCE',
  });
  const createdAuthorization = writeCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorizationSidecar),
    value: authorizationValue,
    schema: OperatorProductionAuthorizationSchema,
  });
  const authorization = readAndValidateCp060ProductionAuthorization({
    runDir: authority.runDir,
    sourceCreatedAuthorizationSha256: createdAuthorization.sha256,
    structuredPlanSha256: authority.plan.sha256,
    semanticPlanSha256: command.approvedSemanticPlanSha256!,
    preparedReviewSha256: prepared.sha256,
    operatorInvocationSha256: invocation.sha256,
    executionId: invocation.value.execution_id,
    packageAuthority: externalPackage,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'authorization-created');

  // Approval is not a waiver of authority freshness. Recompute package/runtime,
  // run, semantic, prepared-review, and one-pass state before the first live
  // production database/path read.
  const postApprovalExternal = commandExternalAuthority(
    command,
    command.approvedSemanticPlanSha256!,
    internal,
  );
  if (
    postApprovalExternal.artifact.sha256 !== externalAuthority.artifact.sha256 ||
    !exactBytesEqual(postApprovalExternal.artifact.bytes, externalAuthority.artifact.bytes)
  ) throw new AgentIdentityValidationError('post-approval package/runtime authority differs from pre-challenge authority');
  assertCp060PackageAuthorityEqual(postApprovalExternal.packageAuthority, externalPackage, 'post-approval authority');
  const postApprovalAuthority = loadRunAuthority(
    command.plan,
    command.approvedPlanSha256,
    { validateLiveFileIdentities: false },
  );
  assertRunAuthorityUnchanged(authority, postApprovalAuthority);
  const postApprovalSemantic = assertProductionSemanticAuthority(command, postApprovalAuthority);
  if (!exactBytesEqual(postApprovalSemantic, suppliedSemantic)) {
    throw new AgentIdentityValidationError('post-approval semantic-plan bytes differ from pre-challenge authority');
  }
  const postApprovalPrepared = readCp060CanonicalArtifactWithSidecar({
    path: command.preparedReview!,
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.preparedReviewSidecar),
    schema: PreparedReviewArtifactSchema,
    label: 'prepared-review.json',
    approvedSha256: command.approvedPreparedReviewSha256,
  });
  assertPreparedReviewBindings({
    authority: postApprovalAuthority,
    prepared: postApprovalPrepared.value,
    preparedSha256: postApprovalPrepared.sha256,
    externalPackage,
    approvedPreparedReviewSha256: command.approvedPreparedReviewSha256!,
  });
  if (!exactBytesEqual(postApprovalPrepared.bytes, prepared.bytes)) {
    throw new AgentIdentityValidationError('post-approval prepared-review differs from pre-challenge authority');
  }
  assertCp060BoundRunnerFiles(postApprovalAuthority.runnerSource.value);
  assertNoPriorProductionMutationEvidence(postApprovalAuthority, {
    allowCurrentInvocationAndAuthorization: true,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'post-approval-authority-validated');

  const livePrestateValue = captureLivePrestate({
    authority: postApprovalAuthority,
    semanticPlanSha256: command.approvedSemanticPlanSha256!,
    preparedReviewSha256: postApprovalPrepared.sha256,
    operatorInvocationSha256: invocation.sha256,
    productionAuthorizationSha256: authorization.sha256,
    packageAuthority: externalPackage,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'post-approval-live-prestate-validated');
  const livePrestate = writeCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.livePrestateSidecar),
    value: livePrestateValue,
    schema: LivePrestateEvidenceSchema,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'live-prestate-created');

  const markerValue = ProductionAttemptMarkerSchema.parse({
    format_version: CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    artifact_type: 'production-attempt',
    status: 'STARTED',
    attempt_id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    run_dir: authority.runDir,
    project_order: projectOrder,
    structured_plan_sha256: authority.plan.sha256,
    semantic_plan_sha256: command.approvedSemanticPlanSha256,
    prepared_review_sha256: postApprovalPrepared.sha256,
    live_prestate_sha256: livePrestate.sha256,
    operator_invocation_sha256: invocation.sha256,
    production_authorization_sha256: authorization.sha256,
    producer: expectedProducerAuthority(authority),
    package_authority: externalPackage,
    operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
  });
  const marker = writeCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarkerSidecar),
    value: markerValue,
    schema: ProductionAttemptMarkerSchema,
  });
  readCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarkerSidecar),
    schema: ProductionAttemptMarkerSchema,
    label: 'production-attempt.json',
    approvedSha256: marker.sha256,
  });
  emitCp060FixtureProductionEvent(command.fixtureTestOnly, 'production-attempt-created');
  const context: ProductionGuardContext = {
    command,
    authority: postApprovalAuthority,
    externalPackage,
    externalAuthority,
    invocation,
    authorization,
    prepared: postApprovalPrepared,
    marker,
    livePrestate,
    internal,
  };

  const structuredResults: Array<{
    project_name: ApprovedAgentIdentityProject;
    result_path: string;
    result_sha256: string;
    outcome: 'APPLIED';
  }> = [];
  for (let index = 0; index < authority.plan.value.projects.length; index++) {
    const project = authority.plan.value.projects[index]!;
    await assertProductionGuard(context, `structured:${project.project_name}`, index, 'structured');
    const recorded = await applyProjectIdentity({
      planBytes: authority.planBytes,
      approvedPlanSha256: command.approvedPlanSha256,
      targetsBytes: authority.targetsBytes,
      snapshotsBytes: authority.snapshotsBytes,
      projectName: project.project_name,
      resultDirectory: join(authority.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
    });
    if (recorded.result.outcome !== 'APPLIED') {
      throw new AgentIdentityValidationError(`${project.project_name}: production structured apply was not fresh APPLIED`);
    }
    structuredResults.push({
      project_name: project.project_name as ApprovedAgentIdentityProject,
      result_path: recorded.path,
      result_sha256: strictRunFileHash(recorded.path, `${project.project_name} structured result`),
      outcome: 'APPLIED',
    });
  }

  await assertProductionGuard(context, 'structured-verify', 4, 'structured');
  const structuredVerification: ProductionStageEvidence['structured_verification'] = [];
  for (const project of authority.plan.value.projects) {
    const verification = await verifyStructuredProject({
      planBytes: authority.planBytes,
      approvedPlanSha256: command.approvedPlanSha256,
      targetsBytes: authority.targetsBytes,
      snapshotsBytes: authority.snapshotsBytes,
      projectName: project.project_name,
      resultDirectory: join(authority.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
    });
    if (!verification.passed || verification.identityState !== 'APPLIED') {
      throw new AgentIdentityValidationError(`${project.project_name}: production structured verification failed`);
    }
    structuredVerification.push({
      project_name: project.project_name as ApprovedAgentIdentityProject,
      identity_state: 'APPLIED',
      passed: true,
    });
  }

  await assertProductionGuard(context, 'semantic-start', 4, 'structured');
  const { executeCp060FreshSemanticMigration } = await import('../migration/agent-identity-semantic-executor.js');
  const semanticResults = await executeCp060FreshSemanticMigration({
    runDir: authority.runDir,
    approvedStructuredPlanSha256: command.approvedPlanSha256,
    approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
    beforeAction: async actionId => {
      await assertProductionGuard(context, `semantic:${actionId}`, 4, 'semantic-in-progress');
    },
  });
  const semanticResultsBytes = readBytes(join(authority.runDir, 'semantic-results.json'), 'semantic-results.json');
  const semanticResultsSha256 = sha256ExactBytes(semanticResultsBytes);
  if (semanticResults.results.length !== authority.semanticExecutionInput.value.ordered_actions.length) {
    throw new AgentIdentityValidationError('production semantic execution did not produce exactly one result per ordered action');
  }

  await assertProductionGuard(context, 'semantic-verify', 4, 'semantic-complete');
  const semanticVerification = verifySemanticDatabase({
    structuredPlanBytes: authority.planBytes,
    semanticPlanBytes: suppliedSemantic,
    approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
    semanticResultsBytes,
    targetsBytes: authority.targetsBytes,
    snapshotsBytes: authority.snapshotsBytes,
    semanticExecutionInputBytes: authority.semanticExecutionInput.bytes,
    runnerSourceBytes: authority.runnerSource.bytes,
    documentaryContractBytes: authority.documentaryContract.bytes,
    frozenMarkdownBaselineBytes: authority.frozenBaseline.bytes,
    attemptDirectory: join(authority.runDir, 'results', 'semantic'),
  });
  if (!semanticVerification.passed) {
    throw new AgentIdentityValidationError(`production semantic verification failed: ${semanticVerification.violations.join('; ')}`);
  }
  if (semanticVerification.recoveryRequiredActionIds.length !== 0) {
    throw new AgentIdentityValidationError('production semantic verification unexpectedly requested recovery');
  }

  await assertProductionGuard(context, 'full', 4, 'semantic-complete');
  const stateModelRoot = authority.targets.value.projects.find(project => project.project_name === 'state-model')!.project_root;
  const full = await verifyCp060Full({
    planBytes: authority.planBytes,
    approvedPlanSha256: command.approvedPlanSha256,
    targetsBytes: authority.targetsBytes,
    snapshotsBytes: authority.snapshotsBytes,
    semanticPlanBytes: suppliedSemantic,
    approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
    semanticExecutionInputBytes: authority.semanticExecutionInput.bytes,
    runnerSourceBytes: authority.runnerSource.bytes,
    documentaryContractBytes: authority.documentaryContract.bytes,
    semanticResultsBytes,
    frozenMarkdownBaselineBytes: authority.frozenBaseline.bytes,
    resultDirectory: join(authority.runDir, 'results', 'structured'),
    rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
    stateModelRoot,
    attemptDirectory: join(authority.runDir, 'results', 'semantic'),
  });
  await assertProductionGuard(context, 'write-full-evidence', 4, 'semantic-complete');
  const fullEvidenceValue = ProductionFullEvidenceSchema.parse({
    ...full,
    external_authority_sha256: externalAuthority.artifact.sha256,
    operator_invocation_sha256: invocation.sha256,
    production_authorization_sha256: authorization.sha256,
    package_authority: externalPackage,
    operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
  });
  const fullEvidence = writeCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.fullEvidence),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.fullEvidenceSidecar),
    value: fullEvidenceValue,
    schema: ProductionFullEvidenceSchema,
  });

  await assertProductionGuard(context, 'write-production-stage', 4, 'semantic-complete');
  const productionStage = ProductionStageEvidenceSchema.parse({
    format_version: CP060_PRODUCTION_CONTRACT_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    artifact_type: 'production-stage',
    status: 'PASS',
    attempt_id: marker.value.attempt_id,
    started_at: marker.value.created_at,
    completed_at: new Date().toISOString(),
    run_dir: authority.runDir,
    project_order: projectOrder,
    structured_plan_sha256: authority.plan.sha256,
    semantic_plan_sha256: command.approvedSemanticPlanSha256,
    prepared_review_sha256: prepared.sha256,
    production_attempt_sha256: marker.sha256,
    live_prestate_sha256: livePrestate.sha256,
    operator_invocation_sha256: invocation.sha256,
    production_authorization_sha256: authorization.sha256,
    runner_source_sha256: authority.runnerSource.sha256,
    package_authority: externalPackage,
    operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
    structured_results: structuredResults,
    structured_verification: structuredVerification,
    semantic_results_sha256: semanticResultsSha256,
    semantic_verification: {
      passed: true,
      violations: [],
      recovery_required_action_ids: [],
    },
    full_verification_sha256: fullEvidence.sha256,
  });
  const productionEvidence = writeCp060CanonicalArtifactWithSidecar({
    path: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.productionStage),
    sidecarPath: join(authority.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.productionStageSidecar),
    value: productionStage,
    schema: ProductionStageEvidenceSchema,
  });
  return {
    command: 'apply',
    status: 'PASS',
    details: {
      stage: 'production',
      production_stage_sha256: productionEvidence.sha256,
      full_verification_sha256: fullEvidence.sha256,
      semantic_results_sha256: semanticResultsSha256,
      external_authority_sha256: externalAuthority.artifact.sha256,
      operator_invocation_sha256: invocation.sha256,
      production_authorization_sha256: authorization.sha256,
      operator_presence_limit: CP060_TRUSTED_LOCAL_OPERATOR_LIMIT,
      project_order: projectOrder,
    },
  };
}

async function apply(
  command: ApplyCommand,
  internal: AgentIdentityCliInternalOptions,
): Promise<AgentIdentityCliResult> {
  if (command.stage === 'production') {
    // Source-owned external/package/runtime and immutable run validation occur
    // before the invocation marker and TTY challenge. Live file identities and
    // database contents are deliberately deferred until after authorization.
    const external = commandExternalAuthority(command, command.approvedSemanticPlanSha256!, internal);
    const authority = loadRunAuthority(
      command.plan,
      command.approvedPlanSha256,
      { validateLiveFileIdentities: false },
    );
    return applyProduction(command, authority, internal, external);
  }
  const authority = loadRunAuthority(command.plan, command.approvedPlanSha256);
  assertCp060FixtureOnlyAuthority({
    plan: authority.plan.value,
    targets: authority.targets.value,
    runDir: authority.runDir,
  });
  if (command.stage === 'semantic') {
    if ((process.env.SAMS_DEBUG ?? '').length > 0) {
      throw new AgentIdentityValidationError('semantic apply requires SAMS_DEBUG to be empty');
    }
    const suppliedSemantic = readBytes(command.semanticPlan!, 'semantic-plan.json');
    if (
      sha256ExactBytes(suppliedSemantic) !== command.approvedSemanticPlanSha256 ||
      !Buffer.from(suppliedSemantic).equals(Buffer.from(readBytes(join(authority.runDir, 'semantic-plan.json'), 'run semantic plan')))
    ) {
      throw new AgentIdentityValidationError('semantic apply authority differs from the exact immutable run copy');
    }
    const { executeCp060SemanticMigration } = await import('../migration/agent-identity-semantic-executor.js');
    const results = await executeCp060SemanticMigration({
      runDir: authority.runDir,
      approvedStructuredPlanSha256: command.approvedPlanSha256,
      approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
    });
    return { command: 'apply', status: 'PASS', details: results };
  }
  const recorded = await applyProjectIdentity({
    planBytes: authority.planBytes,
    approvedPlanSha256: command.approvedPlanSha256,
    targetsBytes: authority.targetsBytes,
    snapshotsBytes: authority.snapshotsBytes,
    projectName: command.project!,
    resultDirectory: join(authority.runDir, 'results', 'structured'),
    rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
  });
  return { command: 'apply', status: 'PASS', details: recorded };
}

async function rollback(command: RollbackCommand): Promise<AgentIdentityCliResult> {
  const authority = loadRunAuthority(command.plan, command.approvedPlanSha256);
  assertCp060FixtureOnlyAuthority({
    plan: authority.plan.value,
    targets: authority.targets.value,
    runDir: authority.runDir,
  });
  const recorded = await rollbackProjectIdentity({
    planBytes: authority.planBytes,
    approvedPlanSha256: command.approvedPlanSha256,
    targetsBytes: authority.targetsBytes,
    snapshotsBytes: authority.snapshotsBytes,
    projectName: command.project,
    resultDirectory: join(authority.runDir, 'rollback-results'),
  });
  return { command: 'rollback', status: 'PASS', details: recorded };
}

async function verify(command: VerifyCommand): Promise<AgentIdentityCliResult> {
  let authority: RunAuthority;
  try {
    authority = loadRunAuthority(command.plan, command.approvedPlanSha256);
  } catch (error) {
    // CP-stm-091 C7.6: neither PASS nor FAIL, and no verify artifact is written.
    if (error instanceof Cp060HistoricalContractError) return { command: 'verify', status: 'HISTORICAL_CONTRACT', details: error.contract };
    throw error;
  }
  const plan = authority.plan.value;
  if (command.stage === 'full') {
    const semanticPlanBytes = readBytes(command.semanticPlan!, 'semantic-plan.json');
    if (
      sha256ExactBytes(semanticPlanBytes) !== command.approvedSemanticPlanSha256 ||
      !Buffer.from(semanticPlanBytes).equals(Buffer.from(readBytes(join(authority.runDir, 'semantic-plan.json'), 'run semantic plan')))
    ) {
      throw new AgentIdentityValidationError('Full semantic-plan authority mismatch');
    }
    const stateModelRoot = parseTargetsManifest(authority.targetsBytes).value.projects.find(
      project => project.project_name === 'state-model',
    )!.project_root;
    const verification = await verifyCp060Full({
      planBytes: authority.planBytes,
      approvedPlanSha256: command.approvedPlanSha256,
      targetsBytes: authority.targetsBytes,
      snapshotsBytes: authority.snapshotsBytes,
      semanticPlanBytes,
      approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
      semanticExecutionInputBytes: readBytes(join(authority.runDir, 'semantic-execution-input.json'), 'semantic execution input'),
      runnerSourceBytes: readBytes(join(authority.runDir, 'runner-source.json'), 'runner source'),
      documentaryContractBytes: readBytes(join(authority.runDir, 'documentary-contract.json'), 'documentary contract'),
      semanticResultsBytes: readBytes(join(authority.runDir, 'semantic-results.json'), 'semantic results'),
      frozenMarkdownBaselineBytes: readBytes(join(authority.runDir, 'frozen-markdown-baseline.json'), 'frozen baseline'),
      resultDirectory: join(authority.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
      stateModelRoot,
      attemptDirectory: join(authority.runDir, 'results', 'semantic'),
    });
    writeExactArtifactAtomically(
      join(authority.runDir, 'verify', 'verify-full.json'),
      serializeDeterministicJson(verification),
    );
    return { command: 'verify', status: 'PASS', details: verification };
  }

  const structured: StructuredVerificationResult[] = [];
  for (const project of plan.projects) {
    const verifier = command.stage === 'structured' ? verifyStructuredProject : verifyFullStructuredProject;
    structured.push(await verifier({
      planBytes: authority.planBytes,
      approvedPlanSha256: command.approvedPlanSha256,
      targetsBytes: authority.targetsBytes,
      snapshotsBytes: authority.snapshotsBytes,
      projectName: project.project_name,
      resultDirectory: join(authority.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
    }));
  }
  if (structured.some(result => !result.passed)) {
    throw new AgentIdentityValidationError('structured verification failed for one or more projects');
  }

  let semantic: ReturnType<typeof verifySemanticDatabase> | null = null;
  let semanticPlanSha256: string | null = null;
  let semanticResultsSha256: string | null = null;
  if (command.stage === 'semantic') {
    const semanticPlanBytes = readBytes(command.semanticPlan!, 'semantic-plan.json');
    const runSemanticBytes = readBytes(join(authority.runDir, 'semantic-plan.json'), 'run semantic-plan.json');
    if (
      sha256ExactBytes(semanticPlanBytes) !== command.approvedSemanticPlanSha256 ||
      !Buffer.from(runSemanticBytes).equals(Buffer.from(semanticPlanBytes))
    ) {
      throw new AgentIdentityValidationError('semantic-plan authority differs from immutable run copy');
    }
    const semanticResultsBytes = readBytes(join(authority.runDir, 'semantic-results.json'), 'semantic-results.json');
    semantic = verifySemanticDatabase({
      structuredPlanBytes: authority.planBytes,
      semanticPlanBytes,
      approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
      semanticResultsBytes,
      targetsBytes: authority.targetsBytes,
      snapshotsBytes: authority.snapshotsBytes,
      semanticExecutionInputBytes: readBytes(join(authority.runDir, 'semantic-execution-input.json'), 'semantic execution input'),
      runnerSourceBytes: readBytes(join(authority.runDir, 'runner-source.json'), 'runner source'),
      documentaryContractBytes: readBytes(join(authority.runDir, 'documentary-contract.json'), 'documentary contract'),
      frozenMarkdownBaselineBytes: readBytes(join(authority.runDir, 'frozen-markdown-baseline.json'), 'frozen baseline'),
      attemptDirectory: join(authority.runDir, 'results', 'semantic'),
    });
    if (!semantic.passed) {
      throw new AgentIdentityValidationError(`semantic verification failed: ${semantic.violations.join('; ')}`);
    }
    semanticPlanSha256 = sha256ExactBytes(semanticPlanBytes);
    semanticResultsSha256 = sha256ExactBytes(semanticResultsBytes);
  }

  const verification = {
    format_version: AGENT_IDENTITY_VERIFY_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    stage: command.stage,
    generated_at: new Date().toISOString(),
    structured_plan_sha256: command.approvedPlanSha256,
    semantic_plan_sha256: semanticPlanSha256,
    semantic_results_sha256: semanticResultsSha256,
    structured,
    semantic,
    status: 'PASS' as const,
  };
  writeExactArtifactAtomically(
    join(authority.runDir, 'verify', `verify-${command.stage}.json`),
    serializeDeterministicJson(verification),
  );
  return { command: 'verify', status: 'PASS', details: verification };
}

export interface Cp060AgentIdentityInternalTestAuthority {
  /** Existing exact-realpath root containing every disposable target/run artifact. */
  fixtureRoot: string;
}

function pathIsWithinInternalFixtureRoot(fixtureRoot: string, candidatePath: string): boolean {
  const relativePath = relative(comparablePath(fixtureRoot), comparablePath(candidatePath));
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

function assertInternalFixturePath(fixtureRoot: string, candidatePath: string, label: string): void {
  if (!pathIsWithinInternalFixtureRoot(fixtureRoot, candidatePath)) {
    throw new AgentIdentityValidationError(`${label} must remain inside the authorized disposable fixture root`);
  }
}

function resolveInternalFixtureRoot(input: Cp060AgentIdentityInternalTestAuthority): string {
  if (!isAbsolute(input.fixtureRoot)) {
    throw new AgentIdentityValidationError('internal test fixture root must be absolute');
  }
  const supplied = comparablePath(input.fixtureRoot);
  const actual = comparablePath(realpathSync.native(input.fixtureRoot));
  if (supplied !== actual || !lstatSync(actual).isDirectory()) {
    throw new AgentIdentityValidationError('internal test fixture root must be an existing exact-realpath directory');
  }
  for (const productionRoot of Object.values(CP060_PRODUCTION_PROJECT_ROOTS)) {
    if (
      pathIsWithinInternalFixtureRoot(actual, productionRoot) ||
      pathIsWithinInternalFixtureRoot(comparablePath(productionRoot), actual)
    ) {
      throw new AgentIdentityValidationError('internal test fixture root overlaps an approved production root');
    }
  }
  return actual;
}

function assertAgentIdentityInternalTestCommand(
  fixtureRoot: string,
  command: AgentIdentityCliCommand,
  internal: AgentIdentityCliInternalOptions,
): void {
  if (command.command === 'prepare') {
    assertInternalFixturePath(fixtureRoot, command.targets, 'internal prepare targets');
    assertInternalFixturePath(fixtureRoot, command.semanticPlan, 'internal prepare semantic plan');
    assertInternalFixturePath(fixtureRoot, command.runDir, 'internal prepare run directory');
    if (internal.documentaryDeployedConfigRootForPrepare) {
      assertInternalFixturePath(
        fixtureRoot,
        internal.documentaryDeployedConfigRootForPrepare,
        'internal prepare deployed-config root',
      );
    }
    if (existsSync(command.targets)) {
      const targets = parseTargetsManifest(readBytes(command.targets, 'internal test targets')).value;
      for (const project of targets.projects) {
        assertInternalFixturePath(fixtureRoot, project.project_root, `${project.project_name} fixture project root`);
        assertInternalFixturePath(fixtureRoot, project.db_path, `${project.project_name} fixture database`);
      }
      assertInternalFixturePath(fixtureRoot, targets.federation_db_path, 'fixture federation database');
    }
    return;
  }

  assertInternalFixturePath(fixtureRoot, command.plan, 'internal test plan');
  if (command.command === 'apply' && command.stage === 'production' && !command.fixtureTestOnly) {
    throw new AgentIdentityValidationError('internal test authority rejects non-fixture production apply');
  }
  if ('semanticPlan' in command && command.semanticPlan) {
    assertInternalFixturePath(fixtureRoot, command.semanticPlan, 'internal test semantic plan');
  }
  if (command.command === 'apply' && command.preparedReview) {
    assertInternalFixturePath(fixtureRoot, command.preparedReview, 'internal test prepared review');
  }
  if (!existsSync(command.plan)) return;

  let authority: Pick<RunAuthority, 'runDir' | 'plan' | 'targets'>;
  try {
    authority = loadRunAuthority(command.plan, command.approvedPlanSha256, {
      validateLiveFileIdentities: false,
    });
  } catch (error) {
    if (!(error instanceof Cp060HistoricalContractError)) throw error;
    // CP-stm-091 C7.6: loadRunAuthority stops a historical run after its plan digest and run bindings are checked.
    // It must still be a fixture run before this authority dispatches the command that reports the refusal.
    const runDir = realpathSync.native(dirname(command.plan));
    authority = {
      runDir,
      plan: parseStructuredPlan(readBytes(command.plan, 'plan.json')),
      targets: parseTargetsManifest(readBytes(join(runDir, 'targets.json'), 'run targets.json')),
    };
  }
  assertInternalFixturePath(fixtureRoot, authority.runDir, 'internal test run directory');
  assertCp060FixtureOnlyAuthority({
    plan: authority.plan.value,
    targets: authority.targets.value,
    runDir: authority.runDir,
  });
}

async function executeAgentIdentityCliForInternalTest(
  fixtureRoot: string,
  command: AgentIdentityCliCommand,
  internal: AgentIdentityCliInternalOptions = {},
): Promise<AgentIdentityCliResult> {
  assertAgentIdentityInternalTestCommand(fixtureRoot, command, internal);
  if (command.command === 'prepare') return prepare(command, internal);
  if (command.command === 'apply') return apply(command, internal);
  if (command.command === 'rollback') return rollback(command);
  return verify(command);
}

type AgentIdentityInternalTestExecutor = (
  command: AgentIdentityCliCommand,
  internal?: AgentIdentityCliInternalOptions,
) => Promise<AgentIdentityCliResult>;

/**
 * Explicit module-only authority for disposable regression fixtures.
 *
 * This callback is intentionally not exposed through argv, environment, or a
 * user-selectable mode. Production/live CLI entrypoints never call it.
 */
export async function withCp060AgentIdentityInternalTestAuthority<T>(
  authority: Cp060AgentIdentityInternalTestAuthority,
  operation: (execute: AgentIdentityInternalTestExecutor) => Promise<T>,
): Promise<T> {
  const fixtureRoot = resolveInternalFixtureRoot(authority);
  return operation((command, internal = {}) =>
    executeAgentIdentityCliForInternalTest(fixtureRoot, command, internal));
}

/** Permanently retired public execution surface. */
export async function runAgentIdentityCli(
  _command?: AgentIdentityCliCommand,
  _internal: AgentIdentityCliInternalOptions = {},
): Promise<never> {
  throw new AgentIdentityValidationError(CP060_CLI_RETIRED_MESSAGE);
}

export async function main(_argv: readonly string[] = process.argv.slice(2)): Promise<never> {
  // This guard intentionally precedes parsing, reads, DB opens, and writes.
  return runAgentIdentityCli();
}

if (import.meta.main) {
  main().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = error instanceof AgentIdentityValidationError ? 3 : 1;
  });
}
