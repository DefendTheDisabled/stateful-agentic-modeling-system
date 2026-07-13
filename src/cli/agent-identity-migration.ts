/**
 * CP-060 one-time agent identity migration CLI.
 *
 * This module is deliberately import-safe and is never registered with SAMS startup.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_REPRESENTATIVE,
  AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION,
  AGENT_IDENTITY_VERIFY_FORMAT_VERSION,
  APPROVED_AGENT_IDENTITY_PROJECTS,
  RehearsalReportSchema,
  SnapshotsManifestSchema,
  AgentIdentityValidationError,
  applyProjectIdentity,
  buildStructuredPlan,
  captureCp060LogicalInventory,
  captureCp060StableFileIdentity,
  captureFrozenMarkdownBaseline,
  captureRunnerSourceManifest,
  compileCp060DocumentaryContractManifest,
  cp060ExecutingSourceRoot,
  compileSemanticExecutionInput,
  parseRehearsalReport,
  parseDocumentaryContractManifest,
  parseRunnerSourceManifest,
  parseSemanticPlan,
  parseStructuredPlan,
  parseTargetsManifest,
  preflightSemanticPlanDatabases,
  readProtectedSessionAgentPreimages,
  renderSemanticPlanMarkdown,
  rollbackProjectIdentity,
  runRepresentativeRehearsal,
  serializeDeterministicJson,
  serializeFrozenMarkdownBaseline,
  sha256ExactBytes,
  verifySemanticDatabase,
  validateSemanticPlanAgainstTargets,
  verifyCp060Full,
  verifyFullStructuredProject,
  verifyStructuredProject,
  writeExactArtifactAtomically,
  type RehearsalReport,
  type ApprovedAgentIdentityProject,
  type SnapshotsManifest,
  type StructuredVerificationResult,
} from '../migration/agent-identity.js';
import {
  closeExactSnapshotConnection,
  createExactSnapshot,
  openExistingDatabaseReadOnlyForVerification,
} from '../migration/exact-snapshot.js';

type PrepareCommand = {
  command: 'prepare';
  targets: string;
  semanticPlan: string;
  approvedSemanticPlanSha256: string;
  runDir: string;
};
type ApplyCommand = {
  command: 'apply';
  plan: string;
  approvedPlanSha256: string;
  stage: 'structured' | 'semantic';
  project?: string;
  semanticPlan?: string;
  approvedSemanticPlanSha256?: string;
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
  live: true;
};

export type AgentIdentityCliCommand = PrepareCommand | ApplyCommand | VerifyCommand | RollbackCommand;

export interface AgentIdentityCliResult {
  command: AgentIdentityCliCommand['command'];
  status: 'PASS';
  details: unknown;
}

export interface AgentIdentityCliInternalOptions {
  /** Test/prepare-only candidate source authority; never accepted by apply. */
  allowCandidateSourceForPrepare?: boolean;
  /** Disposable-test-only deployed config root; no public CLI flag exists. */
  documentaryDeployedConfigRootForPrepare?: string;
}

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
  const flags = parseFlags(tokens, new Set(['--live']));

  if (command === 'prepare') {
    assertAllowed(flags, new Set([
      '--targets', '--semantic-plan', '--approve-semantic-plan-sha256', '--run-dir',
    ]));
    return {
      command,
      targets: resolve(requiredString(flags, '--targets')),
      semanticPlan: resolve(requiredString(flags, '--semantic-plan')),
      approvedSemanticPlanSha256: requireHash(
        requiredString(flags, '--approve-semantic-plan-sha256'),
        '--approve-semantic-plan-sha256',
      ),
      runDir: resolve(requiredString(flags, '--run-dir')),
    };
  }

  if (command === 'apply') {
    assertAllowed(flags, new Set([
      '--plan', '--approve-plan-sha256', '--stage', '--project', '--live',
      '--semantic-plan', '--approve-semantic-plan-sha256',
    ]));
    if (flags.get('--live') !== true) {
      throw new AgentIdentityValidationError('apply requires explicit --live');
    }
    const stage = requiredString(flags, '--stage');
    if (stage !== 'structured' && stage !== 'semantic') {
      throw new AgentIdentityValidationError('apply --stage must be structured or semantic');
    }
    const project = flags.get('--project');
    const semanticPlan = flags.get('--semantic-plan');
    const semanticDigest = flags.get('--approve-semantic-plan-sha256');
    if (stage === 'structured') {
      if (typeof project !== 'string') throw new AgentIdentityValidationError('structured apply requires --project');
      if (semanticPlan !== undefined || semanticDigest !== undefined) {
        throw new AgentIdentityValidationError('structured apply rejects semantic-plan flags');
      }
    } else {
      if (project !== undefined) throw new AgentIdentityValidationError('semantic apply rejects --project');
      if (typeof semanticPlan !== 'string' || typeof semanticDigest !== 'string') {
        throw new AgentIdentityValidationError('semantic apply requires both semantic-plan flags');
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
      live: true,
    };
  }

  if (command === 'rollback') {
    assertAllowed(flags, new Set(['--plan', '--approve-plan-sha256', '--project', '--live']));
    if (flags.get('--live') !== true) throw new AgentIdentityValidationError('rollback requires explicit --live');
    return {
      command: 'rollback',
      plan: resolve(requiredString(flags, '--plan')),
      approvedPlanSha256: requireHash(requiredString(flags, '--approve-plan-sha256'), '--approve-plan-sha256'),
      project: requiredString(flags, '--project'),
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

function readBytes(path: string, label: string): Uint8Array {
  if (!existsSync(path)) throw new AgentIdentityValidationError(`${label} does not exist: ${path}`);
  return readFileSync(path);
}

function markdownPathForSemanticPlan(path: string): string {
  return path.endsWith('.json') ? `${path.slice(0, -5)}.md` : `${path}.md`;
}

function makeRunDirectories(runDir: string): void {
  mkdirSync(runDir);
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

async function prepare(
  command: PrepareCommand,
  internal: AgentIdentityCliInternalOptions,
): Promise<AgentIdentityCliResult> {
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

  makeRunDirectories(command.runDir);
  let complete = false;
  try {
    writeExactArtifactAtomically(join(command.runDir, 'targets.json'), targetsBytes);
    writeExactArtifactAtomically(join(command.runDir, 'semantic-plan.json'), semanticBytes);
    writeExactArtifactAtomically(
      join(command.runDir, 'semantic-plan.sha256'),
      digestSidecarBytes(command.approvedSemanticPlanSha256),
    );
    writeExactArtifactAtomically(join(command.runDir, 'semantic-plan.md'), renderedMarkdown);
    writeExactArtifactAtomically(join(command.runDir, 'documentary-contract.json'), documentaryContract.bytes);

    const runnerSource = captureRunnerSourceManifest({
      sourceRoot: resolve(import.meta.dir, '..', '..'),
      allowCandidate: internal.allowCandidateSourceForPrepare === true,
    });
    writeExactArtifactAtomically(join(command.runDir, 'runner-source.json'), runnerSource.bytes);
    const frozenBaseline = captureFrozenMarkdownBaseline(targetsArtifact.value);
    const frozenBytes = serializeFrozenMarkdownBaseline(frozenBaseline);
    writeExactArtifactAtomically(join(command.runDir, 'frozen-markdown-baseline.json'), frozenBytes);

    const forbiddenLiveDirectories = targetsArtifact.value.projects.map(project => project.project_root);
    const projectSnapshots: SnapshotsManifest['projects'] = [];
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
    writeExactArtifactAtomically(
      join(command.runDir, 'semantic-execution-input.json'),
      semanticExecutionInput.bytes,
    );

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
    writeExactArtifactAtomically(join(command.runDir, 'rehearsal', 'rehearsal-report.json'), rehearsalBytes);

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
    complete = true;
    return {
      command: 'prepare',
      status: 'PASS',
      details: {
        run_dir: command.runDir,
        plan_sha256: planArtifact.sha256,
        semantic_plan_sha256: semanticArtifact.sha256,
        semantic_execution_input_sha256: semanticExecutionInput.sha256,
        runner_source_sha256: runnerSource.sha256,
        snapshots: 5,
        semantic_preflight: 'PASS',
        rehearsal: 'PASS',
      },
    };
  } finally {
    if (!complete) {
      try { rmSync(command.runDir, { recursive: true, force: true }); } catch { /* preserve primary failure */ }
    }
  }
}

interface RunAuthority {
  runDir: string;
  planBytes: Uint8Array;
  plan: ReturnType<typeof parseStructuredPlan>;
  targetsBytes: Uint8Array;
  snapshotsBytes: Uint8Array;
  report: RehearsalReport;
}

function loadRunAuthority(planPath: string, approvedPlanSha256: string): RunAuthority {
  if (basename(planPath) !== 'plan.json') {
    throw new AgentIdentityValidationError('--plan must identify the canonical run-dir plan.json');
  }
  const runDir = dirname(planPath);
  const planBytes = readBytes(planPath, 'plan.json');
  if (sha256ExactBytes(planBytes) !== approvedPlanSha256) {
    throw new AgentIdentityValidationError('plan bytes do not match the approved digest');
  }
  const plan = parseStructuredPlan(planBytes);
  const targetsBytes = readBytes(join(runDir, 'targets.json'), 'run targets.json');
  const snapshotsBytes = readBytes(join(runDir, 'snapshots.json'), 'run snapshots.json');
  const reportBytes = readBytes(
    join(runDir, 'rehearsal', 'rehearsal-report.json'),
    'rehearsal PASS report',
  );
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
  const runnerSource = parseRunnerSourceManifest(readBytes(join(runDir, 'runner-source.json'), 'runner-source.json'));
  const documentaryContract = parseDocumentaryContractManifest(
    readBytes(join(runDir, 'documentary-contract.json'), 'documentary-contract.json'),
  );
  if (documentaryContract.sha256 !== plan.value.documentary_contract_sha256) {
    throw new AgentIdentityValidationError('documentary contract does not match approved plan');
  }
  if (runnerSource.value.authority_kind === 'committed') {
    const currentSource = captureRunnerSourceManifest({
      sourceRoot: cp060ExecutingSourceRoot(),
      allowCandidate: false,
    });
    if (currentSource.sha256 !== runnerSource.sha256) {
      throw new AgentIdentityValidationError('current executing repository differs from committed clean runner source authority');
    }
  }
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
  return { runDir, planBytes, plan, targetsBytes, snapshotsBytes, report: reportArtifact.value };
}

async function apply(command: ApplyCommand): Promise<AgentIdentityCliResult> {
  const authority = loadRunAuthority(command.plan, command.approvedPlanSha256);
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
  const authority = loadRunAuthority(command.plan, command.approvedPlanSha256);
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

export async function runAgentIdentityCli(
  command: AgentIdentityCliCommand,
  internal: AgentIdentityCliInternalOptions = {},
): Promise<AgentIdentityCliResult> {
  if (command.command === 'prepare') return prepare(command, internal);
  if (command.command === 'apply') return apply(command);
  if (command.command === 'rollback') return rollback(command);
  return verify(command);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<AgentIdentityCliResult> {
  const result = await runAgentIdentityCli(parseAgentIdentityCliArgs(argv));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

if (import.meta.main) {
  main().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = error instanceof AgentIdentityValidationError ? 3 : 1;
  });
}
