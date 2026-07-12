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
import { z } from 'zod';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_REPRESENTATIVE,
  AGENT_IDENTITY_SNAPSHOTS_FORMAT_VERSION,
  APPROVED_AGENT_IDENTITY_PROJECTS,
  FULL_STAGE_DOCUMENT_EVIDENCE_KEYS,
  FullStageDocumentEvidenceSchema,
  RehearsalReportSchema,
  SnapshotsManifestSchema,
  AgentIdentityValidationError,
  applyProjectIdentity,
  buildStructuredPlan,
  parseRehearsalReport,
  parseSemanticPlan,
  parseStructuredPlan,
  parseTargetsManifest,
  preflightSemanticPlanDatabases,
  renderSemanticPlanMarkdown,
  rollbackProjectIdentity,
  runRepresentativeRehearsal,
  serializeDeterministicJson,
  sha256ExactBytes,
  verifySemanticDatabase,
  validateSemanticPlanAgainstTargets,
  verifyFullStageDocumentEvidence,
  verifyFullStructuredProject,
  verifyStructuredProject,
  writeExactArtifactAtomically,
  type RehearsalReport,
  type ApprovedAgentIdentityProject,
  type SnapshotsManifest,
  type StructuredVerificationResult,
} from '../migration/agent-identity.js';
import { createExactSnapshot } from '../migration/exact-snapshot.js';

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
  project: string;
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

const verificationHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const priorSemanticPassArtifactSchema = z.object({
  format_version: z.literal(1),
  migration_id: z.literal(AGENT_IDENTITY_MIGRATION_ID),
  stage: z.literal('semantic'),
  plan_sha256: verificationHashSchema,
  semantic_plan_sha256: verificationHashSchema,
  passed: z.literal(true),
  structured: z.array(z.object({
    passed: z.literal(true),
    projectName: z.enum(APPROVED_AGENT_IDENTITY_PROJECTS),
    identityState: z.literal('APPLIED'),
    violations: z.array(z.string()).length(0),
    classification: z.unknown(),
    affinity: z.array(z.unknown()),
    rawProvenance: z.array(z.unknown()),
  }).strict()).length(APPROVED_AGENT_IDENTITY_PROJECTS.length),
  semantic: z.object({
    passed: z.literal(true),
    semanticPlanSha256: verificationHashSchema,
    violations: z.array(z.string()).length(0),
    recoveryRequiredActionIds: z.array(z.string()).length(0),
  }).strict(),
  document_evidence_requirements: z.array(z.string()).length(0),
  document_evidence: z.null(),
}).strict().superRefine((artifact, context) => {
  const projectNames = artifact.structured.map(result => result.projectName);
  if (
    new Set(projectNames).size !== APPROVED_AGENT_IDENTITY_PROJECTS.length ||
    APPROVED_AGENT_IDENTITY_PROJECTS.some(projectName => !projectNames.includes(projectName))
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'prior semantic PASS must contain one structured result for every approved project',
    });
  }
});

export type AgentIdentityCliCommand = PrepareCommand | ApplyCommand | VerifyCommand | RollbackCommand;

export interface AgentIdentityCliResult {
  command: AgentIdentityCliCommand['command'];
  status: 'PASS';
  details: unknown;
}

const HASH_RE = /^[a-f0-9]{64}$/u;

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

  if (command === 'apply' || command === 'rollback') {
    assertAllowed(flags, new Set(['--plan', '--approve-plan-sha256', '--project', '--live']));
    if (flags.get('--live') !== true) {
      throw new AgentIdentityValidationError(`${command} requires explicit --live`);
    }
    return {
      command,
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
    'snapshots', 'results', 'rollback-results', 'rehearsal',
    'rehearsal/results', 'rehearsal/rollback-results', 'verify',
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

async function prepare(command: PrepareCommand): Promise<AgentIdentityCliResult> {
  const targetsBytes = readBytes(command.targets, 'targets.json');
  const targetsArtifact = parseTargetsManifest(targetsBytes);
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

    const forbiddenLiveDirectories = targetsArtifact.value.projects.map(project => project.project_root);
    const projectSnapshots: SnapshotsManifest['projects'] = [];
    for (const project of targetsArtifact.value.projects) {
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
      projectSnapshots.push({
        project_name: project.project_name,
        project_uuid: project.project_uuid,
        source_path: result.sourcePath,
        snapshot_path: result.destinationPath,
        snapshot_sha256: result.snapshotSha256,
        schema_version: result.snapshotInspection.schemaVersion,
        source_exact_count: result.snapshotInspection.identityCounts?.exact ?? -1,
        source_case_insensitive_count: result.snapshotInspection.identityCounts?.caseInsensitive ?? -1,
      });
    }
    const federationPath = join(command.runDir, 'snapshots', 'federation.db');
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
        snapshot_path: federationResult.destinationPath,
        snapshot_sha256: federationResult.snapshotSha256,
        schema_version: federationResult.snapshotInspection.schemaVersion,
      },
    });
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

    const planArtifact = await buildStructuredPlan({ targetsBytes, snapshotsBytes });
    writeExactArtifactAtomically(join(command.runDir, 'plan.json'), planArtifact.bytes);
    writeExactArtifactAtomically(join(command.runDir, 'plan.sha256'), digestSidecarBytes(planArtifact.sha256));

    const representative = planArtifact.plan.projects.find(
      project => project.project_name === AGENT_IDENTITY_REPRESENTATIVE,
    );
    if (!representative) throw new AgentIdentityValidationError('representative project missing from plan');
    const clonePath = join(command.runDir, 'rehearsal', `${AGENT_IDENTITY_REPRESENTATIVE}.sams.db`);
    copyFileSync(representative.snapshot_path, clonePath, 1 /* COPYFILE_EXCL */);
    const rehearsal = await runRepresentativeRehearsal({
      planBytes: planArtifact.bytes,
      approvedPlanSha256: planArtifact.sha256,
      targetsBytes,
      snapshotsBytes,
      rehearsalDatabasePath: clonePath,
      resultDirectory: join(command.runDir, 'rehearsal', 'results'),
      rollbackResultDirectory: join(command.runDir, 'rehearsal', 'rollback-results'),
    });
    writeExactArtifactAtomically(
      join(command.runDir, 'rehearsal', 'rehearsal-report.json'),
      serializeDeterministicJson(rehearsal),
    );
    complete = true;
    return {
      command: 'prepare',
      status: 'PASS',
      details: {
        run_dir: command.runDir,
        plan_sha256: planArtifact.sha256,
        semantic_plan_sha256: semanticArtifact.sha256,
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
  parseStructuredPlan(planBytes);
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
  if (reportArtifact.value.plan_sha256 !== approvedPlanSha256 || reportArtifact.value.status !== 'PASS') {
    throw new AgentIdentityValidationError('rehearsal PASS report does not bind the approved plan');
  }
  return { runDir, planBytes, targetsBytes, snapshotsBytes, report: reportArtifact.value };
}

async function apply(command: ApplyCommand): Promise<AgentIdentityCliResult> {
  const authority = loadRunAuthority(command.plan, command.approvedPlanSha256);
  const recorded = await applyProjectIdentity({
    planBytes: authority.planBytes,
    approvedPlanSha256: command.approvedPlanSha256,
    targetsBytes: authority.targetsBytes,
    snapshotsBytes: authority.snapshotsBytes,
    projectName: command.project,
    resultDirectory: join(authority.runDir, 'results'),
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
  const plan = parseStructuredPlan(authority.planBytes).value;
  const structured: StructuredVerificationResult[] = [];
  if (command.stage === 'structured' || command.stage === 'semantic' || command.stage === 'full') {
    for (const project of plan.projects) {
      const verifier = command.stage === 'structured' ? verifyStructuredProject : verifyFullStructuredProject;
      structured.push(await verifier({
        planBytes: authority.planBytes,
        approvedPlanSha256: command.approvedPlanSha256,
        targetsBytes: authority.targetsBytes,
        snapshotsBytes: authority.snapshotsBytes,
        projectName: project.project_name,
        resultDirectory: join(authority.runDir, 'results'),
        rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
      }));
    }
    if (structured.some(result => !result.passed)) {
      throw new AgentIdentityValidationError('structured verification failed for one or more projects');
    }
  }

  let semantic: ReturnType<typeof verifySemanticDatabase> | undefined;
  if (command.stage === 'semantic' || command.stage === 'full') {
    const semanticPlanBytes = readBytes(command.semanticPlan!, 'semantic-plan.json');
    if (sha256ExactBytes(semanticPlanBytes) !== command.approvedSemanticPlanSha256) {
      throw new AgentIdentityValidationError('semantic-plan bytes do not match the approved digest');
    }
    const runSemanticBytes = readBytes(join(authority.runDir, 'semantic-plan.json'), 'run semantic-plan.json');
    if (!Buffer.from(runSemanticBytes).equals(Buffer.from(semanticPlanBytes))) {
      throw new AgentIdentityValidationError('semantic-plan bytes differ from the immutable run copy');
    }
    if (command.stage === 'full') {
      const semanticPassBytes = readBytes(
        join(authority.runDir, 'verify', 'verify-semantic.json'),
        'prior verify-semantic PASS artifact',
      );
      const decoded = priorSemanticPassArtifactSchema.parse(
        JSON.parse(new TextDecoder().decode(semanticPassBytes)),
      );
      if (!Buffer.from(serializeDeterministicJson(decoded)).equals(Buffer.from(semanticPassBytes))) {
        throw new AgentIdentityValidationError('prior verify-semantic artifact is not canonical');
      }
      if (
        decoded.plan_sha256 !== command.approvedPlanSha256 ||
        decoded.semantic_plan_sha256 !== command.approvedSemanticPlanSha256 ||
        decoded.semantic.semanticPlanSha256 !== command.approvedSemanticPlanSha256
      ) {
        throw new AgentIdentityValidationError('prior verify-semantic PASS does not bind both approved plan digests');
      }
    }
    semantic = verifySemanticDatabase({
      semanticPlanBytes,
      approvedSemanticPlanSha256: command.approvedSemanticPlanSha256!,
      semanticResultsBytes: readBytes(join(authority.runDir, 'semantic-results.json'), 'semantic-results.json'),
      targetsBytes: authority.targetsBytes,
    });
    if (!semantic.passed) {
      throw new AgentIdentityValidationError(`semantic verification failed: ${semantic.violations.join('; ')}`);
    }
  }

  let documentEvidence: { sha256: string; evidence: unknown } | null = null;
  if (command.stage === 'full') {
    const evidenceBytes = readBytes(join(authority.runDir, 'document-evidence.json'), 'document-evidence.json');
    const evidence = FullStageDocumentEvidenceSchema.parse(JSON.parse(new TextDecoder().decode(evidenceBytes)));
    const canonicalEvidenceBytes = serializeDeterministicJson(evidence);
    if (!Buffer.from(canonicalEvidenceBytes).equals(Buffer.from(evidenceBytes))) {
      throw new AgentIdentityValidationError('document-evidence.json is not in deterministic byte form');
    }
    if (evidence.semantic_plan_sha256 !== command.approvedSemanticPlanSha256) {
      throw new AgentIdentityValidationError('document evidence binds a different semantic-plan digest');
    }
    const stateModelRoot = parseTargetsManifest(authority.targetsBytes).value.projects.find(
      project => project.project_name === 'state-model',
    )!.project_root;
    const documentViolations = verifyFullStageDocumentEvidence(evidence, {
      runDir: authority.runDir,
      stateModelRoot,
      semanticPlanMarkdownBytes: renderSemanticPlanMarkdown(parseSemanticPlan(readBytes(
        command.semanticPlan!,
        'semantic-plan.json',
      )).value),
    });
    if (documentViolations.length > 0) {
      throw new AgentIdentityValidationError(`full-stage document evidence failed: ${documentViolations.join('; ')}`);
    }
    documentEvidence = {
      sha256: sha256ExactBytes(evidenceBytes),
      evidence,
    };
  }
  const verification = {
    format_version: 1,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    stage: command.stage,
    plan_sha256: command.approvedPlanSha256,
    semantic_plan_sha256: command.stage === 'structured' ? null : command.approvedSemanticPlanSha256,
    passed: true,
    structured,
    semantic: semantic ?? null,
    document_evidence_requirements: command.stage === 'full' ? FULL_STAGE_DOCUMENT_EVIDENCE_KEYS : [],
    document_evidence: documentEvidence,
  };
  writeExactArtifactAtomically(
    join(authority.runDir, 'verify', `verify-${command.stage}.json`),
    serializeDeterministicJson(verification),
  );
  return { command: 'verify', status: 'PASS', details: verification };
}

export async function runAgentIdentityCli(command: AgentIdentityCliCommand): Promise<AgentIdentityCliResult> {
  if (command.command === 'prepare') return prepare(command);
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
