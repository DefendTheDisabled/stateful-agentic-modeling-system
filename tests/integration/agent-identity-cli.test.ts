/**
 * CP-060 Phase 2C/3 CLI, rehearsal, and semantic-contract integration tests.
 * Every database and path is disposable and created under a unique system-temp root.
 */

import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { openFederation } from '../../src/core/federation.js';
import { applyPreCp068Schema } from '../fixtures/historical-schema.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_SOURCE,
  AGENT_IDENTITY_TARGET,
  CP060_DIRECTOR_ACTOR_TYPE,
  CP060_DOCUMENTARY_SURFACE_KEYS,
  APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES,
  APPROVED_SEMANTIC_INVALIDATED_OPENCODE_SUFFIXES,
  APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE,
  APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE,
  APPROVED_SEMANTIC_SESSION_PERFORMANCE_SUFFIXES,
  APPROVED_STRUCTURED_SOURCE_COUNTS,
  captureRunnerSourceManifest,
  cp060UpdateChangedFields,
  compileCp060DocumentaryContractManifest,
  finalizeSemanticPlan,
  FullVerificationArtifactSchema,
  RehearsalReportSchema,
  SemanticAttemptEvidenceArtifactSchema,
  SemanticAttemptSchema,
  SemanticActionResultSchema,
  cp060AttemptEvidenceBasename,
  inspectSupersedeRecovery,
  parseSemanticPlan,
  parseSemanticExecutionInput,
  parseRunnerSourceManifest,
  parseSnapshotsManifest,
  parseDocumentaryContractManifest,
  parseFrozenMarkdownBaseline,
  parseRehearsalReport,
  parseStructuredPlan,
  readCp060AttemptEvidenceDirectory,
  preflightSemanticPlanDatabases,
  serializeDeterministicJson,
  serializeSemanticResults,
  sha256ExactBytes,
  sha256ExactFile,
  validateSemanticPlanAgainstTargets,
  verifyFullStructuredProject,
  verifySemanticDatabase,
  type SemanticAction,
  type SemanticActionResult,
  type SemanticAttempt,
  type SemanticEntryExpectation,
  type SemanticEntryTemplate,
  type SemanticPlan,
  type SemanticResults,
  type TargetsManifest,
} from '../../src/migration/agent-identity.js';
import {
  closeCp060SemanticConnectionStrict,
  executeCp060RepresentativeSemanticRehearsal,
  executeCp060SemanticMigration,
} from '../../src/migration/agent-identity-semantic-executor.js';
import {
  CP060_PRODUCTION_ARTIFACT_PATHS,
  CP060_PRODUCTION_PROJECT_ROOTS,
  Cp060ExternalAuthorityArtifactSchema,
  PrepareFailureArtifactSchema,
  assertCp060FixtureOnlyAuthority,
  parseCp060ExternalAuthorityArtifact,
  parsePrepareFailureArtifact,
  finalizeCp060CanonicalArtifact,
  validateCp060BunFileModeVectors,
  writeCp060CanonicalArtifactWithSidecar,
  type Cp060PackageAuthority,
  type Cp060ValidatedExternalAuthority,
} from '../../src/migration/agent-identity-production.js';
import {
  closeExactSnapshotConnection,
  inspectOpenDatabaseForExactSnapshot,
  openExistingDatabaseForExactSnapshot,
  openExistingDatabaseReadOnlyForVerification,
} from '../../src/migration/exact-snapshot.js';
import {
  canonicalAgentIdentitySourceAuthorityArgs,
  parseAgentIdentityCliArgs,
  withCp060AgentIdentityInternalTestAuthority,
  type AgentIdentityCliCommand,
  type AgentIdentityCliInternalOptions,
  type AgentIdentityCliResult,
} from '../../src/cli/agent-identity-migration.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { privateParent, skipWithout } from '../fixtures/external-material.js';

async function runAgentIdentityCli(
  command: AgentIdentityCliCommand,
  internal: AgentIdentityCliInternalOptions = {},
): Promise<AgentIdentityCliResult> {
  return withCp060AgentIdentityInternalTestAuthority(
    { fixtureRoot: TEST_PARENT },
    execute => execute(command, internal),
  );
}

type InternalTestCliModule = Omit<
  typeof import('../../src/cli/agent-identity-migration.js'),
  'runAgentIdentityCli'
> & {
  runAgentIdentityCli: (
    command: AgentIdentityCliCommand,
    internal?: AgentIdentityCliInternalOptions,
  ) => Promise<AgentIdentityCliResult>;
};

const TEST_PARENT = mkdtempSync(join(tmpdir(), 'sams-cp060-suite-'));
/** CP-stm-106 G1 load-safe budget for the real committed-source CLI test (43 s nominal, 82.5 s seen at 86-93% host CPU). */
const REAL_COMMITTED_SOURCE_CLI_BUDGET_MS = 180_000;
const GIT_EXECUTABLE = realpathSync(Bun.which('git') ?? (() => { throw new Error('Git executable not found'); })());
const TEST_APPROVED_BUN_EXECUTABLE_PATH = String.raw`C:\Users\Sean\AppData\Roaming\npm\node_modules\bun\bin\bun.exe`;
const TEST_APPROVED_BUN_EXECUTABLE_SHA256 = '648b29d72198fabde1300863f9ea0511f186d3a7996db12aa5a33ecddb3a9b0d' as const;
const TEST_APPROVED_GIT_EXECUTABLE_PATH = String.raw`C:\Program Files\Git\cmd\git.exe`;
const TEST_APPROVED_GIT_EXECUTABLE_SHA256 = '34a408843194be320d8a87a3c12cd5c7d2e08d03b24567a41db32e21d12569d2' as const;
const TEST_NESTED_ROOT = resolve(import.meta.dir, '..', '..');
// The CP-060 prepare package lives in the private parent (SAMS_TEST_PRIVATE_PARENT).
const TEST_PRIVATE_PARENT = privateParent();
const TEST_STATE_MODEL_ROOT = TEST_PRIVATE_PARENT.root ?? resolve(TEST_NESTED_ROOT, '..');
const TEST_CLI_ENTRYPOINT = resolve(TEST_NESTED_ROOT, 'src', 'cli', 'agent-identity-migration.ts');
const TEST_PREPARE_PACKAGE_ROOT = resolve(
  TEST_STATE_MODEL_ROOT,
  'Artifacts_Agents',
  'migration',
  'cp-060',
  'prepare-package',
);
const PROJECT_NAMES = ['state-model', 'opencode-pr', 'context-management', 'agentic-design'] as const;
type ProjectName = typeof PROJECT_NAMES[number];
const PROJECT_ENTRY_SEQUENCE: Record<ProjectName, number> = {
  'state-model': 486,
  'opencode-pr': 402,
  'context-management': 728,
  'agentic-design': 100,
};
const DIRECTOR_SESSION_ID = 'fixture-principal-session';
const DIRECTOR_ACTOR_ID = 'Principal-GPT';
const EXPECTED_DIRECTOR_ATTRIBUTION = {
  on_behalf_of_session_id: DIRECTOR_SESSION_ID,
  on_behalf_of_actor_type: CP060_DIRECTOR_ACTOR_TYPE,
  on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
  acf_role: DIRECTOR_ACTOR_ID,
} as const;
const REJECTED_REV8_SEMANTIC_PLAN_SHA256 = '5b3b65a3785f9ae12d0e01b0d49473e54bff0cd17354e2475034cc2f0e64f5df';
const LEGACY_STORED_HASH_TEST_CONTENT = 'CP060_TEST_ONLY_STATE_MODEL_486_NORMALIZED_PREIMAGE';
const APPROVED_TARGET_BASELINES: Record<ProjectName, number> = {
  'state-model': 0,
  'opencode-pr': 1,
  'context-management': 0,
  'agentic-design': 0,
};
const CURRENT_PLAN_BOUND_GPT_BASELINES: Record<ProjectName, number> = {
  'state-model': 2,
  'opencode-pr': 9,
  'context-management': 0,
  'agentic-design': 1,
};
const TEST_EXTERNAL_ARTIFACT = finalizeCp060CanonicalArtifact(Cp060ExternalAuthorityArtifactSchema.parse({
  format_version: 1,
  migration_id: AGENT_IDENTITY_MIGRATION_ID,
  artifact_type: 'external-authority',
  parent_root: String.raw`C:\ai-work\DTD\state-model`,
  approved_package_commit: 'a'.repeat(40),
  package_manifest_path: String.raw`C:\ai-work\DTD\state-model\Artifacts_Agents\migration\cp-060\prepare-package\package-manifest.json`,
  package_manifest_sha256: 'b'.repeat(64),
  package_trust_tag: 'cp060-fixture-trust-v1',
  spec_tag: 'spec-v0.21.60',
  spec_commit: '6f948f1c85deedf03b9bd211ee8f366df30304d8',
  nested_source_root: String.raw`C:\ai-work\DTD\state-model\sams`,
  nested_source_commit: 'c'.repeat(40),
  deployed_config_root: String.raw`C:\ai-work\DTD\test-home\config\opencode`,
  deployed_config_commit: 'c7f128804e81e85eb45af2f0992300b83bee52de',
  runtime_manifest_path: String.raw`C:\ai-work\DTD\state-model\Artifacts_Agents\migration\cp-060\prepare-package\runtime-manifest.json`,
  runtime_manifest_sha256: 'd'.repeat(64),
  bun_executable_path: TEST_APPROVED_BUN_EXECUTABLE_PATH,
  bun_executable_sha256: TEST_APPROVED_BUN_EXECUTABLE_SHA256,
  git_executable_path: TEST_APPROVED_GIT_EXECUTABLE_PATH,
  git_executable_sha256: TEST_APPROVED_GIT_EXECUTABLE_SHA256,
  xdg_config_home: String.raw`C:\ai-work\DTD\test-home\config`,
  sams_debug: '',
  runtime_flags_verified: true,
  package_files_verified: true,
  tracked_blob_equality_verified: true,
  repository_cleanliness_verified: true,
}), Cp060ExternalAuthorityArtifactSchema);
const TEST_PACKAGE_AUTHORITY: Cp060PackageAuthority = {
  approved_package_commit: 'a'.repeat(40),
  package_manifest_path: TEST_EXTERNAL_ARTIFACT.value.package_manifest_path,
  package_manifest_sha256: 'b'.repeat(64),
  package_trust_tag: 'cp060-fixture-trust-v1',
  runtime_manifest_path: TEST_EXTERNAL_ARTIFACT.value.runtime_manifest_path,
  runtime_manifest_sha256: 'd'.repeat(64),
  bun_executable_path: TEST_APPROVED_BUN_EXECUTABLE_PATH,
  bun_executable_sha256: TEST_APPROVED_BUN_EXECUTABLE_SHA256,
  git_executable_path: TEST_APPROVED_GIT_EXECUTABLE_PATH,
  git_executable_sha256: TEST_APPROVED_GIT_EXECUTABLE_SHA256,
  nested_source_root: TEST_EXTERNAL_ARTIFACT.value.nested_source_root,
  nested_source_commit: TEST_EXTERNAL_ARTIFACT.value.nested_source_commit,
  deployed_config_root: TEST_EXTERNAL_ARTIFACT.value.deployed_config_root,
  deployed_config_commit: TEST_EXTERNAL_ARTIFACT.value.deployed_config_commit,
  external_authority_sha256: TEST_EXTERNAL_ARTIFACT.sha256,
};
const TEST_EXTERNAL_AUTHORITY: Cp060ValidatedExternalAuthority = {
  artifact: TEST_EXTERNAL_ARTIFACT,
  packageAuthority: TEST_PACKAGE_AUTHORITY,
};

setDefaultTimeout(60_000);

interface ProjectFixture {
  name: ProjectName;
  root: string;
  dbPath: string;
  uuid: string;
  targetBaseline: number;
  gptBaseline: number;
}

interface CliFixture {
  root: string;
  projects: ProjectFixture[];
  federationPath: string;
  targetsPath: string;
  semanticPlanPath: string;
  semanticPlan: SemanticPlan;
  semanticPlanSha256: string;
  runDir: string;
  deployedConfigRoot: string;
}

interface FixtureOptions {
  legacyStoredHash?: boolean;
}

const roots: string[] = [];

function removeAgentIdentityFixtureRoots(): void {
  while (roots.length > 0) {
    try {
      rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
    }
  }
  for (const name of readdirSync(TEST_PARENT)) {
    if (!name.startsWith('.agent-identity-cli-')) continue;
    try {
      rmSync(join(TEST_PARENT, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
    }
  }
  rmSync(TEST_PARENT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/**
 * CP-stm-106 G1 (ISC 11750): a test that Bun has timed out keeps running in the background, and here that
 * continuation reached this file's cleanup and the next files (database and fixture opens on removed roots, EBUSY
 * cleanup, then the account-boundary freeze). A guarded test body checks at its await points and stops once its
 * budget has passed or its test has ended; the hooks below then wait (bounded) for the stopped body to finish its
 * current step before the next test or this file's cleanup runs. The checks change no assertion.
 */
interface ContinuationGuard { check(step: string): void }
const activeContinuationBodies = new Set<{ stop(): void; settled: Promise<void> }>();
/** Below the file's 60 s hook timeout; one CLI step under heavy load takes a few seconds. */
const CONTINUATION_SETTLE_LIMIT_MS = 45_000;
function runGuarded(label: string, budgetMs: number, body: (guard: ContinuationGuard) => Promise<void>): Promise<void> {
  const startedAt = performance.now();
  let stopped = false;
  const guard: ContinuationGuard = {
    check(step) {
      if (stopped || performance.now() - startedAt > budgetMs) {
        stopped = true;
        throw new Error(`${label}: continuation stopped at '${step}' after its ${budgetMs} ms budget or its test's end`);
      }
    },
  };
  const run = body(guard);
  const entry = { stop(): void { stopped = true; }, settled: run.then(() => undefined, () => undefined) };
  activeContinuationBodies.add(entry);
  void entry.settled.then(() => activeContinuationBodies.delete(entry));
  return run;
}
async function stopContinuationBodies(): Promise<void> {
  const entries = [...activeContinuationBodies];
  for (const entry of entries) entry.stop();
  if (entries.length === 0) return;
  await Promise.race([Promise.all(entries.map(entry => entry.settled)), Bun.sleep(CONTINUATION_SETTLE_LIMIT_MS)]);
}
afterEach(stopContinuationBodies);
afterAll(async () => { await stopContinuationBodies(); removeAgentIdentityFixtureRoots(); });

function stampSchemaVersion(db: Database, version = 10): void {
  for (let current = 1; current <= version; current++) {
    db.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)')
      .run(current, `fixture-v${current}`);
  }
}

function insertStateEntry(input: {
  db: Database;
  entryId: string;
  content: string;
  section: string;
  subjectType?: string | null;
  subjectId?: string | null;
  tags?: string[];
  priority?: 'ALWAYS_LOADED' | 'SEARCH_AVAILABLE' | 'ARCHIVE';
  foundational?: boolean;
  metadataJson?: string | null;
  supersedesId?: number | null;
  actorId?: string;
  executorSessionId?: string | null;
  directorSessionId?: string | null;
  storedContentHash?: string;
  normalizedContentHash?: string;
  confidenceSource?: 'explicit' | 'inferred';
}): SemanticEntryExpectation {
  const normalizedHash = input.normalizedContentHash ?? computeContentHash(input.content);
  const storedHash = input.storedContentHash ?? normalizedHash;
  input.db.query(
    `INSERT INTO state_entries (
       entry_id, type, section, title, content, content_hash,
       executor_session_id, director_session_id, actor_type, actor_id,
       epistemic_status, foundational, confidence,
        injection_priority, subject_type, subject_id, tags, metadata,
        supersedes_id, embedding_status, confidence_source
       ) VALUES (?, 'agent_state', ?, ?, ?, ?, ?, ?, 'agent', ?,
        'verified', ?, 0.8, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(
    input.entryId,
    input.section,
    `Title ${input.entryId}`,
    input.content,
    storedHash,
    input.executorSessionId ?? null,
    input.directorSessionId ?? null,
    input.actorId ?? 'principal-partner',
    input.foundational ? 1 : 0,
    input.priority ?? 'SEARCH_AVAILABLE',
    input.subjectType === undefined ? 'agent' : input.subjectType,
    input.subjectId === undefined ? AGENT_IDENTITY_SOURCE : input.subjectId,
    JSON.stringify(input.tags ?? [AGENT_IDENTITY_SOURCE]),
    input.metadataJson ?? '{}',
    input.supersedesId ?? null,
    input.confidenceSource ?? 'inferred',
  );
  return {
    entry_id: input.entryId,
    version: 1,
    type: 'agent_state',
    section: input.section,
    title: `Title ${input.entryId}`,
    content: input.content,
    content_hash: storedHash,
    normalized_content_hash: normalizedHash,
    invalid_at: null,
    expired_at: null,
    epistemic_status: 'verified',
    subject_type: input.subjectType === undefined ? 'agent' : input.subjectType,
    subject_id: input.subjectId === undefined ? AGENT_IDENTITY_SOURCE : input.subjectId,
    tags: input.tags ?? [AGENT_IDENTITY_SOURCE],
    confidence: 0.8,
    confidence_source: input.confidenceSource ?? 'inferred',
    injection_priority: input.priority ?? 'SEARCH_AVAILABLE',
    foundational: input.foundational ?? false,
    metadata_json: input.metadataJson ?? '{}',
    supersedes_entry_id: null,
    actor_type: 'agent',
    actor_id: input.actorId ?? 'principal-partner',
    executor_session_id: input.executorSessionId ?? null,
    director_session_id: input.directorSessionId ?? null,
  };
}

function createProject(root: string, name: ProjectName, index: number, options: FixtureOptions = {}): ProjectFixture {
  const projectRoot = join(root, 'projects', name);
  const stateDir = join(projectRoot, '.state');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'sams.db');
  const uuid = options.legacyStoredHash && name === 'state-model'
    ? APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.project_uuid
    : `${String(index + 1).padStart(8, '0')}-2222-4222-8222-${String(index + 1).padStart(12, '0')}`;
  const db = new Database(dbPath, { create: true });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    // CP-068 DD-12: pinned pre-CP-068 session_agents DDL. This fixture is CP-060's
    // executable evidence and seeds the retired 'principal-partner' role value, which the
    // current CHECK no longer admits. No inserted value or assertion below is changed.
    applyPreCp068Schema(db);
    stampSchemaVersion(db);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('project_uuid', uuid);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('project_name', name);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('entry_sequence', String(PROJECT_ENTRY_SEQUENCE[name]));
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('backup_change_counter', '0');
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('session_counter', '4');
    for (let index = 1; index <= 4; index++) {
      db.query('INSERT INTO sessions (id, started_at, primary_agent) VALUES (?, ?, ?)')
        .run(`session-${name}-${index}`, `2026-07-${String(index).padStart(2, '0')}T00:00:00Z`, AGENT_IDENTITY_SOURCE);
    }
    for (let row = 0; row < APPROVED_STRUCTURED_SOURCE_COUNTS[name]; row++) {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, ?, 'principal-partner', ?, ?, ?, ?, ?)`,
      ).run(
        `session-${name}-${(row % 2) + 1}`,
        AGENT_IDENTITY_SOURCE,
        row % 2 === 0 ? 'implementation' : 'review',
        `Source assessment ${row + 1}`,
        row % 2 === 0 ? 'high' : 'excellent',
        `source-${row + 1}`,
        `2026-07-${String((row % 20) + 1).padStart(2, '0')}T00:00:00Z`,
      );
    }
    db.query(
      `INSERT INTO session_agents
         (session_id, agent_id, agent_role, task_type, task_description,
          quality_rating, notes, created_at)
       VALUES (?, 'associate-gpt', 'associate', 'review', 'Other', 'good',
         'unrelated', '2026-07-03T00:00:00Z')`,
    ).run(`session-${name}-3`);
    if (APPROVED_TARGET_BASELINES[name] > 0) {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'partner-opus', 'principal-partner', 'implementation',
           'Existing target', 'excellent', 'baseline-target', '2026-07-04T00:00:00Z')`,
      ).run(`session-${name}-4`);
    }
    for (let row = 0; row < CURRENT_PLAN_BOUND_GPT_BASELINES[name]; row++) {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'partner-gpt', 'principal-partner', 'implementation',
           ?, 'good', ?, ?)`,
      ).run(
        `session-${name}-4`,
        `Partner-GPT assessment ${row + 1}`,
        `baseline-gpt-${row + 1}`,
        `2026-07-${String(5 + row).padStart(2, '0')}T00:00:00Z`,
      );
    }
    if (name === 'context-management') {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'principal-partner-fresh', 'principal-partner', 'review',
           'Fresh', 'good', 'protected', '2026-07-04T00:00:00Z')`,
      ).run(`session-${name}-4`);
    }
    const ambientOne = `${uuid}:ambient-one`;
    const ambientTwo = `${uuid}:ambient-two`;
    insertStateEntry({
      db, entryId: ambientOne, content: `Ambient baseline one ${name}`,
      section: 'Observations', subjectId: 'associate-gpt', tags: ['ambient', name],
    });
    insertStateEntry({
      db, entryId: ambientTwo, content: `Ambient baseline two ${name}`,
      section: 'Observations', subjectId: 'associate-gpt', tags: ['ambient-two', name],
    });
    db.query("UPDATE state_entries SET type = 'observation' WHERE entry_id IN (?, ?)").run(ambientOne, ambientTwo);
    const firstId = Number(db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(ambientOne)!.id);
    const secondId = Number(db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(ambientTwo)!.id);
    db.query(`INSERT INTO state_history
      (state_entry_id, action, sequence_number, field_changed, new_value, actor_type, actor_id)
      VALUES (?, 'WRITE', 1, 'content', ?, 'agent', 'fixture')`).run(firstId, `Ambient baseline one ${name}`);
    db.query(`INSERT INTO write_audit_log
      (action, target_state_entry_id, decision_reason, actor_type, actor_id, processing_tier)
      VALUES ('CREATE', ?, 'ambient baseline', 'agent', 'fixture', 'rule_based')`).run(firstId);
    db.query(`INSERT INTO state_lineage
      (synthesized_state_entry_id, source_state_entry_id, contribution_type)
      VALUES (?, ?, 'supporting')`).run(secondId, firstId);
  } finally {
    db.close();
  }
  return {
    name,
    root: projectRoot,
    dbPath,
    uuid,
    targetBaseline: APPROVED_TARGET_BASELINES[name],
    gptBaseline: CURRENT_PLAN_BOUND_GPT_BASELINES[name],
  };
}

function semanticTemplate(input: {
  content: string;
  section: string;
  version: number;
  supersedesEntryId: string | null;
  tags?: string[];
  metadataJson?: string | null;
}): SemanticEntryTemplate {
  const hash = computeContentHash(input.content);
  return {
    version: input.version,
    type: 'agent_state',
    section: input.section,
    title: `Partner-Opus ${input.section}`,
    content: input.content,
    content_hash: hash,
    normalized_content_hash: hash,
    epistemic_status: 'verified',
    subject_type: 'agent',
    subject_id: AGENT_IDENTITY_TARGET,
    tags: input.tags ?? [AGENT_IDENTITY_TARGET],
    confidence: 0.8,
    injection_priority: 'ALWAYS_LOADED',
    foundational: true,
    metadata_json: input.metadataJson ?? '{}',
    actor_type: 'agent',
    actor_id: DIRECTOR_ACTOR_ID,
    executor_session_id: null,
    director_session_id: DIRECTOR_SESSION_ID,
    supersedes_entry_id: input.supersedesEntryId,
  };
}

function buildSemanticPlan(projects: ProjectFixture[], options: FixtureOptions = {}): SemanticPlan {
  const byName = new Map(projects.map(project => [project.name, project]));
  const databases = new Map(projects.map(project => [project.name, new Database(project.dbPath, { readwrite: true })]));
  const actions: SemanticAction[] = [];
  const sessionIds: string[] = [];
  const profileIds: string[] = [];
  const invalidatedIds: string[] = [];
  try {
    let ordinal = 0;
    for (const projectName of PROJECT_NAMES) {
      const project = byName.get(projectName)!;
      const db = databases.get(projectName)!;
      for (const suffix of APPROVED_SEMANTIC_SESSION_PERFORMANCE_SUFFIXES[projectName]) {
        ordinal++;
        const entryId = `${project.uuid}:${suffix}`;
        const legacyNullSubject = projectName === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.project_name &&
          suffix === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.suffix;
        const legacyStoredHash = options.legacyStoredHash &&
          projectName === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.project_name &&
          suffix === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.suffix;
        const beforeTags = legacyNullSubject
          ? [AGENT_IDENTITY_SOURCE, 'audit', 'cp-implementation']
          : legacyStoredHash
            ? [...APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.before_tags]
          : [AGENT_IDENTITY_SOURCE, `evidence:${ordinal}`];
        const before = insertStateEntry({
          db,
          entryId,
          content: legacyStoredHash ? LEGACY_STORED_HASH_TEST_CONTENT : `Session Performance evidence ${ordinal}`,
          section: 'Session Performance',
          subjectType: legacyNullSubject ? null : undefined,
          subjectId: legacyNullSubject
            ? null
            : legacyStoredHash
              ? APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.before_subject_id
              : undefined,
          tags: beforeTags,
          storedContentHash: legacyStoredHash
            ? APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash
            : undefined,
          normalizedContentHash: legacyStoredHash
            ? APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash
            : undefined,
        });
        const actionId = `session-performance-${String(ordinal).padStart(2, '0')}`;
        sessionIds.push(actionId);
        actions.push({
          action_id: actionId,
          candidate_class: 'session_performance',
          project_name: projectName,
          project_uuid: project.uuid,
          db_path: project.dbPath,
          candidate_key: entryId,
          reason: 'Approved assessment identity correction',
          evidence_basis: ['CP-060 exact candidate census'],
          disposition: 'UPDATE',
          expected_before: before,
          expected_after: {
            ...before,
            version: before.version + 1,
            subject_type: 'agent',
            subject_id: AGENT_IDENTITY_TARGET,
            tags: legacyNullSubject
              ? [AGENT_IDENTITY_TARGET, 'audit', 'cp-implementation']
              : legacyStoredHash
                ? [...APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.after_tags]
              : [AGENT_IDENTITY_TARGET, `evidence:${ordinal}`],
          },
          history_min_rows: legacyNullSubject ? 3 : 2,
          audit_min_rows: 1,
        });
      }
    }

    for (const [index, projectName] of ['state-model', 'context-management'].entries()) {
      const project = byName.get(projectName as ProjectName)!;
      const db = databases.get(project.name)!;
      const suffix = APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES[projectName as keyof typeof APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES];
      const entryId = `${project.uuid}:${suffix}`;
      const staleWatermark = 'last_synthesized_at:2026-01-01T00:00:00-06:00';
      const unrelatedTag = `profile-evidence:${index + 1}`;
      const before = insertStateEntry({
        db,
        entryId,
        content: `Legacy profile ${index + 1}`,
        section: 'Performance Patterns',
        priority: 'ALWAYS_LOADED',
        foundational: true,
        tags: [AGENT_IDENTITY_SOURCE, unrelatedTag, staleWatermark],
      });
      const actionId = `active-profile-${index + 1}`;
      profileIds.push(actionId);
      const synthesizedAt = `2026-07-1${index + 1}T12:00:00-06:00`;
      const followUpTags = [AGENT_IDENTITY_TARGET, unrelatedTag, `last_synthesized_at:${synthesizedAt}`];
      const metadataJson = JSON.stringify({ compact_summary_source: 'content_passthrough', supersession_source: entryId });
      actions.push({
        action_id: actionId,
        candidate_class: 'active_profile',
        project_name: project.name,
        project_uuid: project.uuid,
        db_path: project.dbPath,
        candidate_key: entryId,
        reason: 'Approved Partner-Opus profile successor',
        evidence_basis: ['CP-060 profile census'],
        disposition: 'SUPERSEDE',
        expected_before: before,
        approved_predecessor_after: { confidence: 0.4, epistemic_status: 'superseded', injection_priority: 'ARCHIVE' },
        inherited_tags: before.tags,
        expected_successor_entry_id: `${project.uuid}:${PROJECT_ENTRY_SEQUENCE[project.name] + 1}`,
        approved_successor: semanticTemplate({
          content: `Partner-Opus profile ${index + 1}`,
          section: 'Performance Patterns',
          version: 2,
          supersedesEntryId: entryId,
          tags: followUpTags,
          metadataJson,
        }),
        follow_up: {
          tags: followUpTags,
          last_synthesized_at: synthesizedAt,
          injection_priority: 'ALWAYS_LOADED',
          foundational: true,
          metadata_json: metadataJson,
        },
        recovery: 'REUSE_SUCCESSOR_NEVER_RESUPERSEDE',
        // CP-stm-091 C7.4: verified, ALWAYS_LOADED, 0.8, inferred predecessor: six retirement rows + creation + follow-up.
        history_min_rows: 8,
        audit_min_rows: 3,
      });
    }

    const opencode = byName.get('opencode-pr')!;
    const opencodeDb = databases.get('opencode-pr')!;
    for (const suffix of APPROVED_SEMANTIC_INVALIDATED_OPENCODE_SUFFIXES) {
      const entryId = `${opencode.uuid}:${suffix}`;
      const invalidatedAt = '2026-06-01T00:00:00Z';
      const inserted = insertStateEntry({
        db: opencodeDb,
        entryId,
        content: `Invalidated historical opencode assessment ${suffix}`,
        section: 'Session Performance',
      });
      opencodeDb.query("UPDATE state_entries SET invalid_at = ?, epistemic_status = 'superseded' WHERE entry_id = ?")
        .run(invalidatedAt, entryId);
      const actionId = `invalidated-opencode-${suffix}`;
      invalidatedIds.push(actionId);
      actions.push({
        action_id: actionId,
        candidate_class: 'invalidated_opencode',
        project_name: 'opencode-pr',
        project_uuid: opencode.uuid,
        db_path: opencode.dbPath,
        candidate_key: entryId,
        reason: 'Historical invalidated assessment remains unchanged',
        evidence_basis: ['CP-060 invalidated candidate census'],
        disposition: 'NO_ACTION',
        expected_before: {
          ...inserted,
          invalid_at: invalidatedAt,
          epistemic_status: 'superseded',
          injection_priority: 'ARCHIVE',
        },
        absence_entry_id: null,
        absence_guard: null,
      });
    }
    // Regression fixture: guard.type and guard.subject_type are deliberately
    // different values. This target-subject row must not match the
    // agent_state/Performance Patterns absence guard because its type differs.
    const wrongTypeId = `${opencode.uuid}:wrong-type-absence-regression`;
    insertStateEntry({
      db: opencodeDb,
      entryId: wrongTypeId,
      content: 'Wrong-type row sharing the target subject',
      section: 'Performance Patterns',
      subjectId: AGENT_IDENTITY_TARGET,
    });
    opencodeDb.query("UPDATE state_entries SET type = 'observation' WHERE entry_id = ?").run(wrongTypeId);
  } finally {
    for (const db of databases.values()) db.close();
  }

  const opencode = byName.get('opencode-pr')!;
  const agentic = byName.get('agentic-design')!;
  const opencodeCandidate = `${opencode.uuid}:${PROJECT_ENTRY_SEQUENCE['opencode-pr'] + 1}`;
  const agenticCandidate = `${agentic.uuid}:${PROJECT_ENTRY_SEQUENCE['agentic-design'] + 1}`;
  actions.push({
    action_id: 'opencode-profile-decision', candidate_class: 'opencode_profile', project_name: 'opencode-pr',
    project_uuid: opencode.uuid, db_path: opencode.dbPath, candidate_key: opencodeCandidate,
    reason: 'Evidence gate does not authorize bootstrap in fixture', evidence_basis: ['fixture census'],
    disposition: 'NO_ACTION', expected_before: null, absence_entry_id: opencodeCandidate,
    absence_guard: { type: 'agent_state', section: 'Performance Patterns', subject_type: 'agent', subject_id: AGENT_IDENTITY_TARGET, expected_before_count: 0 },
  });
  actions.push({
    action_id: 'agentic-design-no-action', candidate_class: 'agentic_design', project_name: 'agentic-design',
    project_uuid: agentic.uuid, db_path: agentic.dbPath, candidate_key: agenticCandidate,
    reason: 'No approved target profile action', evidence_basis: ['fixture census'],
    disposition: 'NO_ACTION', expected_before: null, absence_entry_id: agenticCandidate,
    absence_guard: { type: 'agent_state', section: 'Performance Patterns', subject_type: 'agent', subject_id: AGENT_IDENTITY_TARGET, expected_before_count: 0 },
  });
  const gptIds: string[] = [];
  for (const project of projects) {
    const actionId = `partner-gpt-no-action-${project.name}`;
    const candidate = `${project.uuid}:partner-gpt-profile`;
    gptIds.push(actionId);
    actions.push({
      action_id: actionId, candidate_class: 'partner_gpt', project_name: project.name,
      project_uuid: project.uuid, db_path: project.dbPath, candidate_key: candidate,
      reason: 'Partner-GPT starts fresh', evidence_basis: ['CP-060 DD-02'], disposition: 'NO_ACTION',
      expected_before: null, absence_entry_id: candidate,
      absence_guard: { type: 'agent_state', section: 'Performance Patterns', subject_type: 'agent', subject_id: 'partner-gpt', expected_before_count: 0 },
    });
  }

  const barriers = projects.map(project => {
    const db = new Database(project.dbPath, { readonly: true });
    try {
      const max = (table: string): number => Number(db.query<{ value: number }, []>(`SELECT COALESCE(MAX(id), 0) AS value FROM "${table}"`).get()!.value);
      return {
        project_name: project.name,
        project_uuid: project.uuid,
        db_path: project.dbPath,
        state_entries_max_id: max('state_entries'),
        state_history_max_id: max('state_history'),
        write_audit_log_max_id: max('write_audit_log'),
        state_lineage_max_id: max('state_lineage'),
        project_entry_sequence: PROJECT_ENTRY_SEQUENCE[project.name],
        project_backup_change_counter: 0,
      };
    } finally { db.close(); }
  });

  return {
    format_version: 3,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    director_attribution: { ...EXPECTED_DIRECTOR_ATTRIBUTION },
    semantic_barriers: barriers,
    actions,
    completeness: {
      session_performance_action_ids: sessionIds,
      active_profile_action_ids: profileIds,
      invalidated_opencode_no_action_ids: invalidatedIds,
      opencode_profile_action_id: 'opencode-profile-decision',
      agentic_design_action_id: 'agentic-design-no-action',
      partner_gpt_action_ids: gptIds,
    },
    approval_request: {
      decision_ref: 'CP-060 semantic-plan exact digest approval',
      requires_external_digest_approval: true,
    },
  };
}

function legacyNullSubjectUpdate(
  plan: SemanticPlan,
): Extract<SemanticAction, { disposition: 'UPDATE' }> {
  const action = plan.actions.find(candidate =>
    candidate.disposition === 'UPDATE' &&
    candidate.project_name === APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.project_name &&
    candidate.candidate_key.endsWith(`:${APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.suffix}`)
  );
  if (!action || action.disposition !== 'UPDATE') throw new Error('missing legacy null-subject UPDATE');
  return action;
}

function legacyStoredHashUpdate(
  plan: SemanticPlan,
): Extract<SemanticAction, { disposition: 'UPDATE' }> {
  const action = plan.actions.find(candidate =>
    candidate.disposition === 'UPDATE' &&
    candidate.project_name === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.project_name &&
    candidate.candidate_key === APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.entry_id
  );
  if (!action || action.disposition !== 'UPDATE') throw new Error('missing legacy stored-hash UPDATE');
  return action;
}

async function createFixture(options: FixtureOptions = {}): Promise<CliFixture> {
  const root = mkdtempSync(join(TEST_PARENT, '.agent-identity-cli-'));
  roots.push(root);
  const projects = PROJECT_NAMES.map((name, index) => createProject(root, name, index, options));
  const federationRoot = join(root, 'federation-root');
  mkdirSync(federationRoot, { recursive: true }); // CP-stm-094 A: the opener never creates the workspace itself
  const federation = openFederation(federationRoot);
  const federationPath = join(federationRoot, '.sams', 'federation.db');
  try {
    federation.query('INSERT INTO schema_migrations (version, name) VALUES (1, ?)').run('fixture');
  } finally {
    federation.close();
  }
  const targets: TargetsManifest = {
    format_version: 3,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    federation_db_path: federationPath,
    representative_rehearsal_project: 'context-management',
    projects: projects.map(project => {
      const protectedCounts: Record<string, number> = {
        'partner-opus': project.targetBaseline,
        'partner-gpt': project.gptBaseline,
        ...(project.name === 'context-management' ? { 'principal-partner-fresh': 1 } : {}),
      };
      return {
        project_name: project.name,
        project_root: project.root,
        db_path: project.dbPath,
        project_uuid: project.uuid,
        expected_schema_version: 10,
        expected_source_count: APPROVED_STRUCTURED_SOURCE_COUNTS[project.name],
        expected_preexisting_target_count: project.targetBaseline,
        protected_agent_id_counts: protectedCounts,
      };
    }),
    approval: {
      approved_by: 'fixture-user',
      approved_at: '2026-07-11T12:00:00-06:00',
      decision_ref: 'CP-060 DD-01 through DD-06',
    },
  };
  const targetsPath = join(root, 'approved-targets.json');
  writeFileSync(targetsPath, serializeDeterministicJson(targets));
  const semanticPlan = buildSemanticPlan(projects, options);
  const semanticPlanPath = join(root, 'approved-semantic-plan.json');
  const semanticArtifact = options.legacyStoredHash ? null : finalizeSemanticPlan(semanticPlan);
  if (semanticArtifact) {
    writeFileSync(semanticPlanPath, semanticArtifact.bytes);
    writeFileSync(join(root, 'approved-semantic-plan.md'), semanticArtifact.markdownBytes);
  }
  return {
    root,
    projects,
    federationPath,
    targetsPath,
    semanticPlanPath,
    semanticPlan: semanticArtifact?.plan ?? semanticPlan,
    semanticPlanSha256: semanticArtifact?.sha256 ?? '',
    runDir: join(root, 'run'),
    deployedConfigRoot: join(root, 'deployed-opencode'),
  };
}

function authorizeBootstrapDecision(fixture: CliFixture): void {
  const opencodeAction = fixture.semanticPlan.actions.find(action => action.candidate_class === 'opencode_profile')!;
  const approvedEntry = semanticTemplate({
    content: 'Approved evidence-gated Partner-Opus profile',
    section: 'Performance Patterns',
    version: 1,
    supersedesEntryId: null,
    tags: [AGENT_IDENTITY_TARGET, 'last_synthesized_at:2026-07-11T12:00:00-06:00'],
    metadataJson: JSON.stringify({ tags_source: 'agent', compact_summary_source: 'content_passthrough' }),
  });
  const replacement: SemanticAction = {
    action_id: opencodeAction.action_id,
    candidate_class: 'opencode_profile',
    project_name: opencodeAction.project_name,
    project_uuid: opencodeAction.project_uuid,
    db_path: opencodeAction.db_path,
    candidate_key: opencodeAction.candidate_key,
    reason: 'Evidence gate authorizes exact profile bootstrap',
    evidence_basis: ['approved fixture evidence gate'],
    disposition: 'BOOTSTRAP',
    expected_before: null,
    absence_guard: {
      type: approvedEntry.type,
      section: approvedEntry.section,
      subject_type: approvedEntry.subject_type,
      subject_id: approvedEntry.subject_id,
      expected_before_count: 0,
    },
    approved_entry: approvedEntry,
    skip_audn: true,
    evidence_gate: {
      status: 'approved',
      basis: ['approved fixture evidence gate'],
    },
    history_min_rows: 1,
    audit_min_rows: 1,
  };
  const artifact = finalizeSemanticPlan({
    ...fixture.semanticPlan,
    actions: fixture.semanticPlan.actions.map(action => action.action_id === replacement.action_id ? replacement : action),
  });
  fixture.semanticPlan = artifact.plan;
  fixture.semanticPlanSha256 = artifact.sha256;
  writeFileSync(fixture.semanticPlanPath, artifact.bytes);
  writeFileSync(join(fixture.root, 'approved-semantic-plan.md'), artifact.markdownBytes);
}

function prepareArgs(fixture: CliFixture): ReturnType<typeof parseAgentIdentityCliArgs> {
  return parseAgentIdentityCliArgs([
    'prepare',
    '--targets', fixture.targetsPath,
    '--semantic-plan', fixture.semanticPlanPath,
    '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    '--run-dir', fixture.runDir,
    '--package-manifest', TEST_PACKAGE_AUTHORITY.package_manifest_path,
    '--approve-package-manifest-sha256', TEST_PACKAGE_AUTHORITY.package_manifest_sha256,
    '--approved-package-commit', TEST_PACKAGE_AUTHORITY.approved_package_commit,
    '--package-trust-tag', TEST_PACKAGE_AUTHORITY.package_trust_tag,
    '--runtime-manifest', TEST_PACKAGE_AUTHORITY.runtime_manifest_path,
    '--approve-runtime-manifest-sha256', TEST_PACKAGE_AUTHORITY.runtime_manifest_sha256,
    '--bun-executable', TEST_PACKAGE_AUTHORITY.bun_executable_path,
    '--approve-bun-executable-sha256', TEST_PACKAGE_AUTHORITY.bun_executable_sha256,
    '--git-executable', GIT_EXECUTABLE,
    '--approve-git-executable-sha256', TEST_PACKAGE_AUTHORITY.git_executable_sha256,
  ]);
}

async function prepareFixture(fixture: CliFixture): Promise<string> {
  const result = await runAgentIdentityCli(prepareArgs(fixture), {
    allowCandidateSourceForPrepare: true,
    documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
    externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
  });
  expect(result.status).toBe('PASS');
  return String((result.details as { plan_sha256: string }).plan_sha256);
}

async function createCleanCommittedRuntime(
  fixture: CliFixture,
  transformSource?: (runtimeRoot: string) => void,
): Promise<{
  root: string;
  cli: InternalTestCliModule;
  productionConsole: typeof import('../../src/cli/internal/agent-identity-production-console.js');
  migration: typeof import('../../src/migration/agent-identity.js');
  production: typeof import('../../src/migration/agent-identity-production.js');
  write: typeof import('../../src/write/tools.js');
}> {
  const sourceRoot = resolve(import.meta.dir, '..', '..');
  const runtimeRoot = join(fixture.root, 'clean-runtime');
  mkdirSync(runtimeRoot);
  cpSync(join(sourceRoot, 'src'), join(runtimeRoot, 'src'), { recursive: true });
  for (const name of ['package.json', 'tsconfig.json']) {
    if (existsSync(join(sourceRoot, name))) copyFileSync(join(sourceRoot, name), join(runtimeRoot, name));
  }
  // The runtime imports through a Windows junction. Git treats the junction
  // itself as a file-like entry, so the slash-suffixed directory pattern did
  // not ignore it and the whole-repository source-authority check correctly
  // rejected the fixture as dirty. Ignore the junction entry itself and place
  // it before the fixture commit so cleanliness is established deliberately.
  writeFileSync(join(runtimeRoot, '.gitignore'), 'node_modules\n');
  transformSource?.(runtimeRoot);
  symlinkSync(join(sourceRoot, 'node_modules'), join(runtimeRoot, 'node_modules'), 'junction');
  const git = (...args: string[]): void => {
    const result = Bun.spawnSync({
      cmd: [GIT_EXECUTABLE, ...args], cwd: runtimeRoot, stdout: 'pipe', stderr: 'pipe',
      env: buildCurrentIsolatedChildEnvironment({
        GIT_AUTHOR_NAME: 'CP060 Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'CP060 Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      }),
    });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  };
  git('init', '--quiet');
  // The governed runner-source capture disables system and global Git config.
  // Pin the fixture repository's conversion/platform settings locally before
  // staging so the authority check observes the same bytes and semantics that
  // created the commit, independent of the test runner's ambient Git config.
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.safecrlf', 'false');
  git('config', 'core.filemode', 'false');
  git('config', 'core.symlinks', 'false');
  git('add', 'src', 'package.json', 'tsconfig.json', '.gitignore');
  git('commit', '--quiet', '-m', 'fixture runtime');
  const status = Bun.spawnSync({
    cmd: [GIT_EXECUTABLE, 'status', '--porcelain=v1', '--untracked-files=all'], cwd: runtimeRoot,
    stdout: 'pipe', stderr: 'pipe',
  });
  if (status.exitCode !== 0) throw new Error(new TextDecoder().decode(status.stderr));
  if (new TextDecoder().decode(status.stdout).trim().length > 0) {
    throw new Error('clean-runtime fixture is dirty after its authority commit');
  }
  const nonce = crypto.randomUUID();
  const importedCli = await import(`${pathToFileURL(join(runtimeRoot, 'src', 'cli', 'agent-identity-migration.ts')).href}?${nonce}`) as typeof import('../../src/cli/agent-identity-migration.js');
  const cli = {
    ...importedCli,
    runAgentIdentityCli(command: AgentIdentityCliCommand, internal: AgentIdentityCliInternalOptions = {}) {
      return importedCli.withCp060AgentIdentityInternalTestAuthority(
        { fixtureRoot: fixture.root },
        execute => execute(command, internal),
      );
    },
  } as InternalTestCliModule;
  const productionConsole = await import(`${pathToFileURL(join(runtimeRoot, 'src', 'cli', 'internal', 'agent-identity-production-console.ts')).href}?${nonce}`);
  const migration = await import(`${pathToFileURL(join(runtimeRoot, 'src', 'migration', 'agent-identity.ts')).href}?${nonce}`);
  const production = await import(`${pathToFileURL(join(runtimeRoot, 'src', 'migration', 'agent-identity-production.ts')).href}?${nonce}`);
  const write = await import(`${pathToFileURL(join(runtimeRoot, 'src', 'write', 'tools.ts')).href}?${nonce}`);
  const postImportStatus = Bun.spawnSync({
    cmd: [GIT_EXECUTABLE, 'status', '--porcelain=v1', '--untracked-files=all'], cwd: runtimeRoot,
    stdout: 'pipe', stderr: 'pipe',
  });
  if (postImportStatus.exitCode !== 0) throw new Error(new TextDecoder().decode(postImportStatus.stderr));
  const postImportDirty = new TextDecoder().decode(postImportStatus.stdout).trim();
  if (postImportDirty.length > 0) {
    throw new Error(`clean-runtime fixture became dirty after module import: ${postImportDirty}`);
  }
  return { root: runtimeRoot, cli, productionConsole, migration, production, write };
}

/**
 * CP-stm-091 audit I1: the contract-v2 build whose CP-060 code prepares a genuine v2 run for the historical-contract
 * tests. 06dbba6 is canonical SAMS master before CP-stm-090/091; its CP-060 migration and CLI sources are identical to
 * the U1 base 14a59be that CP-stm-091 builds on.
 */
const CP060_CONTRACT_V2_COMMIT = '06dbba6a460750277bffb3a305eb76f455e30efd';

/**
 * Replace a clean runtime's src/ with the exact committed blobs of `commit`, read through one `git cat-file --batch`
 * process. No checkout, index or working tree of this repository is touched.
 */
function materializeCommitSource(runtimeRoot: string, commit: string): void {
  const repo = resolve(import.meta.dir, '..', '..');
  const git = (args: string[], stdin?: Uint8Array): Uint8Array => {
    const result = Bun.spawnSync({
      cmd: [GIT_EXECUTABLE, '-C', repo, ...args], stdin: stdin ?? 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: buildCurrentIsolatedChildEnvironment({}),
    });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${new TextDecoder().decode(result.stderr)}`);
    return result.stdout;
  };
  const names = new TextDecoder().decode(git(['ls-tree', '-r', '-z', '--name-only', commit, '--', 'src'])).split('\0').filter(Boolean);
  if (names.length === 0) throw new Error(`${commit} has no src tree`);
  const out = git(['cat-file', '--batch'], new TextEncoder().encode(names.map(name => `${commit}:${name}\n`).join('')));
  rmSync(join(runtimeRoot, 'src'), { recursive: true, force: true });
  let offset = 0;
  for (const name of names) {
    const newline = out.indexOf(10, offset);
    const [, kind, size] = new TextDecoder().decode(out.subarray(offset, newline)).split(' ');
    if (kind !== 'blob') throw new Error(`unexpected git object for ${name}: ${kind}`);
    const start = newline + 1;
    const end = start + Number(size);
    const path = join(runtimeRoot, ...name.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, out.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== out.length) throw new Error('git cat-file output length mismatch');
}

/** The 24 keys of a contract-v3 semantic entry expectation (semanticEntryExpectationSchema), listed independently. */
const CONTRACT_V3_EXPECTATION_KEYS = [
  'entry_id', 'version', 'type', 'section', 'title', 'content', 'content_hash', 'normalized_content_hash', 'invalid_at',
  'expired_at', 'epistemic_status', 'subject_type', 'subject_id', 'tags', 'confidence', 'confidence_source',
  'injection_priority', 'foundational', 'metadata_json', 'supersedes_entry_id', 'actor_type', 'actor_id',
  'executor_session_id', 'director_session_id',
].sort().join(',');

/**
 * The approved semantic plan as contract v2 authored it: format 2, expectations without the two v3 fields, and the
 * v2 SUPERSEDE history_min_rows of 3. The contract-v2 build's own finalizeSemanticPlan then validates it strictly.
 */
function contractV2SemanticPlan(plan: SemanticPlan): unknown {
  let stripped = 0;
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== 'object') return value;
    const entries = Object.entries(value as Record<string, unknown>);
    const expectation = entries.map(([key]) => key).sort().join(',') === CONTRACT_V3_EXPECTATION_KEYS;
    if (expectation) stripped += 1;
    return Object.fromEntries(entries
      .filter(([key]) => !(expectation && (key === 'expired_at' || key === 'confidence_source')))
      .map(([key, child]) => [key, strip(child)]));
  };
  const v2 = strip(plan) as { format_version: number; actions: Array<Record<string, unknown>> };
  if (stripped === 0) throw new Error('no semantic entry expectation found to convert');
  v2.format_version = 2;
  for (const action of v2.actions) if (action.disposition === 'SUPERSEDE') action.history_min_rows = 3;
  return v2;
}

function writePreparedReviewForRuntime(
  fixture: CliFixture,
  runtime: Awaited<ReturnType<typeof createCleanCommittedRuntime>>,
  packageAuthority: Cp060PackageAuthority = TEST_PACKAGE_AUTHORITY,
): ReturnType<typeof runtime.production.writeCp060CanonicalArtifactWithSidecar> {
  const compiled = runtime.production.compileCp060PreparedReviewArtifact({
    runDir: fixture.runDir,
    reviewedAt: '2026-07-13T12:00:00-06:00',
    packageAuthority,
  });
  return runtime.production.writeCp060CanonicalArtifactWithSidecar({
    path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.preparedReview),
    sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.preparedReviewSidecar),
    value: compiled.value,
    schema: runtime.production.PreparedReviewArtifactSchema,
  });
}

function productionArgsForRuntime(
  fixture: CliFixture,
  runtime: Awaited<ReturnType<typeof createCleanCommittedRuntime>>,
  planSha256: string,
  preparedReviewSha256: string,
  packageAuthority: Cp060PackageAuthority = TEST_PACKAGE_AUTHORITY,
): ReturnType<typeof runtime.cli.parseAgentIdentityCliArgs> {
  return runtime.cli.parseAgentIdentityCliArgs([
    'apply',
    '--plan', join(fixture.runDir, 'plan.json'),
    '--approve-plan-sha256', planSha256,
    '--stage', 'production',
    '--semantic-plan', fixture.semanticPlanPath,
    '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    '--prepared-review', join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.preparedReview),
    '--approve-prepared-review-sha256', preparedReviewSha256,
    '--approved-package-commit', packageAuthority.approved_package_commit,
    '--approved-package-manifest-sha256', packageAuthority.package_manifest_sha256,
    '--package-trust-tag', packageAuthority.package_trust_tag,
    '--package-manifest', packageAuthority.package_manifest_path,
    '--runtime-manifest', packageAuthority.runtime_manifest_path,
    '--approve-runtime-manifest-sha256', packageAuthority.runtime_manifest_sha256,
    '--bun-executable', packageAuthority.bun_executable_path,
    '--approve-bun-executable-sha256', packageAuthority.bun_executable_sha256,
    '--git-executable', packageAuthority.git_executable_path,
    '--approve-git-executable-sha256', packageAuthority.git_executable_sha256,
    '--live',
    '--fixture-test-only',
  ]);
}

interface ProductionFixtureConsoleOptions {
  terminal?: Partial<import('../../src/cli/internal/agent-identity-production-console.js').Cp060ProductionTerminalState>;
  respond?: (
    prompt: import('../../src/cli/internal/agent-identity-production-console.js').Cp060ProductionChallengePrompt,
  ) => string | Promise<string>;
  events?: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent>;
  prompts?: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060ProductionChallengePrompt>;
}

async function runProductionFixture(
  runtime: Awaited<ReturnType<typeof createCleanCommittedRuntime>>,
  command: ReturnType<typeof runtime.cli.parseAgentIdentityCliArgs>,
  internal: Parameters<typeof runtime.cli.runAgentIdentityCli>[1] = {},
  options: ProductionFixtureConsoleOptions = {},
): Promise<Awaited<ReturnType<typeof runtime.cli.runAgentIdentityCli>>> {
  const terminal = {
    stdinAttached: true,
    stdoutAttached: true,
    stdinIsTty: true,
    stdoutIsTty: true,
    stdinIsCharacterDevice: true,
    stdoutIsCharacterDevice: true,
    ...options.terminal,
  };
  return runtime.productionConsole.withCp060FixtureProductionConsoleForTest({
    console: {
      terminal,
      async displayAndReadExactResponse(prompt) {
        options.prompts?.push(prompt);
        return await (options.respond?.(prompt) ?? prompt.expectedResponse);
      },
    },
    onEvent: event => { options.events?.push(event); },
  }, () => runtime.cli.runAgentIdentityCli(command, internal));
}

function installLegacyStoredHashNormalizationProbe(runtimeRoot: string): void {
  const path = join(runtimeRoot, 'src', 'injection', 'anti-feedback.ts');
  const source = readFileSync(path, 'utf8');
  const marker = 'export function computeContentHash(content: string): string {';
  if (!source.includes(marker)) throw new Error('computeContentHash probe marker not found');
  const probe = `${marker}\n  if (content === ${JSON.stringify(LEGACY_STORED_HASH_TEST_CONTENT)}) return ${JSON.stringify(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash)};`;
  writeFileSync(path, source.replace(marker, probe));
}

function finalizeLegacyStoredHashFixture(
  fixture: CliFixture,
  runtime: Awaited<ReturnType<typeof createCleanCommittedRuntime>>,
): ReturnType<typeof runtime.migration.finalizeSemanticPlan> {
  const artifact = runtime.migration.finalizeSemanticPlan(fixture.semanticPlan);
  fixture.semanticPlan = artifact.plan;
  fixture.semanticPlanSha256 = artifact.sha256;
  writeFileSync(fixture.semanticPlanPath, artifact.bytes);
  writeFileSync(join(fixture.root, 'approved-semantic-plan.md'), artifact.markdownBytes);
  return artifact;
}

function installCp060UpdateFailureProbe(runtimeRoot: string): void {
  const toolsPath = join(runtimeRoot, 'src', 'write', 'tools.ts');
  const source = readFileSync(toolsPath, 'utf8');
  const start = source.indexOf('export async function updateEntry(');
  const end = source.indexOf('// ─── sams_supersede', start);
  if (start < 0 || end < 0) throw new Error('updateEntry source boundaries not found');
  let update = source.slice(start, end);
  // The markers match either line ending: write/tools.ts keeps mixed CRLF/LF line endings (CP-stm-091 audit I4).
  const bodyMarker = /\): Promise<UpdateOutput> \{\r?\n/u.exec(update)?.[0];
  const commitMarker = /    db\.exec\('COMMIT'\);\r?\n/u.exec(update)?.[0];
  if (!bodyMarker || !commitMarker) throw new Error('updateEntry probe markers not found');
  update = update.replace(bodyMarker, `${bodyMarker}  const cp060FollowUpProbe = input.tags !== undefined && input.subject_id === undefined;\n  if (cp060FollowUpProbe && process.env.CP060_TEST_UPDATE_FAILURE === 'before') {\n    throw new Error('cp060-test-before-commit');\n  }\n`);
  update = update.replace(commitMarker, `${commitMarker}    if (cp060FollowUpProbe && process.env.CP060_TEST_UPDATE_FAILURE === 'after') {\n      throw new Error('cp060-test-after-commit');\n    }\n`);
  writeFileSync(toolsPath, `${source.slice(0, start)}${update}${source.slice(end)}`);
}

function writeDocumentContractFixture(fixture: CliFixture): void {
  const stateModel = fixture.projects.find(project => project.name === 'state-model')!;
  const manifest = compileCp060DocumentaryContractManifest({
    stateModelRoot: stateModel.root,
    deployedConfigRoot: fixture.deployedConfigRoot,
  }).value;
  const groupContent = new Map<string, string>();
  for (const group of manifest.equality_groups) {
    const authorities = manifest.files.filter(file => file.equality_group === group.id);
    const clauseText = [...new Set(authorities.flatMap(file => file.required_clauses.map(clause => clause.exact_text)))];
    const skill = authorities[0]!.skill_contract;
    if (skill) {
      let description = `Operational ${skill.description_required_terms.join(', ')} guidance for deterministic and governed SAMS work.`;
      while (description.length < skill.minimum_description_chars) description += ' Exact authority and verification boundaries apply.';
      const headings = skill.required_headings.map((heading, index) =>
        `${index === 0 ? '#' : '##'} ${heading}\n\n` +
        `Operational section ${index + 1} defines concrete inputs, stop conditions, evidence, and verification for ${heading}.`
      ).join('\n\n');
      const clauses = clauseText.map((text, index) =>
        `${text}\n\nBinding clause ${index + 1} is applied through a distinct operational check and cannot be replaced by padding.`
      ).join('\n\n');
      groupContent.set(group.id, `---\nname: ${skill.expected_name}\ndescription: ${description}\n---\n\n${headings}\n\n${clauses}\n`);
    } else {
      const frontmatter = group.normalization === 'model_frontmatter'
        ? '---\ndescription: CP-060 governed state manager\nmodel: openai/gpt-5.6\n---\n\n'
        : '';
      groupContent.set(group.id, `${frontmatter}# CP-060 ${group.id}\n\n${clauseText.map(text => `${text}\n\nThis clause is operationally binding for the exact approved migration and ordinary governed state work.`).join('\n\n')}\n`);
    }
  }
  for (const authority of manifest.files) {
    let content: string;
    if (authority.surface_key === 'installer_manifest') {
      content = `// CP-060 installer manifest\nexport const TEMPLATE_MANIFEST = [\n${manifest.installer_mappings
        .map(mapping => `  { source: '${mapping.source}', target: '${mapping.target}' },`)
        .join('\n')}\n];\n`;
    } else if (authority.equality_group) {
      content = groupContent.get(authority.equality_group)!;
    } else {
      content = `# CP-060 ${authority.surface_key}\n\n${authority.required_clauses
        .map(clause => `${clause.exact_text}\n\nThis required clause records the complete operational contract and its verification consequence.`)
        .join('\n\n')}\n`;
    }
    while (Buffer.byteLength(content) < authority.minimum_bytes + 32) {
      content += '\nDocumentary contract detail remains substantive and plan-bound.\n';
    }
    mkdirSync(dirname(authority.path), { recursive: true });
    writeFileSync(authority.path, content);
  }
}

function insertHistoryEvidence(input: {
  db: Database;
  entryId: string;
  sequence: number;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  reason: string | null;
}): number {
  const stateId = Number(input.db.query<{ id: number }, [string]>(
    'SELECT id FROM state_entries WHERE entry_id = ?',
  ).get(input.entryId)!.id);
  const result = input.db.query(
    `INSERT INTO state_history
       (state_entry_id, action, sequence_number, field_changed, old_value, new_value,
        change_reason, actor_type, actor_id, session_id)
     VALUES (?, 'WRITE', ?, ?, ?, ?, ?, 'agent', ?, ?) RETURNING id`,
  ).get(
    stateId,
    input.sequence,
    input.field,
    input.oldValue,
    input.newValue,
    input.reason,
    DIRECTOR_ACTOR_ID,
    DIRECTOR_SESSION_ID,
  ) as { id: number };
  return Number(result.id);
}

function insertAuditEvidence(input: {
  db: Database;
  entryId: string;
  action: 'UPDATE' | 'CREATE' | 'SUPERSEDE';
  reason: string;
}): number {
  const stateId = Number(input.db.query<{ id: number }, [string]>(
    'SELECT id FROM state_entries WHERE entry_id = ?',
  ).get(input.entryId)!.id);
  const result = input.db.query(
    `INSERT INTO write_audit_log
       (action, target_state_entry_id, decision_reason, actor_type, actor_id,
        session_id, processing_tier)
     VALUES (?, ?, ?, 'agent', ?, ?, 'rule_based') RETURNING id`,
  ).get(input.action, stateId, input.reason, DIRECTOR_ACTOR_ID, DIRECTOR_SESSION_ID) as { id: number };
  return Number(result.id);
}

function updateEvidenceRows(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'UPDATE' }>,
): { historyIds: number[]; auditIds: number[] } {
  const fields = cp060UpdateChangedFields(action);
  const value = (
    entry: SemanticEntryExpectation,
    field: 'tags' | 'subject_type' | 'subject_id',
  ): string => {
    const raw = entry[field];
    return typeof raw === 'object' ? JSON.stringify(raw) : String(raw ?? '');
  };
  return {
    historyIds: fields.map((field, index) => insertHistoryEvidence({
        db,
        entryId: action.expected_before.entry_id,
        sequence: index + 1,
        field,
        oldValue: value(action.expected_before, field),
        newValue: value(action.expected_after, field),
        reason: action.reason,
      })),
    auditIds: [insertAuditEvidence({
      db,
      entryId: action.expected_before.entry_id,
      action: 'UPDATE',
      reason: `Updated fields: ${fields.join(', ')}`,
    })],
  };
}

function supersedeEvidenceRows(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  successorEntryId: string,
): { historyIds: number[]; auditIds: number[] } {
  // CP-stm-091: the governed core journals every field its retirement changes, in this order.
  const before = action.expected_before;
  const retired = db.query<{ invalid_at: string; expired_at: string }, [string]>(
    'SELECT invalid_at, expired_at FROM state_entries WHERE entry_id = ?',
  ).get(before.entry_id)!;
  const retirement: Array<[string, string, string]> = [];
  if (before.epistemic_status !== 'superseded') retirement.push(['epistemic_status', before.epistemic_status, 'superseded']);
  retirement.push(['invalid_at', 'null', retired.invalid_at], ['expired_at', 'null', retired.expired_at]);
  if (before.injection_priority !== 'ARCHIVE') retirement.push(['injection_priority', before.injection_priority, 'ARCHIVE']);
  if (before.confidence !== 0) retirement.push(['confidence', String(before.confidence), String(action.approved_predecessor_after.confidence)]);
  if (before.confidence_source !== 'bayesian') retirement.push(['confidence_source', before.confidence_source, 'bayesian']);
  return {
    historyIds: [
      ...retirement.map(([field, oldValue, newValue], index) => insertHistoryEvidence({
        db,
        entryId: before.entry_id,
        sequence: index + 1,
        field,
        oldValue,
        newValue,
        reason: field === 'epistemic_status' ? action.reason : `superseded by ${successorEntryId}`,
      })),
      insertHistoryEvidence({
        db,
        entryId: successorEntryId,
        sequence: 1,
        field: 'content',
        oldValue: null,
        newValue: action.approved_successor.content,
        reason: null,
      }),
      insertHistoryEvidence({
        db,
        entryId: successorEntryId,
        sequence: 2,
        field: 'tags',
        oldValue: JSON.stringify(action.inherited_tags),
        newValue: JSON.stringify(action.follow_up.tags),
        reason: action.reason,
      }),
    ],
    auditIds: [
      insertAuditEvidence({
        db,
        entryId: action.expected_before.entry_id,
        action: 'SUPERSEDE',
        reason: `Superseded by ${successorEntryId}: ${action.reason}`,
      }),
      insertAuditEvidence({
        db,
        entryId: successorEntryId,
        action: 'CREATE',
        reason: `Supersession replacement for ${action.expected_before.entry_id}`,
      }),
      insertAuditEvidence({
        db,
        entryId: successorEntryId,
        action: 'UPDATE',
        reason: 'Updated fields: tags',
      }),
    ],
  };
}

function bootstrapEvidenceRows(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'BOOTSTRAP' }>,
): { historyIds: number[]; auditIds: number[] } {
  return {
    historyIds: [insertHistoryEvidence({
      db,
      entryId: action.candidate_key,
      sequence: 1,
      field: 'content',
      oldValue: null,
      newValue: action.approved_entry.content,
      reason: null,
    })],
    auditIds: [insertAuditEvidence({
      db,
      entryId: action.candidate_key,
      action: 'CREATE',
      reason: 'New entry created via sams_write pipeline',
    })],
  };
}

function applySemanticFixture(fixture: CliFixture): SemanticResults {
  const results: SemanticActionResult[] = [];
  const resultBase = (action: SemanticAction) => ({
    project_uuid: action.project_uuid,
    target_db_path: action.db_path,
    core_calls: (action.disposition === 'NO_ACTION' ? []
      : action.disposition === 'SUPERSEDE' ? ['supersedeEntry', 'updateEntry']
        : action.disposition === 'UPDATE' ? ['updateEntry'] : ['writeEntry'])
      .map((symbol, ordinal) => ({
        ordinal,
        symbol: symbol as 'updateEntry' | 'supersedeEntry' | 'writeEntry',
        started_at: '2026-07-11T12:00:00-06:00',
        completed_at: '2026-07-11T12:00:01-06:00',
        monotonic_duration_ms: 1,
        output: symbol === 'supersedeEntry' && action.disposition === 'SUPERSEDE'
          ? { new_entry_id: action.expected_successor_entry_id, old_entry_id: action.expected_before.entry_id }
          : symbol === 'writeEntry' && action.disposition === 'BOOTSTRAP'
            ? { entry_id: action.candidate_key, action: 'CREATE' }
            : symbol === 'updateEntry'
              ? {
                  entry_id: action.disposition === 'SUPERSEDE' ? action.expected_successor_entry_id
                    : action.disposition === 'UPDATE' ? action.expected_before.entry_id : '',
                  version: action.disposition === 'SUPERSEDE' ? action.approved_successor.version
                    : action.disposition === 'UPDATE' ? action.expected_after.version : 0,
                  fields_changed: action.disposition === 'SUPERSEDE'
                    ? ['tags']
                    : action.disposition === 'UPDATE' ? cp060UpdateChangedFields(action) : [],
                }
              : {},
        error: null,
      })),
    started_at: '2026-07-11T12:00:00-06:00',
    completed_at: '2026-07-11T12:00:01-06:00',
    monotonic_duration_ms: 1,
    terminal_outcome: 'COMPLETED' as const,
  });
  const connections = new Map<string, Database>();
  const getDb = (path: string): Database => {
    let db = connections.get(path);
    if (!db) {
      db = new Database(path, { readwrite: true });
      db.exec('PRAGMA foreign_keys = ON');
      connections.set(path, db);
    }
    return db;
  };
  try {
    for (const action of fixture.semanticPlan.actions) {
      const db = getDb(action.db_path);
      if (action.disposition === 'UPDATE') {
        db.query(
          `UPDATE state_entries
              SET version = ?, subject_type = ?, subject_id = ?, tags = ?
            WHERE entry_id = ?`,
        ).run(
          action.expected_after.version,
          action.expected_after.subject_type,
          action.expected_after.subject_id,
          JSON.stringify(action.expected_after.tags),
          action.expected_after.entry_id,
        );
        const evidence = updateEvidenceRows(db, action);
        results.push({
          ...resultBase(action),
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'UPDATE',
          before: action.expected_before,
          after: action.expected_after,
          history_ids: evidence.historyIds,
          audit_ids: evidence.auditIds,
        });
        db.query("UPDATE project_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'backup_change_counter'").run();
      } else if (action.disposition === 'SUPERSEDE') {
        const predecessorId = Number(db.query<{ id: number }, [string]>(
          'SELECT id FROM state_entries WHERE entry_id = ?',
        ).get(action.expected_before.entry_id)!.id);
        db.query(
          `UPDATE state_entries
              SET invalid_at = '2026-07-11T18:00:00Z', expired_at = '2026-07-11T18:00:00Z', epistemic_status = 'superseded',
                  injection_priority = 'ARCHIVE', confidence = 0.4, confidence_source = 'bayesian'
            WHERE id = ?`,
        ).run(predecessorId);
        const successorId = action.expected_successor_entry_id;
        const successor = insertStateEntry({
          db,
          entryId: successorId,
          content: action.approved_successor.content,
          section: action.approved_successor.section!,
          subjectId: action.approved_successor.subject_id!,
          tags: action.approved_successor.tags,
          priority: action.approved_successor.injection_priority,
          foundational: action.approved_successor.foundational,
          metadataJson: action.approved_successor.metadata_json,
          supersedesId: predecessorId,
          actorId: action.approved_successor.actor_id,
          executorSessionId: null,
          directorSessionId: action.approved_successor.director_session_id,
          confidenceSource: 'explicit',
        });
        db.query('UPDATE state_entries SET title = ?, version = ? WHERE entry_id = ?')
          .run(action.approved_successor.title, action.approved_successor.version, successorId);
        successor.title = action.approved_successor.title;
        successor.version = action.approved_successor.version;
        successor.supersedes_entry_id = action.expected_before.entry_id;
        db.query("UPDATE project_meta SET value = ? WHERE key = 'entry_sequence'")
          .run(successorId.slice(successorId.lastIndexOf(':') + 1));
        const lineage = db.query(
          `INSERT INTO state_lineage
             (synthesized_state_entry_id, source_state_entry_id, contribution_type)
           VALUES ((SELECT id FROM state_entries WHERE entry_id = ?), ?, 'primary')
           RETURNING id`,
        ).get(successorId, predecessorId) as { id: number };
        db.query('UPDATE state_lineage SET source_session_id = ? WHERE id = ?')
          .run(fixture.semanticPlan.director_attribution.on_behalf_of_session_id, lineage.id);
        const evidence = supersedeEvidenceRows(db, action, successorId);
        const predecessorAfter: SemanticEntryExpectation = {
          ...action.expected_before,
          invalid_at: '2026-07-11T18:00:00Z',
          expired_at: '2026-07-11T18:00:00Z',
          epistemic_status: 'superseded',
          injection_priority: 'ARCHIVE',
          confidence: action.approved_predecessor_after.confidence,
          confidence_source: 'bayesian',
        };
        results.push({
          ...resultBase(action),
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'SUPERSEDE',
          before: action.expected_before,
          predecessor_after: predecessorAfter,
          successor_entry_id: successorId,
          successor_after: successor,
          lineage: {
            id: Number(lineage.id),
            predecessor_entry_id: action.expected_before.entry_id,
            successor_entry_id: successorId,
            exists: true,
          },
          follow_up_complete: true,
          history_ids: evidence.historyIds,
          audit_ids: evidence.auditIds,
        });
        db.query("UPDATE project_meta SET value = CAST(value AS INTEGER) + 2 WHERE key = 'backup_change_counter'").run();
      } else if (action.disposition === 'BOOTSTRAP') {
        const after = insertStateEntry({
          db,
          entryId: action.candidate_key,
          content: action.approved_entry.content,
          section: action.approved_entry.section!,
          subjectId: action.approved_entry.subject_id!,
          tags: action.approved_entry.tags,
          priority: action.approved_entry.injection_priority,
          foundational: action.approved_entry.foundational,
          metadataJson: action.approved_entry.metadata_json,
          actorId: action.approved_entry.actor_id,
          executorSessionId: null,
          directorSessionId: action.approved_entry.director_session_id,
          confidenceSource: 'explicit',
        });
        db.query(
          `UPDATE state_entries
              SET type = ?, title = ?, epistemic_status = ?, confidence = ?, content_hash = ?
            WHERE entry_id = ?`,
        ).run(
          action.approved_entry.type,
          action.approved_entry.title,
          action.approved_entry.epistemic_status,
          action.approved_entry.confidence,
          action.approved_entry.content_hash,
          action.candidate_key,
        );
        const exactAfter: SemanticEntryExpectation = {
          ...after,
          type: action.approved_entry.type,
          title: action.approved_entry.title,
          epistemic_status: action.approved_entry.epistemic_status,
          confidence: action.approved_entry.confidence,
          content_hash: action.approved_entry.content_hash,
          normalized_content_hash: action.approved_entry.normalized_content_hash,
        };
        db.query("UPDATE project_meta SET value = ? WHERE key = 'entry_sequence'")
          .run(action.candidate_key.slice(action.candidate_key.lastIndexOf(':') + 1));
        const evidence = bootstrapEvidenceRows(db, action);
        results.push({
          ...resultBase(action),
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'BOOTSTRAP',
          before: null,
          created_entry_id: action.candidate_key,
          after: exactAfter,
          history_ids: evidence.historyIds,
          audit_ids: evidence.auditIds,
        });
        db.query("UPDATE project_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'backup_change_counter'").run();
      } else if (action.disposition === 'NO_ACTION') {
        results.push({
          ...resultBase(action),
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'NO_ACTION',
          before: action.expected_before,
          after: action.expected_before,
          history_ids: [],
          audit_ids: [],
        });
      }
    }
  } finally {
    for (const db of connections.values()) db.close();
  }
  for (const result of results) {
    for (const call of result.core_calls) {
      if (call.symbol === 'updateEntry') {
        call.output.history_id = result.disposition === 'SUPERSEDE' ? result.history_ids.at(-1)! : result.history_ids[0]!;
      } else if (call.symbol === 'supersedeEntry' && result.disposition === 'SUPERSEDE') {
        call.output.old_entry_invalidated_at = result.predecessor_after.invalid_at;
        call.output.compact_summary_status = Math.ceil(result.successor_after.content.length / 4) <= 50 ? 'content_passthrough' : 'pending';
        call.output.successor_metadata = {
          type: { value: 'agent_state', source: 'explicit' },
          injection_priority: { value: 'ALWAYS_LOADED', source: 'explicit' },
          foundational: { value: true, source: 'explicit' }, // CP-stm-091 audit I3: compiled SUPERSEDE supplies foundational: true
          preserve_until: { value: null, source: 'inherited' },
        };
      } else if (call.symbol === 'writeEntry' && result.disposition === 'BOOTSTRAP') {
        call.output.similar_entry = null;
        call.output.compact_summary_status = Math.ceil(result.after.content.length / 4) <= 50 ? 'content_passthrough' : 'pending';
      }
    }
  }
  const barrierAfter = fixture.semanticPlan.semantic_barriers.map(barrier => {
    const db = new Database(barrier.db_path, { readonly: true });
    try {
      const max = (table: string): number => Number(
        db.query<{ value: number }, []>(`SELECT COALESCE(MAX(id), 0) AS value FROM "${table}"`).get()!.value,
      );
      return {
        project_name: barrier.project_name,
        project_uuid: barrier.project_uuid,
        db_path: barrier.db_path,
        state_entries_max_id: max('state_entries'),
        state_history_max_id: max('state_history'),
        write_audit_log_max_id: max('write_audit_log'),
        state_lineage_max_id: max('state_lineage'),
        project_entry_sequence: Number(
          db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'entry_sequence'").get()!.value,
        ),
        project_backup_change_counter: Number(
          db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'backup_change_counter'").get()!.value,
        ),
      };
    } finally {
      db.close();
    }
  });
  const structured = parseStructuredPlan(readFileSync(join(fixture.runDir, 'plan.json')));
  const targetsSha = sha256ExactBytes(readFileSync(join(fixture.runDir, 'targets.json')));
  const snapshots = parseSnapshotsManifest(readFileSync(join(fixture.runDir, 'snapshots.json')));
  const packet = parseSemanticExecutionInput(readFileSync(join(fixture.runDir, 'semantic-execution-input.json')));
  const runner = parseRunnerSourceManifest(readFileSync(join(fixture.runDir, 'runner-source.json')));
  const documentary = parseDocumentaryContractManifest(readFileSync(join(fixture.runDir, 'documentary-contract.json')));
  const frozen = parseFrozenMarkdownBaseline(readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')));
  const runId = '11111111-1111-4111-8111-111111111111';
  const executionId = '22222222-2222-4222-8222-222222222222';
  const processEvidence = { pid: 1234, process_started_at: '2026-07-11T12:00:00-06:00' };
  const attempts = results.map((result, index) => {
    const actionResult = SemanticActionResultSchema.parse({
      ...result,
      started_at: '2026-07-11T12:00:00-06:00',
      completed_at: '2026-07-11T12:00:00-06:00',
      monotonic_duration_ms: 0,
      core_calls: result.core_calls.map(call => ({
        ...call,
        started_at: '2026-07-11T12:00:00-06:00',
        completed_at: '2026-07-11T12:00:00-06:00',
        monotonic_duration_ms: 0,
      })),
    });
    const compiled = packet.value.ordered_actions.find(item => item.action_id === result.action_id)!;
    const project = structured.value.projects.find(item => item.project_name === result.project_name)!;
    return {
      artifact_status: 'SUCCESS' as const,
      attempt_id: `${String(index + 3).padStart(8, '0')}-3333-4333-8333-${String(index + 3).padStart(12, '0')}`,
      attempt_order: index,
      run_id: runId,
      execution_id: executionId,
      process: processEvidence,
      semantic_plan_sha256: fixture.semanticPlanSha256,
      structured_plan_sha256: structured.sha256,
      targets_sha256: targetsSha,
      snapshots_sha256: snapshots.sha256,
      semantic_execution_input_sha256: packet.sha256,
      runner_source_sha256: runner.sha256,
      frozen_markdown_baseline_sha256: frozen.sha256,
      documentary_contract_sha256: documentary.sha256,
      project_name: result.project_name,
      project_uuid: result.project_uuid,
      target_db_path: result.target_db_path,
      target_file_identity: project.source_file_identity,
      action_id: result.action_id,
      disposition: result.disposition,
      packet_action_sha256: sha256ExactBytes(serializeDeterministicJson(compiled)),
      expected_effects: compiled.expected_stable_effects,
      core_calls: actionResult.core_calls,
      post_call_classification: 'COMPLETE' as const,
      action_result_sha256: sha256ExactBytes(serializeDeterministicJson(actionResult)),
      started_at: '2026-07-11T12:00:00-06:00',
      completed_at: '2026-07-11T12:00:00-06:00',
      monotonic_duration_ms: 0,
      action_ids: [result.action_id],
      terminal_outcome: 'COMPLETED' as const,
      body_error: null,
      lifecycle_error: null,
      action_result: actionResult,
    };
  });
  const attemptDirectory = join(fixture.runDir, 'results', 'semantic');
  mkdirSync(attemptDirectory, { recursive: true });
  for (const attempt of attempts) {
    const artifact = SemanticAttemptEvidenceArtifactSchema.parse({
      format_version: 3,
      migration_id: AGENT_IDENTITY_MIGRATION_ID,
      executor_kind: 'cp060-deterministic-migration-runner',
      ...attempt,
    });
    writeFileSync(join(attemptDirectory, cp060AttemptEvidenceBasename(attempt)), serializeDeterministicJson(artifact));
  }
  const persisted = readCp060AttemptEvidenceDirectory({ directory: attemptDirectory });
  return {
    format_version: 3,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    executor_kind: 'cp060-deterministic-migration-runner',
    run_id: runId,
    execution_id: executionId,
    semantic_plan_sha256: fixture.semanticPlanSha256,
    structured_plan_sha256: structured.sha256,
    targets_sha256: targetsSha,
    snapshots_sha256: snapshots.sha256,
    semantic_execution_input_sha256: packet.sha256,
    runner_source_sha256: runner.sha256,
    generated_at: '2026-07-11T12:30:00-06:00',
    process: processEvidence,
    runner_source: {
      git_revision: runner.value.git_revision,
      git_tree_id: runner.value.git_tree_id,
      tracked_files_index_sha256: runner.value.tracked_files_index_sha256,
      files: runner.value.files,
    },
    director_attribution: fixture.semanticPlan.director_attribution,
    attempts: persisted.attempts,
    attempt_manifest: persisted.manifest,
    barrier_after: barrierAfter,
    results: persisted.attempts.map(attempt => attempt.action_result!),
  };
}

function verifySemanticFixture(
  fixture: CliFixture,
  semanticResultsBytes: Uint8Array,
  semanticPlanBytes: Uint8Array = finalizeSemanticPlan(fixture.semanticPlan).bytes,
) {
  return verifySemanticDatabase({
    structuredPlanBytes: readFileSync(join(fixture.runDir, 'plan.json')),
    semanticPlanBytes,
    approvedSemanticPlanSha256: fixture.semanticPlanSha256,
    semanticResultsBytes,
    targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
    snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
    semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
    runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
    documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
    frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')),
    attemptDirectory: join(fixture.runDir, 'results', 'semantic'),
  });
}

describe('CP-060 Phase 2C/3 CLI and semantic contracts', () => {
  const exactFileModeVectors = (
    scriptArgs: readonly string[] = ['prepare', '--run-dir', 'fixture-run'],
    expectedScriptArgs: readonly string[] = scriptArgs,
  ) => ({
    execArgv: ['--no-env-file', '--no-install', '--cwd', TEST_NESTED_ROOT],
    processArgv: [TEST_APPROVED_BUN_EXECUTABLE_PATH, TEST_CLI_ENTRYPOINT, ...scriptArgs],
    bunArgv: [TEST_APPROVED_BUN_EXECUTABLE_PATH, TEST_CLI_ENTRYPOINT, ...scriptArgs],
    nestedRoot: TEST_NESTED_ROOT,
    bunExecutablePath: TEST_APPROVED_BUN_EXECUTABLE_PATH,
    expectedScriptArgs,
  });

  const canonicalPrepareArgs = () => [
    'prepare',
    '--targets', resolve(TEST_PARENT, 'canonical-targets.json'),
    '--semantic-plan', resolve(TEST_PARENT, 'canonical-semantic-plan.json'),
    '--approve-semantic-plan-sha256', '1'.repeat(64),
    '--run-dir', resolve(TEST_PARENT, 'canonical-run'),
    '--package-manifest', resolve(TEST_PREPARE_PACKAGE_ROOT, 'package-manifest.json'),
    '--approve-package-manifest-sha256', '2'.repeat(64),
    '--approved-package-commit', '3'.repeat(40),
    '--package-trust-tag', 'cp060-prepared-authority-485c3884-r2',
    '--runtime-manifest', resolve(TEST_PREPARE_PACKAGE_ROOT, 'runtime-manifest.json'),
    '--approve-runtime-manifest-sha256', '4'.repeat(64),
    '--bun-executable', TEST_APPROVED_BUN_EXECUTABLE_PATH,
    '--approve-bun-executable-sha256', TEST_APPROVED_BUN_EXECUTABLE_SHA256,
    '--git-executable', TEST_APPROVED_GIT_EXECUTABLE_PATH,
    '--approve-git-executable-sha256', TEST_APPROVED_GIT_EXECUTABLE_SHA256,
  ];

  const canonicalProductionArgs = () => [
    'apply',
    '--plan', resolve(TEST_PARENT, 'canonical-run', 'plan.json'),
    '--approve-plan-sha256', '5'.repeat(64),
    '--stage', 'production',
    '--semantic-plan', resolve(TEST_PARENT, 'canonical-run', 'semantic-plan.json'),
    '--approve-semantic-plan-sha256', '1'.repeat(64),
    '--prepared-review', resolve(TEST_PARENT, 'canonical-run', 'prepared-review.json'),
    '--approve-prepared-review-sha256', '6'.repeat(64),
    '--approved-package-commit', '3'.repeat(40),
    '--approved-package-manifest-sha256', '2'.repeat(64),
    '--package-trust-tag', 'cp060-prepared-authority-485c3884-r2',
    '--package-manifest', resolve(TEST_PREPARE_PACKAGE_ROOT, 'package-manifest.json'),
    '--runtime-manifest', resolve(TEST_PREPARE_PACKAGE_ROOT, 'runtime-manifest.json'),
    '--approve-runtime-manifest-sha256', '4'.repeat(64),
    '--bun-executable', TEST_APPROVED_BUN_EXECUTABLE_PATH,
    '--approve-bun-executable-sha256', TEST_APPROVED_BUN_EXECUTABLE_SHA256,
    '--git-executable', TEST_APPROVED_GIT_EXECUTABLE_PATH,
    '--approve-git-executable-sha256', TEST_APPROVED_GIT_EXECUTABLE_SHA256,
    '--live',
  ];

  test('exact Bun file-mode execArgv/process.argv/Bun.argv vector is accepted and returns only script arguments', () => {
    const scriptArgs = ['prepare', '--targets', 'targets.json', '--run-dir', 'fixture-run'];
    expect(validateCp060BunFileModeVectors(exactFileModeVectors(scriptArgs))).toEqual(scriptArgs);
  });

  test('parsed prepare and production commands reconstruct the exact canonical launcher script vectors', () => {
    for (const args of [canonicalPrepareArgs(), canonicalProductionArgs()]) {
      expect(canonicalAgentIdentitySourceAuthorityArgs(parseAgentIdentityCliArgs(args))).toEqual(args);
    }
  });

  test('canonical source-authority argv rejects non-exact executable lexical aliases', () => {
    const executableAliases = [
      ['--bun-executable', String.raw`C:\Users\Sean\AppData\Roaming\npm\node_modules\bun\bin\.\bun.exe`],
      ['--bun-executable', 'C:/Users/Sean/AppData/Roaming/npm/node_modules/bun/bin/bun.exe'],
      ['--git-executable', String.raw`C:\Program Files\Git\cmd\..\cmd\git.exe`],
      ['--git-executable', 'C:/Program Files/Git/cmd/git.exe'],
    ] as const;
    for (const canonical of [canonicalPrepareArgs(), canonicalProductionArgs()]) {
      for (const [flag, alias] of executableAliases) {
        const variant = [...canonical];
        const valueIndex = variant.indexOf(flag) + 1;
        expect(valueIndex).toBeGreaterThan(0);
        variant[valueIndex] = alias;
        const parsed = parseAgentIdentityCliArgs(variant);
        expect(() => canonicalAgentIdentitySourceAuthorityArgs(parsed))
          .toThrow(`parsed ${flag} must equal the exact source-owned executable path`);
      }
    }
  });

  test('pinned Bun file mode exposes pre-script runtime options in execArgv and every post-script token in the argv suffix', () => {
    const probePath = resolve(TEST_PARENT, 'bun-file-mode-vector-probe.ts');
    writeFileSync(probePath, [
      'console.log(JSON.stringify({',
      '  execArgv: process.execArgv,',
      '  processArgv: process.argv,',
      '  bunArgv: Bun.argv,',
      '}));',
      '',
    ].join('\n'));
    const observe = (tail: readonly string[]) => {
      const result = Bun.spawnSync({
        cmd: [
          TEST_APPROVED_BUN_EXECUTABLE_PATH,
          '--no-env-file', '--no-install', '--cwd', TEST_NESTED_ROOT,
          ...tail,
        ],
        cwd: TEST_NESTED_ROOT,
        env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
      });
      expect(result.exitCode).toBe(0);
      expect(new TextDecoder().decode(result.stderr)).toBe('');
      return JSON.parse(new TextDecoder().decode(result.stdout)) as {
        execArgv: string[];
        processArgv: string[];
        bunArgv: string[];
      };
    };

    const beforeScript = observe(['--smol', probePath, 'sentinel']);
    expect(beforeScript.execArgv).toEqual([
      '--no-env-file', '--no-install', '--cwd', TEST_NESTED_ROOT, '--smol',
    ]);
    expect(beforeScript.processArgv).toEqual([
      TEST_APPROVED_BUN_EXECUTABLE_PATH, probePath, 'sentinel',
    ]);
    expect(beforeScript.bunArgv).toEqual(beforeScript.processArgv);

    const afterScript = observe([probePath, '--smol']);
    expect(afterScript.execArgv).toEqual([
      '--no-env-file', '--no-install', '--cwd', TEST_NESTED_ROOT,
    ]);
    expect(afterScript.processArgv).toEqual([
      TEST_APPROVED_BUN_EXECUTABLE_PATH, probePath, '--smol',
    ]);
    expect(afterScript.bunArgv).toEqual(afterScript.processArgv);
  });

  test.each([
    ['missing entry', ['--no-env-file', '--cwd', TEST_NESTED_ROOT]],
    ['reordered entries', ['--no-install', '--no-env-file', '--cwd', TEST_NESTED_ROOT]],
    ['extra entry', ['--no-env-file', '--no-install', '--cwd', TEST_NESTED_ROOT, '--smol']],
    ['non-exact cwd', ['--no-env-file', '--no-install', '--cwd', `${TEST_NESTED_ROOT}${sep}.`]],
  ] as const)('Bun file-mode authority rejects %s in process.execArgv', (_name, execArgv) => {
    expect(() => validateCp060BunFileModeVectors({
      ...exactFileModeVectors(),
      execArgv,
    })).toThrow('process.execArgv differs');
  });

  test('Bun file-mode authority rejects process.argv/Bun.argv disagreement', () => {
    expect(() => validateCp060BunFileModeVectors({
      ...exactFileModeVectors(),
      bunArgv: [TEST_APPROVED_BUN_EXECUTABLE_PATH, TEST_CLI_ENTRYPOINT, 'verify'],
    })).toThrow('process.argv and Bun.argv differ');
  });

  test('Bun file-mode authority rejects a wrong argv[0] Bun executable', () => {
    const vectors = exactFileModeVectors();
    expect(() => validateCp060BunFileModeVectors({
      ...vectors,
      processArgv: [resolve(TEST_NESTED_ROOT, 'wrong-bun.exe'), ...vectors.processArgv.slice(1)],
      bunArgv: [resolve(TEST_NESTED_ROOT, 'wrong-bun.exe'), ...vectors.bunArgv.slice(1)],
    })).toThrow('argv[0] differs');
  });

  test('Bun file-mode authority rejects a wrong argv[1] source entrypoint', () => {
    const vectors = exactFileModeVectors();
    const wrongEntrypoint = resolve(TEST_NESTED_ROOT, 'src', 'cli', 'wrong-entrypoint.ts');
    expect(() => validateCp060BunFileModeVectors({
      ...vectors,
      processArgv: [vectors.processArgv[0]!, wrongEntrypoint, ...vectors.processArgv.slice(2)],
      bunArgv: [vectors.bunArgv[0]!, wrongEntrypoint, ...vectors.bunArgv.slice(2)],
    })).toThrow('argv[1] differs');
  });

  test('Bun file-mode authority rejects missing or reordered canonical script arguments', () => {
    const canonical = canonicalPrepareArgs();
    const missing = canonical.slice(0, -2);
    const reordered = [canonical[0]!, ...canonical.slice(3, 5), ...canonical.slice(1, 3), ...canonical.slice(5)];
    expect(() => validateCp060BunFileModeVectors(exactFileModeVectors(missing, canonical)))
      .toThrow('exact canonical parsed CP-060');
    expect(() => validateCp060BunFileModeVectors(exactFileModeVectors(reordered, canonical)))
      .toThrow('exact canonical parsed CP-060');
    expect(canonicalAgentIdentitySourceAuthorityArgs(parseAgentIdentityCliArgs(reordered))).toEqual(canonical);
  });

  test.each([
    '--no-env-file', '--no-env-file=true', '--env-file', '--env-file=.env',
    '--no-install', '--install', '--install=fallback', '-i',
    '--prefer-offline', '--prefer-latest', '--cwd', `--cwd=${TEST_NESTED_ROOT}`,
    '--preload=probe.ts', '-rprobe.ts', '--config=bunfig.toml', '--watch',
    '--redis-preconnect', '--sql-preconnect', '--max-http-header-size=32768',
    '--version', '--version=true', '--revision', '-v', '-vattached',
    '--max-http-requests=1', '-dprocess.env.CP060:true', '-l.ts:ts',
  ])('Bun file-mode authority rejects extra/smuggled script argument %s by exact positive vector', extraArgument => {
    const canonical = canonicalPrepareArgs();
    expect(() => parseAgentIdentityCliArgs([...canonical, extraArgument])).toThrow();
    expect(() => validateCp060BunFileModeVectors(exactFileModeVectors([
      ...canonical, extraArgument,
    ], canonical))).toThrow('exact canonical parsed CP-060');
  });

  test.skipIf(skipWithout(TEST_PRIVATE_PARENT, import.meta.path, 'the prepare-package vector test'))('exact pinned Bun prepare vector is stopped by the retired public CLI before run-path or target access', () => {
    const packageManifest = resolve(TEST_PREPARE_PACKAGE_ROOT, 'package-manifest.json');
    const runtimeManifest = resolve(TEST_PREPARE_PACKAGE_ROOT, 'runtime-manifest.json');
    const runDir = resolve(TEST_PARENT, 'argv-authority-prepare-run-must-remain-absent');
    const missingTargets = resolve(TEST_PARENT, 'argv-authority-missing-targets.json');
    const missingSemantic = resolve(TEST_PARENT, 'argv-authority-missing-semantic.json');
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(missingTargets)).toBe(false);
    expect(existsSync(missingSemantic)).toBe(false);
    const result = Bun.spawnSync({
      cmd: [
        TEST_APPROVED_BUN_EXECUTABLE_PATH,
        '--no-env-file', '--no-install', '--cwd', TEST_NESTED_ROOT,
        TEST_CLI_ENTRYPOINT,
        'prepare',
        '--targets', missingTargets,
        '--semantic-plan', missingSemantic,
        '--approve-semantic-plan-sha256', '485c38840d0471688534c8ae5c2689a7a5da7ecda5ee32d3cbd52b769a479883',
        '--run-dir', runDir,
        '--package-manifest', packageManifest,
        '--approve-package-manifest-sha256', sha256ExactFile(packageManifest),
        '--approved-package-commit', '0'.repeat(40),
        '--package-trust-tag', 'cp060-prepared-authority-485c3884-r2',
        '--runtime-manifest', runtimeManifest,
        '--approve-runtime-manifest-sha256', sha256ExactFile(runtimeManifest),
        '--bun-executable', TEST_APPROVED_BUN_EXECUTABLE_PATH,
        '--approve-bun-executable-sha256', TEST_APPROVED_BUN_EXECUTABLE_SHA256,
        '--git-executable', TEST_APPROVED_GIT_EXECUTABLE_PATH,
        '--approve-git-executable-sha256', TEST_APPROVED_GIT_EXECUTABLE_SHA256,
      ],
      cwd: TEST_NESTED_ROOT,
      env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    });
    const stderr = new TextDecoder().decode(result.stderr);
    expect(result.exitCode).toBe(3);
    expect(stderr).toContain('CP-060 Rev12 is complete and APPLIED');
    expect(stderr).toContain('DO NOT rerun or roll back CP-060');
    expect(stderr).not.toContain('file-mode runtime vector');
    expect(stderr).not.toContain('argv[0]');
    expect(stderr).not.toContain('argv[1]');
    expect(existsSync(runDir)).toBe(false);
    expect(existsSync(missingTargets)).toBe(false);
    expect(existsSync(missingSemantic)).toBe(false);
  }, 60_000);

  test('strict command parsing requires exact flags, live acknowledgement, and no representative override', () => {
    const digest = 'a'.repeat(64);
    expect(() => parseAgentIdentityCliArgs(['apply', '--plan', 'p', '--approve-plan-sha256', digest, '--project', 'state-model']))
      .toThrow('--live');
    expect(() => parseAgentIdentityCliArgs(['rollback', '--plan', 'p', '--approve-plan-sha256', digest, '--project', 'state-model', '--live', '--representative', 'x']))
      .toThrow('Unknown flag');
    expect(() => parseAgentIdentityCliArgs(['prepare', '--targets', 't', '--semantic-plan', 's', '--approve-semantic-plan-sha256', digest, '--run-dir', 'r', '--live']))
      .toThrow('Unknown flag');
    expect(() => parseAgentIdentityCliArgs(['verify', '--plan', 'p', '--approve-plan-sha256', digest, '--stage', 'semantic']))
      .toThrow('requires both semantic-plan flags');
    expect(() => parseAgentIdentityCliArgs(['verify', '--plan', 'p', '--approve-plan-sha256', digest, '--stage', 'full']))
      .toThrow('requires both semantic-plan flags');
    const structured = parseAgentIdentityCliArgs([
      'verify', '--plan', 'p', '--approve-plan-sha256', digest, '--stage', 'structured',
    ]);
    expect(structured.command).toBe('verify');
    if (structured.command !== 'verify') throw new Error('unexpected command');
    expect(structured.stage).toBe('structured');
    expect(() => parseAgentIdentityCliArgs(['verify', '--plan', 'p', '--approve-plan-sha256', digest, '--stage', 'structured', '--semantic-plan', 's', '--approve-semantic-plan-sha256', digest]))
      .toThrow('semantic-plan-independent');
  });

  test('CLI module import does not execute main', async () => {
    const modulePath = resolve(import.meta.dir, '../../src/cli/agent-identity-migration.ts').replaceAll('\\', '/');
    const process = Bun.spawn(['bun', '--eval', `await import(${JSON.stringify(modulePath)})`], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await process.exited).toBe(0);
    expect(await new Response(process.stdout).text()).toBe('');
    expect(await new Response(process.stderr).text()).toBe('');
  });

  test('semantic plan JSON/digest/Markdown are deterministic and exact-byte authoritative', async () => {
    const fixture = await createFixture();
    const first = finalizeSemanticPlan(fixture.semanticPlan);
    const second = finalizeSemanticPlan({ ...fixture.semanticPlan, actions: [...fixture.semanticPlan.actions].reverse() });
    expect(first.bytes).toEqual(second.bytes);
    expect(first.sha256).toBe(second.sha256);
    expect(first.markdownBytes).toEqual(second.markdownBytes);
    expect(parseSemanticPlan(first.bytes).sha256).toBe(first.sha256);
    const proposedJson = new TextDecoder().decode(first.bytes);
    expect(proposedJson).not.toContain('approved_by');
    expect(proposedJson).not.toContain('approved_at');
    expect(proposedJson).toContain('requires_external_digest_approval');
    expect(first.plan.format_version).toBe(3);
    expect(first.plan.director_attribution).toEqual(EXPECTED_DIRECTOR_ATTRIBUTION);
    expect(first.plan.actions).toHaveLength(32);
    const updates = first.plan.actions.filter(
      (action): action is Extract<SemanticAction, { disposition: 'UPDATE' }> => action.disposition === 'UPDATE',
    );
    expect(updates).toHaveLength(22);
    const legacy = legacyNullSubjectUpdate(first.plan);
    expect(legacy.expected_before.subject_type).toBeNull();
    expect(legacy.expected_before.subject_id).toBeNull();
    expect(legacy.expected_before.tags).toEqual([AGENT_IDENTITY_SOURCE, 'audit', 'cp-implementation']);
    expect(legacy.expected_after.tags).toEqual([AGENT_IDENTITY_TARGET, 'audit', 'cp-implementation']);
    expect(legacy.history_min_rows).toBe(3);
    expect(cp060UpdateChangedFields(legacy)).toEqual(['tags', 'subject_type', 'subject_id']);
    const normalUpdates = updates.filter(action => action.action_id !== legacy.action_id);
    expect(normalUpdates).toHaveLength(21);
    expect(normalUpdates.every(action => action.history_min_rows === 2)).toBe(true);
    expect(normalUpdates.every(action => JSON.stringify(cp060UpdateChangedFields(action)) === JSON.stringify(['tags', 'subject_id']))).toBe(true);
    const rejectedOldTuple = structuredClone(fixture.semanticPlan);
    (rejectedOldTuple.director_attribution as { on_behalf_of_actor_type: string }).on_behalf_of_actor_type = 'principal-partner';
    expect(() => finalizeSemanticPlan(rejectedOldTuple)).toThrow();
    const rejectedWrongActorId = structuredClone(fixture.semanticPlan);
    (rejectedWrongActorId.director_attribution as { on_behalf_of_actor_id: string }).on_behalf_of_actor_id = 'Other-Principal';
    expect(() => finalizeSemanticPlan(rejectedWrongActorId)).toThrow();
    const rejectedWrongAcfRole = structuredClone(fixture.semanticPlan);
    (rejectedWrongAcfRole.director_attribution as { acf_role: string }).acf_role = 'Principal-Other';
    expect(() => finalizeSemanticPlan(rejectedWrongAcfRole)).toThrow();
    // Recording the external approval decision does not mutate the proposed bytes.
    const externalApproval = { sha256: first.sha256, approvedBy: 'fixture-user' };
    expect(externalApproval.sha256).toBe(finalizeSemanticPlan(fixture.semanticPlan).sha256);

    const normalCompatibilityPlan = structuredClone(fixture.semanticPlan);
    const normalCompatibilityUpdate = normalCompatibilityPlan.actions.find(action =>
      action.disposition === 'UPDATE' && action.action_id !== legacy.action_id
    )!;
    if (normalCompatibilityUpdate.disposition !== 'UPDATE') throw new Error('expected UPDATE');
    normalCompatibilityUpdate.expected_before.subject_id = 'Principal-Partner';
    normalCompatibilityUpdate.expected_before.tags = ['unrelated-tag'];
    normalCompatibilityUpdate.expected_after.tags = ['unrelated-tag', AGENT_IDENTITY_TARGET];
    expect(() => finalizeSemanticPlan(normalCompatibilityPlan)).not.toThrow();

    const taglessProfilePlan = structuredClone(fixture.semanticPlan);
    const taglessProfile = taglessProfilePlan.actions.find(action => action.disposition === 'SUPERSEDE')!;
    if (taglessProfile.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
    taglessProfile.expected_before.tags = ['unrelated-profile-tag', 'last_synthesized_at:2020-01-01T00:00:00-06:00'];
    taglessProfile.inherited_tags = [...taglessProfile.expected_before.tags];
    taglessProfile.follow_up.tags = [
      'unrelated-profile-tag',
      AGENT_IDENTITY_TARGET,
      `last_synthesized_at:${taglessProfile.follow_up.last_synthesized_at}`,
    ];
    taglessProfile.approved_successor.tags = [...taglessProfile.follow_up.tags];
    expect(() => finalizeSemanticPlan(taglessProfilePlan)).not.toThrow();
    const edited = Buffer.from(first.bytes);
    edited[20] = edited[20]! === 97 ? 98 : 97;
    expect(() => parseSemanticPlan(edited)).toThrow();
    expect(() => parseSemanticPlan(Buffer.concat([Buffer.from(first.bytes), Buffer.from('\n')]))).toThrow();
  });

  test('legacy null-subject UPDATE authority is exact, bounded, and rejects malformed variants', async () => {
    const fixture = await createFixture();
    const rejectLegacyMutation = (
      mutate: (action: Extract<SemanticAction, { disposition: 'UPDATE' }>) => void,
    ): void => {
      const plan = structuredClone(fixture.semanticPlan);
      mutate(legacyNullSubjectUpdate(plan));
      expect(() => finalizeSemanticPlan(plan)).toThrow('non-approved field');
    };

    rejectLegacyMutation(action => { action.expected_before.subject_type = 'agent'; });
    rejectLegacyMutation(action => { action.expected_before.subject_id = AGENT_IDENTITY_SOURCE; });
    rejectLegacyMutation(action => {
      action.expected_before.subject_type = 'agent';
      action.expected_before.subject_id = 'Principal-Partner';
    });
    rejectLegacyMutation(action => {
      action.expected_before.subject_type = 'agent';
      action.expected_before.subject_id = 'other-agent';
    });

    for (const tags of [
      ['audit', 'cp-implementation'],
      [AGENT_IDENTITY_SOURCE, AGENT_IDENTITY_SOURCE, 'audit', 'cp-implementation'],
      ['Principal-Partner', 'audit', 'cp-implementation'],
      [`agent:${AGENT_IDENTITY_SOURCE}`, 'audit', 'cp-implementation'],
      [AGENT_IDENTITY_TARGET, 'audit', 'cp-implementation'],
    ]) {
      rejectLegacyMutation(action => {
        action.expected_before.tags = tags;
        action.expected_after.tags = [AGENT_IDENTITY_TARGET, 'audit', 'cp-implementation'];
      });
    }

    rejectLegacyMutation(action => { action.history_min_rows = 2; });

    const wrongCandidate = structuredClone(fixture.semanticPlan);
    const normal = wrongCandidate.actions.find(action =>
      action.disposition === 'UPDATE' &&
      action.action_id !== legacyNullSubjectUpdate(wrongCandidate).action_id
    )!;
    if (normal.disposition !== 'UPDATE') throw new Error('expected normal UPDATE');
    normal.expected_before.subject_type = null;
    normal.expected_before.subject_id = null;
    normal.expected_before.tags = [AGENT_IDENTITY_SOURCE, 'audit', 'cp-implementation'];
    normal.expected_after.subject_type = 'agent';
    normal.expected_after.subject_id = AGENT_IDENTITY_TARGET;
    normal.expected_after.tags = [AGENT_IDENTITY_TARGET, 'audit', 'cp-implementation'];
    normal.history_min_rows = 3;
    expect(() => finalizeSemanticPlan(wrongCandidate)).toThrow('non-approved field');

    const normalWrongCardinality = structuredClone(fixture.semanticPlan);
    const normalCardinalityAction = normalWrongCardinality.actions.find(action =>
      action.disposition === 'UPDATE' &&
      action.action_id !== legacyNullSubjectUpdate(normalWrongCardinality).action_id
    )!;
    if (normalCardinalityAction.disposition !== 'UPDATE') throw new Error('expected normal UPDATE');
    normalCardinalityAction.history_min_rows = 3;
    expect(() => finalizeSemanticPlan(normalWrongCardinality)).toThrow('non-approved field');
  });

  test('legacy stored-hash UPDATE authority is exact, mandatory, and slot-bound', async () => {
    const fixture = await createFixture({ legacyStoredHash: true });
    const runtime = await createCleanCommittedRuntime(fixture, installLegacyStoredHashNormalizationProbe);
    const artifact = finalizeLegacyStoredHashFixture(fixture, runtime);
    expect(runtime.migration.parseSemanticPlan(artifact.bytes).sha256).toBe(artifact.sha256);
    expect(artifact.plan.format_version).toBe(3);
    expect(artifact.plan.actions).toHaveLength(32);
    const updates = artifact.plan.actions.filter(
      (action): action is Extract<SemanticAction, { disposition: 'UPDATE' }> => action.disposition === 'UPDATE',
    );
    expect(updates).toHaveLength(22);
    const legacyHash = legacyStoredHashUpdate(artifact.plan);
    expect(legacyHash.expected_before.content_hash).toBe(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash);
    expect(legacyHash.expected_before.normalized_content_hash).toBe(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash);
    expect(legacyHash.expected_after.content_hash).toBe(legacyHash.expected_before.content_hash);
    expect(legacyHash.expected_after.normalized_content_hash).toBe(legacyHash.expected_before.normalized_content_hash);
    expect(legacyHash.expected_after.content).toBe(legacyHash.expected_before.content);
    expect(cp060UpdateChangedFields(legacyHash)).toEqual(['tags', 'subject_id']);
    expect(legacyHash.history_min_rows).toBe(2);
    const legacyNull = legacyNullSubjectUpdate(artifact.plan);
    expect(cp060UpdateChangedFields(legacyNull)).toEqual(['tags', 'subject_type', 'subject_id']);

    const reject = (mutate: (plan: SemanticPlan) => void): void => {
      const plan = structuredClone(artifact.plan);
      mutate(plan);
      expect(() => runtime.migration.finalizeSemanticPlan(plan)).toThrow();
    };
    reject(plan => {
      const action = legacyStoredHashUpdate(plan);
      action.expected_before.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
      action.expected_after.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
    });
    reject(plan => { legacyStoredHashUpdate(plan).expected_before.content_hash = '1'.repeat(64); });
    reject(plan => { legacyStoredHashUpdate(plan).expected_after.content_hash = '2'.repeat(64); });
    reject(plan => { legacyStoredHashUpdate(plan).expected_before.normalized_content_hash = '3'.repeat(64); });
    reject(plan => { legacyStoredHashUpdate(plan).expected_after.normalized_content_hash = '4'.repeat(64); });
    reject(plan => { legacyStoredHashUpdate(plan).expected_before.content += ' before drift'; });
    reject(plan => { legacyStoredHashUpdate(plan).expected_after.content += ' after drift'; });
    reject(plan => { legacyStoredHashUpdate(plan).project_name = 'opencode-pr'; });
    reject(plan => { legacyStoredHashUpdate(plan).project_uuid = plan.semantic_barriers.find(item => item.project_name === 'opencode-pr')!.project_uuid; });
    reject(plan => {
      const action = legacyStoredHashUpdate(plan);
      action.candidate_key = `${action.project_uuid}:485`;
      action.expected_before.entry_id = action.candidate_key;
      action.expected_after.entry_id = action.candidate_key;
    });
    reject(plan => { legacyStoredHashUpdate(plan).candidate_class = 'active_profile'; });
    reject(plan => {
      const second = plan.actions.find(action =>
        action.disposition === 'UPDATE' && action.action_id !== legacyStoredHashUpdate(plan).action_id
      )!;
      if (second.disposition !== 'UPDATE') throw new Error('expected second UPDATE');
      second.expected_before.content = LEGACY_STORED_HASH_TEST_CONTENT;
      second.expected_after.content = LEGACY_STORED_HASH_TEST_CONTENT;
      second.expected_before.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash;
      second.expected_after.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash;
      second.expected_before.normalized_content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
      second.expected_after.normalized_content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
    });
    reject(plan => {
      const supersede = plan.actions.find(action => action.disposition === 'SUPERSEDE')!;
      if (supersede.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
      supersede.expected_before.content = LEGACY_STORED_HASH_TEST_CONTENT;
      supersede.expected_before.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash;
      supersede.expected_before.normalized_content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
    });
    reject(plan => {
      const noAction = plan.actions.find(action =>
        action.disposition === 'NO_ACTION' && action.expected_before !== null
      )!;
      if (noAction.disposition !== 'NO_ACTION' || noAction.expected_before === null) throw new Error('expected historical NO_ACTION');
      noAction.expected_before.content = LEGACY_STORED_HASH_TEST_CONTENT;
      noAction.expected_before.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash;
      noAction.expected_before.normalized_content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
    });
    reject(plan => {
      const current = plan.actions.find(action => action.candidate_class === 'opencode_profile')!;
      const template = semanticTemplate({
        content: LEGACY_STORED_HASH_TEST_CONTENT,
        section: 'Performance Patterns',
        version: 1,
        supersedesEntryId: null,
        tags: [AGENT_IDENTITY_TARGET, 'last_synthesized_at:2026-07-11T12:00:00-06:00'],
        metadataJson: JSON.stringify({ tags_source: 'agent', compact_summary_source: 'content_passthrough' }),
      });
      template.content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash;
      template.normalized_content_hash = APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash;
      const replacement: SemanticAction = {
        action_id: current.action_id,
        candidate_class: 'opencode_profile',
        project_name: current.project_name,
        project_uuid: current.project_uuid,
        db_path: current.db_path,
        candidate_key: current.candidate_key,
        reason: 'Fixture bootstrap must remain strict',
        evidence_basis: ['fixture'],
        disposition: 'BOOTSTRAP',
        expected_before: null,
        absence_guard: { type: 'agent_state', section: 'Performance Patterns', subject_type: 'agent', subject_id: AGENT_IDENTITY_TARGET, expected_before_count: 0 },
        approved_entry: template,
        skip_audn: true,
        evidence_gate: { status: 'approved', basis: ['fixture'] },
        history_min_rows: 1,
        audit_min_rows: 1,
      };
      plan.actions = plan.actions.map(action => action.action_id === replacement.action_id ? replacement : action);
    });
  }, 30_000);

  test('prepare creates five snapshots and runs the manifest-only full rehearsal lifecycle', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const externalPath = join(fixture.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.externalAuthority);
    const externalBytes = readFileSync(externalPath);
    const external = parseCp060ExternalAuthorityArtifact(externalBytes);
    expect(external.sha256).toBe(TEST_EXTERNAL_ARTIFACT.sha256);
    expect(external.bytes).toEqual(TEST_EXTERNAL_ARTIFACT.bytes);
    expect(readFileSync(join(fixture.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.externalAuthoritySidecar), 'utf8'))
      .toBe(`${external.sha256}\n`);
    const preparedRunner = parseRunnerSourceManifest(readFileSync(join(fixture.runDir, 'runner-source.json')));
    expect(preparedRunner.value.format_version).toBe(6);
    expect(preparedRunner.value.external_authority_sha256).toBe(external.sha256);
    const preparedPlan = parseStructuredPlan(readFileSync(join(fixture.runDir, 'plan.json')));
    expect(preparedPlan.value.runner_source_sha256).toBe(preparedRunner.sha256);
    expect(existsSync(join(fixture.runDir, 'snapshots', 'federation.db'))).toBe(true);
    for (const name of PROJECT_NAMES) {
      expect(existsSync(join(fixture.runDir, 'snapshots', `${name}.sams.db`))).toBe(true);
    }
    const report = JSON.parse(readFileSync(join(fixture.runDir, 'rehearsal', 'rehearsal-report.json'), 'utf8')) as {
      format_version: number;
      status: string;
      plan_sha256: string;
      protected_session_agent_baseline_unchanged: boolean;
      lifecycle: string[];
    };
    expect(report.format_version).toBe(3);
    expect(RehearsalReportSchema.safeParse(report).success).toBe(true);
    expect(RehearsalReportSchema.safeParse({ ...report, format_version: 2 }).success).toBe(false);
    expect(report.status).toBe('PASS');
    expect(report.plan_sha256).toBe(JSON.parse(readFileSync(join(fixture.runDir, 'plan.json'), 'utf8')).rehearsal_authority_sha256);
    expect(report.protected_session_agent_baseline_unchanged).toBe(true);
    expect(report.lifecycle).toEqual([
      'APPLIED', 'VERIFY_PASS', 'ALREADY_APPLIED', 'ROLLED_BACK',
      'ALREADY_ROLLED_BACK', 'APPLIED', 'VERIFY_PASS',
    ]);
    const packet = parseSemanticExecutionInput(
      readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
    ).value;
    expect(packet.ordered_actions.every(action =>
      JSON.stringify(action.director_attribution) === JSON.stringify(EXPECTED_DIRECTOR_ATTRIBUTION)
    )).toBe(true);
    expect(packet.ordered_actions.flatMap(action => action.core_calls).every(call =>
      call.input.on_behalf_of_actor_type === CP060_DIRECTOR_ACTOR_TYPE &&
      call.input.on_behalf_of_actor_id === DIRECTOR_ACTOR_ID &&
      call.input.on_behalf_of_session_id === DIRECTOR_SESSION_ID &&
      !('acf_role' in call.input)
    )).toBe(true);
    const legacyAuthority = legacyNullSubjectUpdate(fixture.semanticPlan);
    const legacyCompiled = packet.ordered_actions.find(action => action.action_id === legacyAuthority.action_id)!;
    expect(legacyCompiled.core_calls).toHaveLength(1);
    expect(legacyCompiled.core_calls[0]!.symbol).toBe('updateEntry');
    expect('target_project' in legacyCompiled.core_calls[0]!.input).toBe(false);
    expect(legacyCompiled.expected_stable_effects).toEqual({
      state_entries_delta: 0,
      state_history_delta: 3,
      write_audit_log_delta: 1,
      state_lineage_delta: 0,
      entry_sequence_delta: 0,
      backup_change_counter_delta: 1,
      fts_logical_change: true,
      new_vec_rows: 0,
    });
    const normalCompiled = packet.ordered_actions.filter(action =>
      action.disposition === 'UPDATE' && action.action_id !== legacyAuthority.action_id
    );
    expect(normalCompiled).toHaveLength(21);
    expect(normalCompiled.every(action => action.expected_stable_effects.state_history_delta === 2)).toBe(true);
  });

  test('prepare refuses stale run directories, wrong digest, and reviewed Markdown mismatch without snapshots', async () => {
    const stale = await createFixture();
    mkdirSync(stale.runDir);
    await expect(runAgentIdentityCli(prepareArgs(stale), {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('absent run directory');

    const digest = await createFixture();
    const wrong = prepareArgs(digest);
    if (wrong.command !== 'prepare') throw new Error('unexpected command');
    wrong.approvedSemanticPlanSha256 = '0'.repeat(64);
    await expect(runAgentIdentityCli(wrong, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('approved digest');
    expect(existsSync(digest.runDir)).toBe(false);

    const markdown = await createFixture();
    writeFileSync(join(markdown.root, 'approved-semantic-plan.md'), '# altered\n');
    await expect(runAgentIdentityCli(prepareArgs(markdown), {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('Markdown');
    expect(existsSync(markdown.runDir)).toBe(false);
    // CP-stm-106 G1: load hardening (state-model:1463 item 3): 8-10 s in the control Full, over 20 s at ~90% host CPU.
  }, 60_000);

  test('apply/verify/rollback require plan-bound PASS rehearsal and preserve Fresh', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const planPath = join(fixture.runDir, 'plan.json');
    for (const project of PROJECT_NAMES) {
      const result = await runAgentIdentityCli(parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--stage', 'structured', '--project', project, '--live', '--fixture-test-only',
      ]));
      expect(result.status).toBe('PASS');
    }
    const verifyResult = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha, '--stage', 'structured',
    ]));
    expect(verifyResult.status).toBe('PASS');
    const context = fixture.projects.find(project => project.name === 'context-management')!;
    const db = new Database(context.dbPath, { readonly: true });
    try {
      expect(db.query<{ cnt: number }, []>(
        "SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id = 'principal-partner-fresh' COLLATE BINARY",
      ).get()!.cnt).toBe(1);
    } finally {
      db.close();
    }
    const rollback = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'rollback', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--project', 'state-model', '--live', '--fixture-test-only',
    ]));
    expect((rollback.details as { result: { outcome: string } }).result.outcome).toBe('ROLLED_BACK');
    const noOp = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'rollback', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--project', 'state-model', '--live', '--fixture-test-only',
    ]));
    expect((noOp.details as { result: { outcome: string } }).result.outcome).toBe('ALREADY_ROLLED_BACK');
  });

  test('apply rejects semantic edits, plan edits, and stale/mismatched rehearsal authority', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const planPath = join(fixture.runDir, 'plan.json');
    const alteredPlan = Buffer.from(readFileSync(planPath));
    alteredPlan[10] = alteredPlan[10]! === 97 ? 98 : 97;
    writeFileSync(planPath, alteredPlan);
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'structured', '--project', 'state-model', '--live', '--fixture-test-only',
    ]))).rejects.toThrow('approved digest');

    const rehearsal = await createFixture();
    const rehearsalPlanSha = await prepareFixture(rehearsal);
    const reportPath = join(rehearsal.runDir, 'rehearsal', 'rehearsal-report.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    report.plan_sha256 = 'f'.repeat(64);
    writeFileSync(reportPath, serializeDeterministicJson(report));
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', join(rehearsal.runDir, 'plan.json'),
      '--approve-plan-sha256', rehearsalPlanSha, '--stage', 'structured', '--project', 'state-model', '--live', '--fixture-test-only',
    ]))).rejects.toThrow('rehearsal PASS report');
    // CP-stm-106 G1: load hardening (state-model:1463 item 3): 8-10 s in the control Full, over 20 s at ~90% host CPU.
  }, 60_000);

  test('read-only semantic verifier detects live/result/hash/lineage/follow-up mismatches', async () => {
    const fixture = await createFixture();
    await prepareFixture(fixture);
    const results = applySemanticFixture(fixture);
    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const resultBytes = serializeSemanticResults(results);
    const targetsBytes = readFileSync(fixture.targetsPath);
    const clean = verifySemanticFixture(fixture, resultBytes, planBytes);
    expect(clean.violations).toEqual([]);
    expect(clean.passed).toBe(true);

    const provenanceAction = fixture.semanticPlan.actions.find(action => action.disposition === 'SUPERSEDE')!;
    const provenanceResult = results.results.find(
      result => result.action_id === provenanceAction.action_id && result.disposition === 'SUPERSEDE',
    )!;
    if (provenanceAction.disposition !== 'SUPERSEDE' || provenanceResult.disposition !== 'SUPERSEDE') {
      throw new Error('expected supersession provenance fixture');
    }
    const provenanceDb = new Database(provenanceAction.db_path, { readwrite: true });
    try {
      const mutations: Array<[string, string, string | null]> = [
        ['actor_type', 'system', provenanceAction.approved_successor.actor_type],
        ['actor_id', 'wrong-director', provenanceAction.approved_successor.actor_id],
        ['executor_session_id', 'wrong-executor', null],
        ['director_session_id', 'wrong-director-session', provenanceAction.approved_successor.director_session_id],
      ];
      for (const [field, wrongValue, approvedValue] of mutations) {
        provenanceDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(wrongValue, provenanceResult.successor_entry_id);
        const mismatch = verifySemanticFixture(fixture, resultBytes, planBytes);
        expect(mismatch.passed).toBe(false);
        provenanceDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(approvedValue, provenanceResult.successor_entry_id);
      }
      provenanceDb.query('UPDATE state_entries SET version = 1 WHERE entry_id = ?')
        .run(provenanceResult.successor_entry_id);
      const impossibleCompletedVersion = verifySemanticFixture(fixture, resultBytes, planBytes);
      expect(impossibleCompletedVersion.passed).toBe(false);
      provenanceDb.query('UPDATE state_entries SET version = 2 WHERE entry_id = ?')
        .run(provenanceResult.successor_entry_id);
    } finally {
      provenanceDb.close();
    }

    const firstUpdate = fixture.semanticPlan.actions.find(action => action.disposition === 'UPDATE')!;
    const firstUpdateResult = results.results.find(
      result => result.action_id === firstUpdate.action_id && result.disposition === 'UPDATE',
    )!;
    if (firstUpdate.disposition !== 'UPDATE' || firstUpdateResult.disposition !== 'UPDATE') {
      throw new Error('expected update evidence fixture');
    }
    const evidenceDb = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      evidenceDb.query("UPDATE write_audit_log SET action = 'CREATE' WHERE id = ?")
        .run(firstUpdateResult.audit_ids[0]!);
    } finally {
      evidenceDb.close();
    }
    const footprintMismatch = verifySemanticFixture(fixture, resultBytes, planBytes);
    expect(footprintMismatch.passed).toBe(false);
    expect(footprintMismatch.violations.some(value => value.includes('evidence footprint mismatch'))).toBe(true);
    const evidenceRestore = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      evidenceRestore.query("UPDATE write_audit_log SET action = 'UPDATE' WHERE id = ?")
        .run(firstUpdateResult.audit_ids[0]!);
    } finally {
      evidenceRestore.close();
    }

    const db = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      db.query("UPDATE state_entries SET tags = '[\"wrong\"]' WHERE entry_id = ?")
        .run(firstUpdate.expected_after.entry_id);
    } finally {
      db.close();
    }
    const liveMismatch = verifySemanticFixture(fixture, resultBytes, planBytes);
    expect(liveMismatch.passed).toBe(false);
    expect(liveMismatch.violations.some(value => value.includes('UPDATE state mismatch'))).toBe(true);

    const restore = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      restore.query('UPDATE state_entries SET tags = ? WHERE entry_id = ?')
        .run(JSON.stringify(firstUpdate.expected_after.tags), firstUpdate.expected_after.entry_id);
    } finally {
      restore.close();
    }

    const resultMismatch: SemanticResults = {
      ...results,
      results: results.results.map(result => result.action_id === firstUpdate.action_id && result.disposition === 'UPDATE'
        ? { ...result, after: { ...result.after, title: 'wrong result title' } }
        : result),
    };
    const resultMismatchCheck = verifySemanticFixture(fixture, serializeSemanticResults(resultMismatch), planBytes);
    expect(resultMismatchCheck.passed).toBe(false);
    expect(resultMismatchCheck.violations.some(value => value.includes('UPDATE state mismatch'))).toBe(true);
    expect(() => verifySemanticFixture(
      fixture,
      Buffer.concat([Buffer.from(resultBytes), Buffer.from('\n')]),
      planBytes,
    )).toThrow();

    const contentDb = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      contentDb.query('UPDATE state_entries SET content = ? WHERE entry_id = ?')
        .run('tampered content without matching hash', firstUpdate.expected_after.entry_id);
    } finally {
      contentDb.close();
    }
    const contentMismatch = verifySemanticFixture(fixture, resultBytes, planBytes);
    expect(contentMismatch.passed).toBe(false);
    expect(contentMismatch.violations.some(value => value.includes('UPDATE state mismatch'))).toBe(true);
    const contentRestore = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      contentRestore.query('UPDATE state_entries SET content = ? WHERE entry_id = ?')
        .run(firstUpdate.expected_after.content, firstUpdate.expected_after.entry_id);
    } finally {
      contentRestore.close();
    }

    const supersedeAction = fixture.semanticPlan.actions.find(action => action.disposition === 'SUPERSEDE')!;
    const supersedeResult = results.results.find(result =>
      result.disposition === 'SUPERSEDE' && result.action_id === supersedeAction.action_id
    )!;
    if (supersedeAction.disposition !== 'SUPERSEDE' || supersedeResult.disposition !== 'SUPERSEDE') {
      throw new Error('expected supersede fixture');
    }
    const lineageDb = new Database(supersedeAction.db_path, { readwrite: true });
    try {
      lineageDb.query(
        `DELETE FROM state_lineage
          WHERE synthesized_state_entry_id = (
            SELECT id FROM state_entries WHERE entry_id = ?
          )`,
      ).run(supersedeResult.successor_entry_id);
    } finally {
      lineageDb.close();
    }
    const lineageMismatch = verifySemanticFixture(fixture, resultBytes, planBytes);
    expect(lineageMismatch.passed).toBe(false);
    expect(lineageMismatch.violations.some(value => value.includes('lineage mismatch'))).toBe(true);
    expect(lineageMismatch.recoveryRequiredActionIds).not.toContain(supersedeAction.action_id);

    let incompleteHistoryMax = 0;
    let incompleteAuditMax = 0;
    const recoveryDb = new Database(supersedeAction.db_path, { readwrite: true });
    try {
      recoveryDb.query(
        `INSERT INTO state_lineage
           (id, synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type)
         VALUES (?,
           (SELECT id FROM state_entries WHERE entry_id = ?),
           (SELECT id FROM state_entries WHERE entry_id = ?),
           ?, 'primary')`,
      ).run(
        supersedeResult.lineage.id,
        supersedeResult.successor_entry_id,
        supersedeAction.expected_before.entry_id,
        fixture.semanticPlan.director_attribution.on_behalf_of_session_id,
      );
      recoveryDb.query(
        `UPDATE state_entries
            SET version = 1, tags = ?
          WHERE entry_id = ?`,
      ).run(JSON.stringify(supersedeAction.inherited_tags), supersedeResult.successor_entry_id);
      recoveryDb.query('DELETE FROM state_history WHERE id = ?').run(supersedeResult.history_ids.at(-1)!); // the follow-up tags row (CP-stm-091: last of n + 2)
      recoveryDb.query('DELETE FROM write_audit_log WHERE id = ?').run(supersedeResult.audit_ids[2]!);
      incompleteHistoryMax = Number(recoveryDb.query<{ value: number }, []>(
        'SELECT COALESCE(MAX(id), 0) AS value FROM state_history',
      ).get()!.value);
      incompleteAuditMax = Number(recoveryDb.query<{ value: number }, []>(
        'SELECT COALESCE(MAX(id), 0) AS value FROM write_audit_log',
      ).get()!.value);
    } finally {
      recoveryDb.close();
    }
    const incompleteSuccessor = {
      ...supersedeResult.successor_after,
      version: 1,
      tags: supersedeAction.inherited_tags,
    };
    const incomplete: SemanticResults = {
      ...results,
      barrier_after: results.barrier_after.map(barrier => barrier.project_name === supersedeAction.project_name
        ? {
            ...barrier,
            state_history_max_id: incompleteHistoryMax,
            write_audit_log_max_id: incompleteAuditMax,
          }
        : barrier),
      results: results.results.map(result => result.action_id === supersedeResult.action_id && result.disposition === 'SUPERSEDE'
        ? {
            ...result,
            terminal_outcome: 'SUPERSEDED_METADATA_INCOMPLETE',
            follow_up_complete: false,
            successor_after: incompleteSuccessor,
            history_ids: result.history_ids.slice(0, -1),
            audit_ids: result.audit_ids.slice(0, 2),
          }
        : result),
    };
    const baseGuardDb = new Database(supersedeAction.db_path, { readwrite: true });
    try {
      const nonRecoverableMutations: Array<[string, string | number, string | number]> = [
        ['tags', JSON.stringify(['wrong-base-tags']), JSON.stringify(supersedeAction.inherited_tags)],
        ['injection_priority', 'SEARCH_AVAILABLE', supersedeAction.approved_successor.injection_priority],
        ['foundational', 0, supersedeAction.approved_successor.foundational ? 1 : 0],
        ['metadata', JSON.stringify({ wrong: true }), supersedeAction.approved_successor.metadata_json ?? 'null'],
      ];
      for (const [field, wrongValue, approvedValue] of nonRecoverableMutations) {
        baseGuardDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(wrongValue, supersedeResult.successor_entry_id);
        const rejectedRecovery = verifySemanticFixture(fixture, serializeSemanticResults(incomplete), planBytes);
        expect(rejectedRecovery.recoveryRequiredActionIds).not.toContain(supersedeResult.action_id);
        baseGuardDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(approvedValue, supersedeResult.successor_entry_id);
      }
    } finally {
      baseGuardDb.close();
    }
    const incompleteCheck = verifySemanticFixture(fixture, serializeSemanticResults(incomplete), planBytes);
    expect(incompleteCheck.passed).toBe(false);
    expect(incompleteCheck.recoveryRequiredActionIds).toContain(supersedeResult.action_id);

    let recoveredHistoryId = 0;
    let recoveredAuditId = 0;
    let recoveredHistoryMax = 0;
    let recoveredAuditMax = 0;
    const recoveredDb = new Database(supersedeAction.db_path, { readwrite: true });
    try {
      recoveredDb.query(
        `UPDATE state_entries
            SET version = 2, tags = ?
          WHERE entry_id = ?`,
      ).run(
        JSON.stringify(supersedeAction.follow_up.tags),
        supersedeResult.successor_entry_id,
      );
      recoveredHistoryId = insertHistoryEvidence({
        db: recoveredDb,
        entryId: supersedeResult.successor_entry_id,
        sequence: 2,
        field: 'tags',
        oldValue: JSON.stringify(supersedeAction.inherited_tags),
        newValue: JSON.stringify(supersedeAction.follow_up.tags),
        reason: supersedeAction.reason,
      });
      recoveredAuditId = insertAuditEvidence({
        db: recoveredDb,
        entryId: supersedeResult.successor_entry_id,
        action: 'UPDATE',
        reason: 'Updated fields: tags',
      });
      recoveredHistoryMax = Number(recoveredDb.query<{ value: number }, []>(
        'SELECT COALESCE(MAX(id), 0) AS value FROM state_history',
      ).get()!.value);
      recoveredAuditMax = Number(recoveredDb.query<{ value: number }, []>(
        'SELECT COALESCE(MAX(id), 0) AS value FROM write_audit_log',
      ).get()!.value);
    } finally {
      recoveredDb.close();
    }
    const recoveredResults = results.results.map(result => result.action_id === supersedeResult.action_id && result.disposition === 'SUPERSEDE'
      ? {
          ...result,
          terminal_outcome: 'RECOVERED_COMMIT' as const,
          follow_up_complete: true,
          history_ids: [...result.history_ids.slice(0, -1), recoveredHistoryId],
          audit_ids: [...result.audit_ids.slice(0, 2), recoveredAuditId],
        }
      : result);
    const recovered: SemanticResults = {
      ...results,
      barrier_after: results.barrier_after.map(barrier => barrier.project_name === supersedeAction.project_name
        ? {
            ...barrier,
            state_history_max_id: recoveredHistoryMax,
            write_audit_log_max_id: recoveredAuditMax,
          }
        : barrier),
      results: recoveredResults,
      attempts: results.attempts.map(attempt => {
        if (attempt.action_id !== supersedeResult.action_id) return attempt;
        const actionResult = recoveredResults.find(result => result.action_id === attempt.action_id)!;
        return SemanticAttemptSchema.parse({
          ...attempt,
          terminal_outcome: actionResult.terminal_outcome,
          action_result: actionResult,
          action_result_sha256: sha256ExactBytes(serializeDeterministicJson(SemanticActionResultSchema.parse(actionResult))),
        });
      }),
    };
    const recoveredAttempt = recovered.attempts.find(attempt => attempt.action_id === supersedeResult.action_id)!;
    const recoveredArtifact = SemanticAttemptEvidenceArtifactSchema.parse({
      format_version: 3,
      migration_id: AGENT_IDENTITY_MIGRATION_ID,
      executor_kind: 'cp060-deterministic-migration-runner',
      ...recoveredAttempt,
    });
    writeFileSync(
      join(fixture.runDir, 'results', 'semantic', cp060AttemptEvidenceBasename(recoveredAttempt)),
      serializeDeterministicJson(recoveredArtifact),
    );
    const recoveredEvidence = readCp060AttemptEvidenceDirectory({ directory: join(fixture.runDir, 'results', 'semantic') });
    recovered.attempts = recoveredEvidence.attempts;
    recovered.attempt_manifest = recoveredEvidence.manifest;
    const recoveredCheck = verifySemanticFixture(fixture, serializeSemanticResults(recovered), planBytes);
    expect(recoveredCheck.passed).toBe(true);
    expect(recoveredCheck.recoveryRequiredActionIds).toEqual([]);
  });

  test('semantic verification closes the post-write Session Performance census', async () => {
    const fixture = await createFixture();
    await prepareFixture(fixture);
    const results = applySemanticFixture(fixture);
    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const targetsBytes = readFileSync(fixture.targetsPath);
    const resultBytes = serializeSemanticResults(results);
    const project = fixture.projects.find(candidate => candidate.name === 'state-model')!;
    const verify = () => verifySemanticFixture(fixture, resultBytes, planBytes);
    expect(verify().passed).toBe(true);

    const variants = [
      { id: `${project.uuid}:post-source-variant`, subject: 'Principal-Partner', message: 'source Session Performance variants remain' },
      { id: `${project.uuid}:post-extra-target`, subject: 'Partner-Opus', message: 'target Session Performance census mismatch' },
    ];
    for (const variant of variants) {
      const db = new Database(project.dbPath, { readwrite: true });
      try {
        insertStateEntry({
          db,
          entryId: variant.id,
          content: 'Unapproved post-write Session Performance entry',
          section: 'Session Performance',
          subjectId: variant.subject,
        });
      } finally {
        db.close();
      }
      const mismatch = verify();
      expect(mismatch.passed).toBe(false);
      expect(mismatch.violations.some(value => value.includes(variant.message))).toBe(true);
      const cleanup = new Database(project.dbPath, { readwrite: true });
      try {
        cleanup.query('DELETE FROM state_entries WHERE entry_id = ?').run(variant.id);
      } finally {
        cleanup.close();
      }
    }
  });

  test('recovery inspector derives the exact live interruption independently of semantic results', async () => {
    const fixture = await createFixture();
    await prepareFixture(fixture);
    const results = applySemanticFixture(fixture);
    const action = fixture.semanticPlan.actions.find(candidate => candidate.disposition === 'SUPERSEDE')!;
    const result = results.results.find(candidate =>
      candidate.disposition === 'SUPERSEDE' && candidate.action_id === action.action_id
    )!;
    if (action.disposition !== 'SUPERSEDE' || result.disposition !== 'SUPERSEDE') {
      throw new Error('expected supersede fixture');
    }

    const db = new Database(action.db_path, { readwrite: true });
    try {
      db.query('DELETE FROM state_history WHERE id = ?').run(result.history_ids.at(-1)!); // the follow-up tags row
      db.query('DELETE FROM write_audit_log WHERE id = ?').run(result.audit_ids[2]!);
      db.query('UPDATE state_entries SET version = 1, tags = ? WHERE entry_id = ?')
        .run(JSON.stringify(action.inherited_tags), result.successor_entry_id);
    } finally {
      db.close();
    }

    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const targetsBytes = readFileSync(fixture.targetsPath);
    const inspect = () => inspectSupersedeRecovery({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      targetsBytes,
      actionId: action.action_id,
    });

    // Missing results are irrelevant to the read-only recovery determination.
    expect(inspect().state).toBe('METADATA_INCOMPLETE');
    expect(() => verifySemanticFixture(fixture, Buffer.from('{malformed'), planBytes)).toThrow();
    expect(inspect().state).toBe('METADATA_INCOMPLETE');

    // A self-declared COMPLETE result cannot override the live derived state.
    const mislabelled: SemanticResults = {
      ...results,
      results: results.results.map(candidate => candidate.action_id === result.action_id && candidate.disposition === 'SUPERSEDE'
        ? { ...candidate, terminal_outcome: 'COMPLETED', follow_up_complete: true }
        : candidate),
    };
    const finalVerification = verifySemanticFixture(fixture, serializeSemanticResults(mislabelled), planBytes);
    expect(finalVerification.passed).toBe(false);
    expect(inspect().state).toBe('METADATA_INCOMPLETE');
  });

  test('supersede recovery is never recommended across duplicate successor/profile structure', async () => {
    const fixture = await createFixture();
    await prepareFixture(fixture);
    const results = applySemanticFixture(fixture);
    const action = fixture.semanticPlan.actions.find(action => action.disposition === 'SUPERSEDE')!;
    const result = results.results.find(
      result => result.action_id === action.action_id && result.disposition === 'SUPERSEDE',
    )!;
    if (action.disposition !== 'SUPERSEDE' || result.disposition !== 'SUPERSEDE') {
      throw new Error('expected supersede fixture');
    }
    const db = new Database(action.db_path, { readwrite: true });
    try {
      db.query(
        `UPDATE state_entries
            SET tags = ?, injection_priority = 'SEARCH_AVAILABLE', foundational = 0
          WHERE entry_id = ?`,
      ).run(JSON.stringify(action.inherited_tags), result.successor_entry_id);
      insertStateEntry({
        db,
        entryId: `${action.project_name}:duplicate-current-profile`,
        content: 'Structurally conflicting current profile',
        section: 'Performance Patterns',
        subjectId: AGENT_IDENTITY_TARGET,
        tags: [AGENT_IDENTITY_TARGET],
        priority: 'ALWAYS_LOADED',
        foundational: true,
        actorId: DIRECTOR_ACTOR_ID,
        executorSessionId: null,
        directorSessionId: DIRECTOR_SESSION_ID,
      });
    } finally {
      db.close();
    }
    const check = verifySemanticFixture(
      fixture,
      serializeSemanticResults(results),
      finalizeSemanticPlan(fixture.semanticPlan).bytes,
    );
    expect(check.passed).toBe(false);
    expect(check.recoveryRequiredActionIds).not.toContain(action.action_id);
  });

  test('semantic authority rejects unknown fields, duplicate candidates, wrong targets, bad watermark, and valid byte edits under an old digest', async () => {
    const fixture = await createFixture();
    const artifact = finalizeSemanticPlan(fixture.semanticPlan);
    const unknown = JSON.parse(new TextDecoder().decode(artifact.bytes)) as Record<string, unknown>;
    unknown.unapproved = true;
    expect(() => parseSemanticPlan(serializeDeterministicJson(unknown))).toThrow();

    const duplicate = structuredClone(fixture.semanticPlan);
    duplicate.actions[1]!.candidate_key = duplicate.actions[0]!.candidate_key;
    expect(() => finalizeSemanticPlan(duplicate)).toThrow('duplicate project/candidate keys');

    const substituted = structuredClone(fixture.semanticPlan);
    const substitutedUpdate = substituted.actions.find(action => action.candidate_class === 'session_performance')!;
    if (substitutedUpdate.disposition !== 'UPDATE') throw new Error('expected UPDATE');
    const substituteId = `${substitutedUpdate.project_uuid}:999999`;
    substitutedUpdate.candidate_key = substituteId;
    substitutedUpdate.expected_before.entry_id = substituteId;
    substitutedUpdate.expected_after.entry_id = substituteId;
    expect(() => finalizeSemanticPlan(substituted)).toThrow('exactly one session_performance candidate');

    const wrongClass = structuredClone(fixture.semanticPlan);
    const wrongClassUpdate = wrongClass.actions.find(action => action.candidate_class === 'session_performance')!;
    if (wrongClassUpdate.disposition !== 'UPDATE') throw new Error('expected UPDATE');
    wrongClassUpdate.expected_before.type = 'observation';
    wrongClassUpdate.expected_after.type = 'observation';
    expect(() => finalizeSemanticPlan(wrongClass)).toThrow('non-approved field');

    const tagLoss = structuredClone(fixture.semanticPlan);
    const tagLossUpdate = tagLoss.actions.find(action => action.candidate_class === 'session_performance')!;
    if (tagLossUpdate.disposition !== 'UPDATE') throw new Error('expected UPDATE');
    tagLossUpdate.expected_after.tags = [AGENT_IDENTITY_TARGET];
    expect(() => finalizeSemanticPlan(tagLoss)).toThrow('non-approved field');

    const inconsistentAttribution = structuredClone(fixture.semanticPlan);
    inconsistentAttribution.director_attribution.on_behalf_of_session_id = 'placeholder';
    expect(() => finalizeSemanticPlan(inconsistentAttribution)).toThrow('blank or a placeholder');
    const oldTuple = structuredClone(fixture.semanticPlan);
    (oldTuple.director_attribution as { on_behalf_of_actor_type: string }).on_behalf_of_actor_type = 'principal-partner';
    const oldTupleBytes = serializeDeterministicJson(oldTuple);
    expect(() => parseSemanticPlan(oldTupleBytes)).toThrow();
    expect('executor_authority' in fixture.semanticPlan).toBe(false);

    const missingWatermark = structuredClone(fixture.semanticPlan);
    const profile = missingWatermark.actions.find(action => action.disposition === 'SUPERSEDE')!;
    if (profile.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
    profile.follow_up.tags = [AGENT_IDENTITY_TARGET];
    profile.approved_successor.tags = [AGENT_IDENTITY_TARGET];
    expect(() => finalizeSemanticPlan(missingWatermark)).toThrow('synthesis watermark');

    const staleSourceTag = structuredClone(fixture.semanticPlan);
    const staleProfile = staleSourceTag.actions.find(action => action.disposition === 'SUPERSEDE')!;
    if (staleProfile.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
    staleProfile.follow_up.tags = [...staleProfile.follow_up.tags, AGENT_IDENTITY_SOURCE];
    staleProfile.approved_successor.tags = [...staleProfile.follow_up.tags];
    expect(() => finalizeSemanticPlan(staleSourceTag)).toThrow('synthesis watermark');

    const offTarget = structuredClone(fixture.semanticPlan);
    const stateBarrier = offTarget.semantic_barriers.find(barrier => barrier.project_name === 'state-model')!;
    const roguePath = join(fixture.root, 'rogue', 'sams.db');
    stateBarrier.db_path = roguePath;
    for (const action of offTarget.actions) {
      if (action.project_name === 'state-model') action.db_path = roguePath;
    }
    const offTargetArtifact = finalizeSemanticPlan(offTarget);
    const targets = JSON.parse(readFileSync(fixture.targetsPath, 'utf8')) as TargetsManifest;
    expect(() => validateSemanticPlanAgainstTargets(offTargetArtifact.plan, targets)).toThrow('approved target');

    const validEdit = structuredClone(fixture.semanticPlan);
    validEdit.actions[0]!.reason = 'A different but schema-valid approved reason';
    const editedArtifact = finalizeSemanticPlan(validEdit);
    expect(parseSemanticPlan(editedArtifact.bytes).sha256).toBe(editedArtifact.sha256);
    expect(editedArtifact.sha256).not.toBe(fixture.semanticPlanSha256);
    writeFileSync(fixture.semanticPlanPath, editedArtifact.bytes);
    writeFileSync(join(fixture.root, 'approved-semantic-plan.md'), editedArtifact.markdownBytes);
    await expect(runAgentIdentityCli(prepareArgs(fixture), {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('approved digest');
    expect(existsSync(fixture.runDir)).toBe(false);

    const rejectedDigest = await createFixture();
    const rejectedDigestArgs = prepareArgs(rejectedDigest);
    if (rejectedDigestArgs.command !== 'prepare') throw new Error('unexpected command');
    rejectedDigestArgs.approvedSemanticPlanSha256 = REJECTED_REV8_SEMANTIC_PLAN_SHA256;
    await expect(runAgentIdentityCli(rejectedDigestArgs, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('approved digest');
    expect(existsSync(rejectedDigest.runDir)).toBe(false);

    const rejectedSource = await createFixture();
    const rejectedSourcePlan = structuredClone(rejectedSource.semanticPlan);
    (rejectedSourcePlan.director_attribution as { on_behalf_of_actor_type: string }).on_behalf_of_actor_type = 'principal-partner';
    const rejectedSourceBytes = serializeDeterministicJson(rejectedSourcePlan);
    writeFileSync(rejectedSource.semanticPlanPath, rejectedSourceBytes);
    const rejectedSourceArgs = prepareArgs(rejectedSource);
    if (rejectedSourceArgs.command !== 'prepare') throw new Error('unexpected command');
    rejectedSourceArgs.approvedSemanticPlanSha256 = sha256ExactBytes(rejectedSourceBytes);
    await expect(runAgentIdentityCli(rejectedSourceArgs, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow();
    expect(existsSync(rejectedSource.runDir)).toBe(false);
  });

  test('semantic preflight binds expected-before rows, barriers, and scoped NO_ACTION absence guards', async () => {
    const cleanFixture = await createFixture();
    const paths = Object.fromEntries(cleanFixture.projects.map(project => [project.name, project.dbPath])) as Record<ProjectName, string>;
    // Structured Partner-GPT assessments are legitimate protected evidence. The
    // semantic NO_ACTION guard is deliberately narrower: it proves only that no
    // Partner-GPT Performance Pattern profile exists for CP-060 to migrate.
    for (const project of cleanFixture.projects) {
      const db = new Database(project.dbPath, { readonly: true });
      try {
        const structuredCount = Number(db.query<{ cnt: number }, []>(
          "SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id = 'partner-gpt' COLLATE BINARY",
        ).get()!.cnt);
        const profileCount = Number(db.query<{ cnt: number }, []>(
          `SELECT COUNT(*) AS cnt FROM state_entries
            WHERE type = 'agent_state'
              AND section = 'Performance Patterns'
              AND subject_type = 'agent'
              AND subject_id = 'partner-gpt' COLLATE BINARY
              AND invalid_at IS NULL`,
        ).get()!.cnt);
        expect(structuredCount).toBe(project.gptBaseline);
        expect(profileCount).toBe(0);
      } finally {
        db.close();
      }
    }
    expect(Object.fromEntries(cleanFixture.projects.map(project => [project.name, project.gptBaseline]))).toEqual(CURRENT_PLAN_BOUND_GPT_BASELINES);
    expect(cleanFixture.projects.reduce((sum, project) => sum + project.gptBaseline, 0)).toBe(12);
    const clean = preflightSemanticPlanDatabases({
      semanticPlanBytes: finalizeSemanticPlan(cleanFixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: cleanFixture.semanticPlanSha256,
      targetsBytes: readFileSync(cleanFixture.targetsPath),
      databasePaths: paths,
    });
    expect(clean.violations).toEqual([]);
    expect(clean.passed).toBe(true);

    const censusProject = cleanFixture.projects.find(project => project.name === 'state-model')!;
    const censusEntryId = `${censusProject.uuid}:42`;
    const censusDb = new Database(censusProject.dbPath, { readwrite: true });
    try {
      insertStateEntry({
        db: censusDb,
        entryId: censusEntryId,
        content: 'Unenumerated current single-agent session assessment',
        section: 'Session Performance',
        subjectId: 'principal-partner',
      });
    } finally {
      censusDb.close();
    }
    const censusMismatch = preflightSemanticPlanDatabases({
      semanticPlanBytes: finalizeSemanticPlan(cleanFixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: cleanFixture.semanticPlanSha256,
      targetsBytes: readFileSync(cleanFixture.targetsPath),
      databasePaths: paths,
    });
    expect(censusMismatch.passed).toBe(false);
    expect(censusMismatch.violations).toContain('state-model: current source Session Performance census mismatch');
    const censusCleanup = new Database(censusProject.dbPath, { readwrite: true });
    try {
      censusCleanup.query('DELETE FROM state_entries WHERE entry_id = ?').run(censusEntryId);
    } finally {
      censusCleanup.close();
    }

    const caseVariants: Array<{ project: ProjectName; subject: string; expected: string }> = [
      { project: 'opencode-pr', subject: 'Principal-Partner', expected: 'current source profile set mismatch' },
      { project: 'opencode-pr', subject: 'Partner-Opus', expected: 'current target profile' },
      { project: 'state-model', subject: 'Partner-GPT', expected: 'Partner-GPT profile' },
    ];
    for (const variant of caseVariants) {
      const project = cleanFixture.projects.find(candidate => candidate.name === variant.project)!;
      const entryId = `${project.uuid}:case-variant-${variant.subject}`;
      const db = new Database(project.dbPath, { readwrite: true });
      try {
        insertStateEntry({
          db,
          entryId,
          content: `Unplanned ${variant.subject} profile`,
          section: 'Performance Patterns',
          subjectId: variant.subject,
        });
      } finally {
        db.close();
      }
      const mismatch = preflightSemanticPlanDatabases({
        semanticPlanBytes: finalizeSemanticPlan(cleanFixture.semanticPlan).bytes,
        approvedSemanticPlanSha256: cleanFixture.semanticPlanSha256,
        targetsBytes: readFileSync(cleanFixture.targetsPath),
        databasePaths: paths,
      });
      expect(mismatch.passed).toBe(false);
      expect(mismatch.violations.some(value => value.includes(variant.expected))).toBe(true);
      const cleanup = new Database(project.dbPath, { readwrite: true });
      try {
        cleanup.query('DELETE FROM state_entries WHERE entry_id = ?').run(entryId);
      } finally {
        cleanup.close();
      }
    }

    const wrongTypeDb = new Database(
      cleanFixture.projects.find(project => project.name === 'opencode-pr')!.dbPath,
      { readonly: true },
    );
    try {
      expect(wrongTypeDb.query<{ cnt: number }, []>(
        `SELECT COUNT(*) AS cnt FROM state_entries
          WHERE type = 'observation' AND subject_type = 'agent' AND subject_id = 'partner-opus'`,
      ).get()!.cnt).toBe(1);
    } finally {
      wrongTypeDb.close();
    }

    for (const project of cleanFixture.projects) {
      const gptDb = new Database(project.dbPath, { readwrite: true });
      const entryId = `${project.uuid}:unexpected-partner-gpt-profile`;
      try {
        insertStateEntry({
          db: gptDb,
          entryId,
          content: 'Unexpected Partner-GPT profile',
          section: 'Performance Patterns',
          subjectId: 'partner-gpt',
        });
      } finally {
        gptDb.close();
      }
      const gptMismatch = preflightSemanticPlanDatabases({
        semanticPlanBytes: finalizeSemanticPlan(cleanFixture.semanticPlan).bytes,
        approvedSemanticPlanSha256: cleanFixture.semanticPlanSha256,
        targetsBytes: readFileSync(cleanFixture.targetsPath),
        databasePaths: paths,
      });
      expect(gptMismatch.passed).toBe(false);
      expect(gptMismatch.violations.some(value => value.includes('scoped absence guard mismatch'))).toBe(true);
      const cleanup = new Database(project.dbPath, { readwrite: true });
      try {
        cleanup.query('DELETE FROM state_entries WHERE entry_id = ?').run(entryId);
      } finally {
        cleanup.close();
      }
    }

    const opencode = cleanFixture.projects.find(project => project.name === 'opencode-pr')!;
    const rogueProfileDb = new Database(opencode.dbPath, { readwrite: true });
    try {
      insertStateEntry({
        db: rogueProfileDb,
        entryId: 'opencode-pr:different-id-same-prohibited-profile',
        content: 'A differently-IDed profile prohibited by the NO_ACTION scope',
        section: 'Performance Patterns',
        subjectId: AGENT_IDENTITY_TARGET,
        tags: [AGENT_IDENTITY_TARGET],
      });
    } finally {
      rogueProfileDb.close();
    }
    const guardMismatch = preflightSemanticPlanDatabases({
      semanticPlanBytes: finalizeSemanticPlan(cleanFixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: cleanFixture.semanticPlanSha256,
      targetsBytes: readFileSync(cleanFixture.targetsPath),
      databasePaths: paths,
    });
    expect(guardMismatch.passed).toBe(false);
    expect(guardMismatch.violations.some(value => value.includes('scoped absence guard mismatch'))).toBe(true);

    const staleFixture = await createFixture();
    const stalePaths = Object.fromEntries(staleFixture.projects.map(project => [project.name, project.dbPath])) as Record<ProjectName, string>;
    const firstUpdate = staleFixture.semanticPlan.actions.find(action => action.disposition === 'UPDATE')!;
    const staleDb = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      const changedContent = 'Changed after semantic plan approval';
      staleDb.query('UPDATE state_entries SET content = ?, content_hash = ? WHERE entry_id = ?')
        .run(changedContent, computeContentHash(changedContent), firstUpdate.expected_before.entry_id);
    } finally {
      staleDb.close();
    }
    const expectedBeforeMismatch = preflightSemanticPlanDatabases({
      semanticPlanBytes: finalizeSemanticPlan(staleFixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: staleFixture.semanticPlanSha256,
      targetsBytes: readFileSync(staleFixture.targetsPath),
      databasePaths: stalePaths,
    });
    expect(expectedBeforeMismatch.passed).toBe(false);
    expect(expectedBeforeMismatch.violations.some(value => value.includes('expected-before mismatch'))).toBe(true);

    const sequenceFixture = await createFixture();
    const sequencePaths = Object.fromEntries(sequenceFixture.projects.map(project => [project.name, project.dbPath])) as Record<ProjectName, string>;
    const sequenceDb = new Database(sequenceFixture.projects[0]!.dbPath, { readwrite: true });
    try {
      sequenceDb.query("UPDATE project_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'entry_sequence'").run();
    } finally { sequenceDb.close(); }
    const sequenceMismatch = preflightSemanticPlanDatabases({
      semanticPlanBytes: finalizeSemanticPlan(sequenceFixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: sequenceFixture.semanticPlanSha256,
      targetsBytes: readFileSync(sequenceFixture.targetsPath),
      databasePaths: sequencePaths,
    });
    expect(sequenceMismatch.passed).toBe(false);
    expect(sequenceMismatch.violations.some(value => value.includes('barrier mismatch'))).toBe(true);

    const successorFixture = await createFixture();
    const successorPaths = Object.fromEntries(successorFixture.projects.map(project => [project.name, project.dbPath])) as Record<ProjectName, string>;
    const successorAction = successorFixture.semanticPlan.actions.find(action => action.disposition === 'SUPERSEDE')!;
    if (successorAction.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
    const successorDb = new Database(successorAction.db_path, { readwrite: true });
    try {
      const predecessorId = successorDb.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?')
        .get(successorAction.expected_before.entry_id)!.id;
      insertStateEntry({
        db: successorDb,
        entryId: `${successorAction.project_uuid}:unexpected-successor`,
        content: 'Unexpected existing target successor',
        section: 'Performance Patterns',
        subjectId: AGENT_IDENTITY_TARGET,
        tags: [AGENT_IDENTITY_TARGET],
        supersedesId: predecessorId,
      });
    } finally { successorDb.close(); }
    const successorMismatch = preflightSemanticPlanDatabases({
      semanticPlanBytes: finalizeSemanticPlan(successorFixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: successorFixture.semanticPlanSha256,
      targetsBytes: readFileSync(successorFixture.targetsPath),
      databasePaths: successorPaths,
    });
    expect(successorMismatch.passed).toBe(false);
    expect(successorMismatch.violations.some(value => value.includes('current target profile'))).toBe(true);
    expect(successorMismatch.violations.some(value => value.includes('already has a successor'))).toBe(true);
  });

  test('verification opener is engine-readonly and leaves disposable source state unchanged', async () => {
    const fixture = await createFixture();
    const project = fixture.projects[0]!;
    const connection = openExistingDatabaseReadOnlyForVerification({ path: project.dbPath, kind: 'project' });
    try {
      const before = connection.db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key = 'project_uuid'",
      ).get()!.value;
      expect(() => connection.db.exec("UPDATE project_meta SET value = 'mutated' WHERE key = 'project_uuid'"))
        .toThrow();
      const after = connection.db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key = 'project_uuid'",
      ).get()!.value;
      expect(after).toBe(before);
    } finally {
      closeExactSnapshotConnection(connection);
    }
  });

  test('governed state tools emit the provenance and evidence footprints required by semantic verification', async () => {
    const fixture = await createFixture();
    const project = fixture.projects.find(item => item.name === 'state-model')!;
    const db = new Database(project.dbPath, { readwrite: true });
    try {
      const updateAction = fixture.semanticPlan.actions.find(
        action => action.disposition === 'UPDATE' &&
          action.project_name === project.name &&
          !action.candidate_key.endsWith(`:${APPROVED_SEMANTIC_LEGACY_NULL_SUBJECT_UPDATE.suffix}`),
      )!;
      if (updateAction.disposition !== 'UPDATE') throw new Error('expected normal UPDATE');
      await updateEntry(db, {
        entry_id: updateAction.expected_before.entry_id,
        version: updateAction.expected_before.version,
        tags: updateAction.expected_after.tags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        reason: updateAction.reason,
        on_behalf_of_session_id: DIRECTOR_SESSION_ID,
        on_behalf_of_actor_type: CP060_DIRECTOR_ACTOR_TYPE,
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, undefined);
      const updateHistory = db.query<{ field_changed: string }, [string]>(
        `SELECT sh.field_changed FROM state_history sh
          JOIN state_entries se ON se.id = sh.state_entry_id
         WHERE se.entry_id = ? ORDER BY sh.id`,
      ).all(updateAction.expected_before.entry_id).map(row => row.field_changed);
      expect(updateHistory).toEqual(['tags', 'subject_id']);
      const updateAudit = db.query<{ action: string; decision_reason: string; actor_id: string; session_id: string }, [string]>(
        `SELECT wal.action, wal.decision_reason, wal.actor_id, wal.session_id
           FROM write_audit_log wal JOIN state_entries se ON se.id = wal.target_state_entry_id
          WHERE se.entry_id = ? ORDER BY wal.id`,
      ).all(updateAction.expected_before.entry_id);
      expect(updateAudit).toEqual([{
        action: 'UPDATE',
        decision_reason: 'Updated fields: tags, subject_id',
        actor_id: DIRECTOR_ACTOR_ID,
        session_id: DIRECTOR_SESSION_ID,
      }]);

      const supersedeAction = fixture.semanticPlan.actions.find(
        action => action.disposition === 'SUPERSEDE' && action.project_name === project.name,
      )!;
      if (supersedeAction.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
      const superseded = await supersedeEntry(db, {
        entry_id: supersedeAction.expected_before.entry_id,
        new_content: supersedeAction.approved_successor.content,
        reason: supersedeAction.reason,
        type: 'agent_state',
        title: supersedeAction.approved_successor.title ?? undefined,
        section: supersedeAction.approved_successor.section ?? undefined,
        injection_priority: 'ALWAYS_LOADED',
        confidence: supersedeAction.approved_successor.confidence,
        epistemic_status: 'verified',
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        on_behalf_of_session_id: DIRECTOR_SESSION_ID,
        on_behalf_of_actor_type: CP060_DIRECTOR_ACTOR_TYPE,
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, undefined);
      await updateEntry(db, {
        entry_id: superseded.new_entry_id,
        version: 1,
        tags: supersedeAction.follow_up.tags,
        injection_priority: 'ALWAYS_LOADED',
        foundational: true,
        reason: supersedeAction.reason,
        on_behalf_of_session_id: DIRECTOR_SESSION_ID,
        on_behalf_of_actor_type: CP060_DIRECTOR_ACTOR_TYPE,
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, undefined);
      const supersedeAudit = db.query<{ entry_id: string; action: string }, [string, string]>(
        `SELECT se.entry_id, wal.action FROM write_audit_log wal
          JOIN state_entries se ON se.id = wal.target_state_entry_id
         WHERE se.entry_id IN (?, ?) ORDER BY wal.id`,
      ).all(supersedeAction.expected_before.entry_id, superseded.new_entry_id);
      expect(supersedeAudit).toEqual([
        { entry_id: supersedeAction.expected_before.entry_id, action: 'SUPERSEDE' },
        { entry_id: superseded.new_entry_id, action: 'CREATE' },
        { entry_id: superseded.new_entry_id, action: 'UPDATE' },
      ]);
      const successorProvenance = db.query<{
        actor_id: string;
        executor_session_id: string | null;
        director_session_id: string;
      }, [string]>(
        'SELECT actor_id, executor_session_id, director_session_id FROM state_entries WHERE entry_id = ?',
      ).get(superseded.new_entry_id)!;
      expect(successorProvenance).toEqual({
        actor_id: DIRECTOR_ACTOR_ID,
        executor_session_id: null,
        director_session_id: DIRECTOR_SESSION_ID,
      });

      const created = await writeEntry(db, {
        type: 'agent_state',
        title: 'Governed Partner-Opus profile',
        content: 'Governed bootstrap profile content',
        section: 'Performance Patterns',
        tags: [AGENT_IDENTITY_TARGET, 'last_synthesized_at:2026-07-11T12:00:00-06:00'],
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        epistemic_status: 'verified',
        confidence: 0.8,
        foundational: true,
        injection_priority: 'ALWAYS_LOADED',
        skip_audn: true,
        on_behalf_of_session_id: DIRECTOR_SESSION_ID,
        on_behalf_of_actor_type: CP060_DIRECTOR_ACTOR_TYPE,
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, undefined);
      const bootstrapAudit = db.query<{ action: string; decision_reason: string }, [string]>(
        `SELECT wal.action, wal.decision_reason FROM write_audit_log wal
          JOIN state_entries se ON se.id = wal.target_state_entry_id
         WHERE se.entry_id = ?`,
      ).get(created.entry_id)!;
      expect(bootstrapAudit).toEqual({
        action: 'CREATE',
        decision_reason: 'New entry created via sams_write pipeline',
      });
      const bootstrapProvenance = db.query<{
        actor_id: string;
        executor_session_id: string | null;
        director_session_id: string;
      }, [string]>(
        'SELECT actor_id, executor_session_id, director_session_id FROM state_entries WHERE entry_id = ?',
      ).get(created.entry_id)!;
      expect(bootstrapProvenance).toEqual({
        actor_id: DIRECTOR_ACTOR_ID,
        executor_session_id: null,
        director_session_id: DIRECTOR_SESSION_ID,
      });
    } finally {
      expect(db.inTransaction).toBe(false);
      // bun:sqlite can defer releasing Windows handles held by cached query
      // statements. Request a graceful close, collect statement wrappers, and
      // let the native close complete before the fixture tree is removed.
      db.close(false);
      Bun.gc(true);
      await Bun.sleep(1_000);
    }
  }, 15_000);

  test('direct governed core preserves exact-existing migration footprints without plugin initialization', async () => {
    const fixture = await createFixture();
    const project = fixture.projects.find(item => item.name === 'state-model')!;
    const runnerAttemptSessionId = 'cp060-deterministic-migration-runner:fixture-attempt-001';
    const directorAttribution = {
      on_behalf_of_session_id: DIRECTOR_SESSION_ID,
      on_behalf_of_actor_type: CP060_DIRECTOR_ACTOR_TYPE,
      on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
    };
    const connection = openExistingDatabaseForExactSnapshot({
      path: project.dbPath,
      kind: 'project',
    });
    const db = connection.db;
    const metaValue = (key: string): string | null => db.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?',
    ).get(key)?.value ?? null;
    const maxId = (table: 'state_history' | 'write_audit_log' | 'state_lineage'): number => Number(
      db.query<{ value: number }, []>(`SELECT COALESCE(MAX(id), 0) AS value FROM "${table}"`).get()!.value,
    );

    try {
      const beforeInspection = inspectOpenDatabaseForExactSnapshot(connection, {
        expectedProjectUuid: project.uuid,
        expectedSchemaVersion: 10,
      });
      const beforeSequence = Number(metaValue('entry_sequence'));
      const beforeBackupCounter = Number(metaValue('backup_change_counter'));
      const beforeSessionCounter = metaValue('session_counter');
      const beforeHistoryId = maxId('state_history');
      const beforeAuditId = maxId('write_audit_log');
      const beforeLineageId = maxId('state_lineage');

      const updateAction = legacyNullSubjectUpdate(fixture.semanticPlan);
      const updateNonIdentityBefore = db.query<Record<string, unknown>, [string]>(
        `SELECT type, section, title, content, content_hash, triggers, epistemic_status,
                confidence, injection_priority, foundational, metadata,
                embedding_status
           FROM state_entries WHERE entry_id = ?`,
      ).get(updateAction.expected_before.entry_id)!;
      const updated = await updateEntry(db, {
        entry_id: updateAction.expected_before.entry_id,
        version: updateAction.expected_before.version,
        tags: updateAction.expected_after.tags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        reason: updateAction.reason,
        ...directorAttribution,
      }, null, undefined);
      expect(updated.fields_changed).toEqual(['tags', 'subject_type', 'subject_id']);
      expect(updated.version).toBe(updateAction.expected_after.version);
      expect(db.query<Record<string, unknown>, [string]>(
        `SELECT type, section, title, content, content_hash, triggers, epistemic_status,
                confidence, injection_priority, foundational, metadata,
                embedding_status
           FROM state_entries WHERE entry_id = ?`,
      ).get(updateAction.expected_before.entry_id)).toEqual(updateNonIdentityBefore);

      const supersedeAction = fixture.semanticPlan.actions.find(
        action => action.disposition === 'SUPERSEDE' && action.project_name === project.name,
      )!;
      if (supersedeAction.disposition !== 'SUPERSEDE') throw new Error('expected SUPERSEDE');
      const superseded = await supersedeEntry(db, {
        entry_id: supersedeAction.expected_before.entry_id,
        new_content: supersedeAction.approved_successor.content,
        reason: supersedeAction.reason,
        type: 'agent_state',
        title: supersedeAction.approved_successor.title ?? undefined,
        section: supersedeAction.approved_successor.section ?? undefined,
        injection_priority: 'ALWAYS_LOADED',
        confidence: supersedeAction.approved_successor.confidence,
        confidence_source: 'explicit',
        epistemic_status: 'verified',
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        ...directorAttribution,
      }, null, undefined);
      expect(superseded.new_entry_id).toBe(supersedeAction.expected_successor_entry_id);
      const followUp = await updateEntry(db, {
        entry_id: superseded.new_entry_id,
        version: 1,
        tags: supersedeAction.follow_up.tags,
        injection_priority: 'ALWAYS_LOADED',
        foundational: true,
        reason: supersedeAction.reason,
        ...directorAttribution,
      }, null, undefined);
      expect(followUp.fields_changed).toEqual(['tags']);
      expect(followUp.version).toBe(2);

      const bootstrapTag = 'cp060bootstrapmarker';
      const bootstrapTags = [AGENT_IDENTITY_TARGET, bootstrapTag];
      const bootstrapped = await writeEntry(db, {
        type: 'agent_state',
        title: 'Deterministic migration runner bootstrap fixture',
        content: 'CP060 deterministic governed bootstrap fixture content.',
        section: 'Performance Patterns',
        tags: bootstrapTags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        epistemic_status: 'verified',
        confidence: 0.8,
        confidence_source: 'explicit',
        foundational: true,
        injection_priority: 'ALWAYS_LOADED',
        skip_audn: true,
        ...directorAttribution,
      }, null, undefined);
      expect(bootstrapped.action).toBe('CREATE');
      expect(bootstrapped.entry_id).toBe(`${project.uuid}:${beforeSequence + 2}`);

      const afterInspection = inspectOpenDatabaseForExactSnapshot(connection, {
        expectedProjectUuid: project.uuid,
        expectedSchemaVersion: 10,
      });
      expect(afterInspection.integrityCheck).toEqual(['ok']);
      expect(afterInspection.foreignKeyViolations).toEqual([]);
      expect(afterInspection.schemaVersion).toBe(beforeInspection.schemaVersion);
      expect(afterInspection.projectUuid).toBe(beforeInspection.projectUuid);
      expect(afterInspection.schemaInventory).toEqual(beforeInspection.schemaInventory);
      expect(afterInspection.ftsObjects).toEqual(beforeInspection.ftsObjects);
      expect(afterInspection.vecObjects).toEqual(beforeInspection.vecObjects);
      expect(afterInspection.rowCounts.state_entries - beforeInspection.rowCounts.state_entries).toBe(2);
      // CP-stm-091: the supersede journals all six retirement fields of the verified/ALWAYS_LOADED/0.8/inferred predecessor.
      expect(afterInspection.rowCounts.state_history - beforeInspection.rowCounts.state_history).toBe(12);
      expect(afterInspection.rowCounts.write_audit_log - beforeInspection.rowCounts.write_audit_log).toBe(5);
      expect(afterInspection.rowCounts.state_lineage - beforeInspection.rowCounts.state_lineage).toBe(1);
      expect(afterInspection.rowCounts.sessions).toBe(beforeInspection.rowCounts.sessions);
      expect(afterInspection.rowCounts.project_meta).toBe(beforeInspection.rowCounts.project_meta);
      expect(Number(metaValue('entry_sequence'))).toBe(beforeSequence + 2);
      expect(Number(metaValue('backup_change_counter'))).toBe(beforeBackupCounter + 4);
      expect(metaValue('session_counter')).toBe(beforeSessionCounter);
      expect(db.query<{ count: number }, [string]>(
        'SELECT COUNT(*) AS count FROM sessions WHERE id = ?',
      ).get(runnerAttemptSessionId)!.count).toBe(0);

      const history = db.query<{
        entry_id: string;
        field_changed: string;
        old_value: string | null;
        new_value: string | null;
        actor_type: string;
        actor_id: string | null;
        session_id: string | null;
      }, [number]>(
        `SELECT se.entry_id, sh.field_changed, sh.old_value, sh.new_value,
                sh.actor_type, sh.actor_id, sh.session_id
           FROM state_history sh JOIN state_entries se ON se.id = sh.state_entry_id
          WHERE sh.id > ? ORDER BY sh.id`,
      ).all(beforeHistoryId);
      expect(history.map(row => [row.entry_id, row.field_changed])).toEqual([
        [updateAction.expected_before.entry_id, 'tags'],
        [updateAction.expected_before.entry_id, 'subject_type'],
        [updateAction.expected_before.entry_id, 'subject_id'],
        ...(['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority', 'confidence', 'confidence_source']
          .map(field => [supersedeAction.expected_before.entry_id, field])),
        [superseded.new_entry_id, 'content'],
        [superseded.new_entry_id, 'tags'],
        [bootstrapped.entry_id, 'content'],
      ]);
      expect(history.slice(0, 3).map(row => [row.field_changed, row.old_value, row.new_value])).toEqual([
        ['tags', JSON.stringify(updateAction.expected_before.tags), JSON.stringify(updateAction.expected_after.tags)],
        ['subject_type', 'null', 'agent'],
        ['subject_id', 'null', AGENT_IDENTITY_TARGET],
      ]);
      expect(history.every(row =>
        row.actor_type === 'agent' &&
        row.actor_id === DIRECTOR_ACTOR_ID &&
        row.session_id === DIRECTOR_SESSION_ID
      )).toBe(true);

      const audit = db.query<{
        entry_id: string;
        action: string;
        decision_reason: string;
        actor_type: string;
        actor_id: string | null;
        session_id: string | null;
      }, [number]>(
        `SELECT se.entry_id, wal.action, wal.decision_reason,
                wal.actor_type, wal.actor_id, wal.session_id
           FROM write_audit_log wal JOIN state_entries se ON se.id = wal.target_state_entry_id
          WHERE wal.id > ? ORDER BY wal.id`,
      ).all(beforeAuditId);
      expect(audit.map(row => [row.entry_id, row.action])).toEqual([
        [updateAction.expected_before.entry_id, 'UPDATE'],
        [supersedeAction.expected_before.entry_id, 'SUPERSEDE'],
        [superseded.new_entry_id, 'CREATE'],
        [superseded.new_entry_id, 'UPDATE'],
        [bootstrapped.entry_id, 'CREATE'],
      ]);
      expect(audit[0]!.decision_reason).toBe('Updated fields: tags, subject_type, subject_id');
      expect(audit.every(row =>
        row.actor_type === 'agent' &&
        row.actor_id === DIRECTOR_ACTOR_ID &&
        row.session_id === DIRECTOR_SESSION_ID
      )).toBe(true);

      const lineage = db.query<{
        successor_entry_id: string;
        predecessor_entry_id: string;
        source_session_id: string | null;
        contribution_type: string;
      }, [number]>(
        `SELECT successor.entry_id AS successor_entry_id,
                predecessor.entry_id AS predecessor_entry_id,
                sl.source_session_id, sl.contribution_type
           FROM state_lineage sl
           JOIN state_entries successor ON successor.id = sl.synthesized_state_entry_id
           JOIN state_entries predecessor ON predecessor.id = sl.source_state_entry_id
          WHERE sl.id > ? ORDER BY sl.id`,
      ).all(beforeLineageId);
      expect(lineage).toEqual([{
        successor_entry_id: superseded.new_entry_id,
        predecessor_entry_id: supersedeAction.expected_before.entry_id,
        source_session_id: DIRECTOR_SESSION_ID,
        contribution_type: 'primary',
      }]);

      const createdRows = db.query<{
        entry_id: string;
        actor_type: string;
        actor_id: string | null;
        executor_session_id: string | null;
        director_session_id: string | null;
        embedding_status: string;
      }, [string, string]>(
        `SELECT entry_id, actor_type, actor_id, executor_session_id,
                director_session_id, embedding_status
           FROM state_entries WHERE entry_id IN (?, ?) ORDER BY entry_id`,
      ).all(superseded.new_entry_id, bootstrapped.entry_id);
      expect(createdRows).toEqual([
        {
          entry_id: superseded.new_entry_id,
          actor_type: 'agent',
          actor_id: DIRECTOR_ACTOR_ID,
          executor_session_id: null,
          director_session_id: DIRECTOR_SESSION_ID,
          embedding_status: 'pending',
        },
        {
          entry_id: bootstrapped.entry_id,
          actor_type: 'agent',
          actor_id: DIRECTOR_ACTOR_ID,
          executor_session_id: null,
          director_session_id: DIRECTOR_SESSION_ID,
          embedding_status: 'pending',
        },
      ]);

      const assertFtsTags = (entryId: string, match: string, tags: readonly string[]): void => {
        const internalId = db.query<{ id: number }, [string]>(
          'SELECT id FROM state_entries WHERE entry_id = ?',
        ).get(entryId)!.id;
        const ftsRow = db.query<{ rowid: number; tags: string | null }, [number, string]>(
          `SELECT rowid, tags FROM state_entries_fts
            WHERE rowid = ? AND state_entries_fts MATCH ?`,
        ).get(internalId, match);
        expect(ftsRow).toEqual({ rowid: internalId, tags: JSON.stringify(tags) });
      };
      assertFtsTags(updateAction.expected_before.entry_id, 'opus', updateAction.expected_after.tags);
      assertFtsTags(superseded.new_entry_id, 'opus', supersedeAction.follow_up.tags);
      assertFtsTags(bootstrapped.entry_id, bootstrapTag, bootstrapTags);

      expect(db.inTransaction).toBe(false);
    } finally {
      (db as Database & { clearQueryCache(): void }).clearQueryCache();
      Bun.gc(true);
      await Bun.sleep(0);
      closeExactSnapshotConnection(connection);
    }

    const renamedPath = `${project.dbPath}.closed-handle-check`;
    renameSync(project.dbPath, renamedPath);
    try {
      expect(existsSync(project.dbPath)).toBe(false);
      expect(existsSync(renamedPath)).toBe(true);
    } finally {
      renameSync(renamedPath, project.dbPath);
    }
    expect(existsSync(project.dbPath)).toBe(true);
  }, 15_000);

  test('BOOTSTRAP is candidate-bound and closed-world semantic barriers reject extra writes', async () => {
    const fixture = await createFixture();
    authorizeBootstrapDecision(fixture);
    await prepareFixture(fixture);
    const results = applySemanticFixture(fixture);
    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const targetsBytes = readFileSync(fixture.targetsPath);
    const clean = verifySemanticFixture(fixture, serializeSemanticResults(results), planBytes);
    expect(clean.violations).toEqual([]);
    expect(clean.passed).toBe(true);

    const bootstrap = results.results.find(result => result.disposition === 'BOOTSTRAP')!;
    const wrongCreated: SemanticResults = {
      ...results,
      results: results.results.map(result => result.disposition === 'BOOTSTRAP'
        ? { ...result, created_entry_id: `${result.created_entry_id}-wrong` }
        : result),
    };
    const wrongCreatedCheck = verifySemanticFixture(fixture, serializeSemanticResults(wrongCreated), planBytes);
    expect(wrongCreatedCheck.passed).toBe(false);
    expect(wrongCreatedCheck.violations.some(value => value.includes('BOOTSTRAP state mismatch'))).toBe(true);

    const project = fixture.projects.find(item => item.name === bootstrap.project_name)!;
    const db = new Database(project.dbPath, { readwrite: true });
    let extraAuditId = 0;
    try {
      const targetId = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?')
        .get(bootstrap.created_entry_id)!.id;
      const extra = db.query(
        `INSERT INTO write_audit_log
           (action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id, processing_tier)
         VALUES ('UPDATE', ?, 'unapproved extra write', 'agent', 'Principal-GPT', 'fixture-session', 'rule_based')
         RETURNING id`,
      ).get(targetId) as { id: number };
      extraAuditId = Number(extra.id);
    } finally {
      db.close();
    }
    const extraWrite: SemanticResults = {
      ...results,
      barrier_after: results.barrier_after.map(barrier => barrier.project_name === project.name
        ? { ...barrier, write_audit_log_max_id: extraAuditId }
        : barrier),
    };
    const extraWriteCheck = verifySemanticFixture(fixture, serializeSemanticResults(extraWrite), planBytes);
    expect(extraWriteCheck.passed).toBe(false);
    expect(extraWriteCheck.violations.some(value => value.includes('unapproved rows'))).toBe(true);
  });

  test('full structured preservation protects pre-existing lineage while allowing append-only lineage', async () => {
    const fixture = await createFixture();
    const project = fixture.projects.find(candidate => candidate.name === 'state-model')!;
    const db = new Database(project.dbPath, { readwrite: true });
    let protectedLineageId = 0;
    let synthesizedId = 0;
    let sourceId = 0;
    try {
      const entries = db.query<{ id: number }, []>('SELECT id FROM state_entries ORDER BY id LIMIT 2').all();
      synthesizedId = entries[0]!.id;
      sourceId = entries[1]!.id;
      protectedLineageId = Number(db.query<{ id: number }, [number, number, string]>(
        `INSERT INTO state_lineage
           (synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type)
         VALUES (?, ?, ?, 'primary') RETURNING id`,
      ).get(synthesizedId, sourceId, 'pre-existing-lineage-session')!.id);
    } finally {
      db.close();
    }
    fixture.semanticPlan.semantic_barriers.find(barrier => barrier.project_name === project.name)!
      .state_lineage_max_id = protectedLineageId;
    const semanticArtifact = finalizeSemanticPlan(fixture.semanticPlan);
    fixture.semanticPlan = semanticArtifact.plan;
    fixture.semanticPlanSha256 = semanticArtifact.sha256;
    writeFileSync(fixture.semanticPlanPath, semanticArtifact.bytes);
    writeFileSync(join(fixture.root, 'approved-semantic-plan.md'), semanticArtifact.markdownBytes);

    const planSha = await prepareFixture(fixture);
    const planPath = join(fixture.runDir, 'plan.json');
    await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'structured', '--project', project.name, '--live', '--fixture-test-only',
    ]));
    const verify = () => verifyFullStructuredProject({
      planBytes: readFileSync(planPath),
      approvedPlanSha256: planSha,
      targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
      snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
      projectName: project.name,
      resultDirectory: join(fixture.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(fixture.runDir, 'rollback-results'),
    });

    const appendDb = new Database(project.dbPath, { readwrite: true });
    try {
      appendDb.query(
        `INSERT INTO state_lineage
           (synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type)
         VALUES (?, ?, 'approved-append-session', 'primary')`,
      ).run(synthesizedId, sourceId);
    } finally {
      appendDb.close();
    }
    expect((await verify()).passed).toBe(true);

    const mutationDb = new Database(project.dbPath, { readwrite: true });
    try {
      mutationDb.query('UPDATE state_lineage SET source_session_id = ? WHERE id = ?')
        .run('mutated-pre-existing-session', protectedLineageId);
    } finally {
      mutationDb.close();
    }
    const mutated = await verify();
    expect(mutated.passed).toBe(false);
    expect(mutated.violations.some(value => value.includes('state_lineage'))).toBe(true);

    const deletionDb = new Database(project.dbPath, { readwrite: true });
    try {
      deletionDb.query('UPDATE state_lineage SET source_session_id = ? WHERE id = ?')
        .run('pre-existing-lineage-session', protectedLineageId);
      deletionDb.query('DELETE FROM state_lineage WHERE id = ?').run(protectedLineageId);
    } finally {
      deletionDb.close();
    }
    const deleted = await verify();
    expect(deleted.passed).toBe(false);
    expect(deleted.violations.some(value => value.includes('state_lineage'))).toBe(true);
  });

  test('semantic verification requires structured apply and format-2 authority has no state-manager executor identity', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const planPath = join(fixture.runDir, 'plan.json');

    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]))).rejects.toThrow('structured verification failed');

    for (const project of PROJECT_NAMES) {
      await runAgentIdentityCli(parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--stage', 'structured', '--project', project, '--live', '--fixture-test-only',
      ]));
    }
    const results = applySemanticFixture(fixture);
    writeFileSync(join(fixture.runDir, 'semantic-results.json'), serializeSemanticResults(results));

    const semantic = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]));
    expect(semantic.status).toBe('PASS');
    expect('executor_authority' in fixture.semanticPlan).toBe(false);
    expect('executor_session_id' in results).toBe(false);
    expect(results.executor_kind).toBe('cp060-deterministic-migration-runner');
    const createdIds = results.results.flatMap(result =>
      result.disposition === 'SUPERSEDE' ? [result.successor_entry_id]
        : result.disposition === 'BOOTSTRAP' ? [result.created_entry_id] : []
    );
    for (const project of fixture.projects) {
      const db = new Database(project.dbPath, { readonly: true });
      try {
        for (const entryId of createdIds.filter(id => id.startsWith(`${project.uuid}:`))) {
          expect(db.query<{ executor_session_id: string | null }, [string]>(
            'SELECT executor_session_id FROM state_entries WHERE entry_id = ?',
          ).get(entryId)!.executor_session_id).toBeNull();
        }
      } finally { db.close(); }
    }
  });

  test('CP-stm-091 C7.3 precondition: a SUPERSEDE with a non-NULL expired_at or a wrong history count is refused at plan validation', async () => {
    const fixture = await createFixture();
    const supersedeIndex = fixture.semanticPlan.actions.findIndex(action => action.disposition === 'SUPERSEDE');
    expect(supersedeIndex).toBeGreaterThanOrEqual(0);
    expect(() => finalizeSemanticPlan(structuredClone(fixture.semanticPlan))).not.toThrow();

    const expired = structuredClone(fixture.semanticPlan);
    const expiredAction = expired.actions[supersedeIndex] as Extract<SemanticAction, { disposition: 'SUPERSEDE' }>;
    expiredAction.expected_before = { ...expiredAction.expected_before, expired_at: '2026-10-01 00:00:00' };
    expect(() => finalizeSemanticPlan(expired)).toThrow('non-NULL expired_at');

    const miscounted = structuredClone(fixture.semanticPlan);
    const miscountedAction = miscounted.actions[supersedeIndex] as Extract<SemanticAction, { disposition: 'SUPERSEDE' }>;
    miscountedAction.history_min_rows -= 1;
    expect(() => finalizeSemanticPlan(miscounted)).toThrow('history_min_rows differs');
  });

  test('CP-stm-091 C7.6/T-C6 confusable negative: a current (v3) run is not classified historical', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    // It proceeds to verification, which fails here because nothing was applied.
    const error = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', join(fixture.runDir, 'plan.json'), '--approve-plan-sha256', planSha,
      '--stage', 'full', '--semantic-plan', fixture.semanticPlanPath, '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ])).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toMatch(/historical CP-060 contract/u);
    expect(existsSync(join(fixture.runDir, 'verify', 'verify-full.json'))).toBe(false);
  });

  test('CP-stm-091 C7.6/T-C6 (audit I1): a complete v2 run prepared by the contract-v2 build is HISTORICAL_CONTRACT, and its bindings are still checked', async () => {
    const fixture = await createFixture();
    // CP-stm-104: the contract-v2 build (06dbba6) predates migration 17's state_history.write_id and checks the exact
    // history column set, so its run is prepared on databases in the schema that build knew.
    for (const project of fixture.projects) {
      const db = new Database(project.dbPath, { readwrite: true });
      try {
        if (db.query<{ name: string }, []>('PRAGMA table_info(state_history)').all().some(c => c.name === 'write_id')) {
          db.exec('ALTER TABLE state_history DROP COLUMN write_id');
        }
      } finally { db.close(); }
    }
    const v2Runtime = await createCleanCommittedRuntime(fixture, root => materializeCommitSource(root, CP060_CONTRACT_V2_COMMIT));
    const v2Migration = v2Runtime.migration as unknown as {
      AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION: number;
      finalizeSemanticPlan(plan: unknown): { bytes: Uint8Array; markdownBytes: Uint8Array; sha256: string };
      parseRehearsalReport(bytes: Uint8Array): unknown;
    };
    expect(v2Migration.AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION).toBe(2);
    const v2Plan = v2Migration.finalizeSemanticPlan(contractV2SemanticPlan(fixture.semanticPlan));
    writeFileSync(fixture.semanticPlanPath, v2Plan.bytes);
    writeFileSync(join(fixture.root, 'approved-semantic-plan.md'), v2Plan.markdownBytes);
    fixture.semanticPlanSha256 = v2Plan.sha256;
    const prepared = await v2Runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      allowCandidateSourceForPrepare: true,
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    expect(prepared.status).toBe('PASS');
    const planSha = String((prepared.details as { plan_sha256: string }).plan_sha256);
    const planPath = join(fixture.runDir, 'plan.json');
    const runFile = (name: string) => join(fixture.runDir, ...name.split('/'));
    const runJson = (name: string) => JSON.parse(readFileSync(runFile(name), 'utf8')) as { format_version: number; git_revision?: string };

    // Every contract-versioned artifact is v2, and the rehearsal report's nested snapshots are the old shape: the
    // contract-v2 parser accepts the report and the current parser rejects exactly the two v3 fields.
    expect(runJson('semantic-plan.json').format_version).toBe(2);
    expect(runJson('semantic-execution-input.json').format_version).toBe(2);
    const runner = runJson('runner-source.json');
    expect(runner.format_version).toBe(5);
    expect(runner.git_revision).toMatch(/^[0-9a-f]{40}$/u);
    const reportBytes = readFileSync(runFile('rehearsal/rehearsal-report.json'));
    expect(() => v2Migration.parseRehearsalReport(reportBytes)).not.toThrow();
    expect(() => parseRehearsalReport(reportBytes)).toThrow(/expired_at|confidence_source/u);

    const historicalStop = /historical CP-060 contract/u;
    const verifyDir = join(fixture.runDir, 'verify');
    const listing = () => existsSync(verifyDir) ? readdirSync(verifyDir).sort() : [];
    const listingBefore = listing();
    const verifyArgs = (stage: 'full' | 'semantic', approvedPlanSha = planSha) => parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', approvedPlanSha,
      '--stage', stage, '--semantic-plan', fixture.semanticPlanPath, '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]);
    for (const stage of ['full', 'semantic'] as const) {
      const result = await runAgentIdentityCli(verifyArgs(stage));
      expect(result.status).toBe('HISTORICAL_CONTRACT');
      expect(result.details).toMatchObject({
        kind: 'historical_cp060_contract', semantic_plan_format_version: 2, current_format_version: 3,
        recorded_git_revision: runner.git_revision,
      });
    }
    expect(listing()).toEqual(listingBefore);
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'structured', '--project', PROJECT_NAMES[0], '--live', '--fixture-test-only',
    ]))).rejects.toThrow(historicalStop);
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]))).rejects.toThrow(historicalStop);
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'rollback', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--project', PROJECT_NAMES[0], '--live', '--fixture-test-only',
    ]))).rejects.toThrow(historicalStop);
    await expect(executeCp060SemanticMigration({
      runDir: fixture.runDir, approvedStructuredPlanSha256: planSha, approvedSemanticPlanSha256: fixture.semanticPlanSha256,
    })).rejects.toThrow(historicalStop);

    // Binding negatives: the stop is reached only after the bytes it classifies are bound to the approved digests.
    const failsBeforeTheStop = async (attempt: Promise<unknown>, message: RegExp) => {
      const error = await attempt.then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(message);
      expect((error as Error).message).not.toMatch(historicalStop);
    };
    await failsBeforeTheStop(runAgentIdentityCli(verifyArgs('full', '0'.repeat(64))), /plan bytes do not match the approved digest/u);
    for (const [name, message] of [
      ['rehearsal/rehearsal-report.json', /rehearsal PASS report does not bind/u],
      ['semantic-plan.json', /run semantic plan differs from final plan binding/u],
      ['semantic-execution-input.json', /run semantic packet differs from final plan binding/u],
      ['runner-source.json', /run runner source differs from final plan binding/u],
    ] as const) {
      const original = readFileSync(runFile(name));
      writeFileSync(runFile(name), Buffer.concat([original, Buffer.from(' ')]));
      try {
        await failsBeforeTheStop(runAgentIdentityCli(verifyArgs('full')), message);
      } finally {
        writeFileSync(runFile(name), original);
      }
    }
    await failsBeforeTheStop(executeCp060SemanticMigration({
      runDir: fixture.runDir, approvedStructuredPlanSha256: planSha, approvedSemanticPlanSha256: '0'.repeat(64),
    }), /approved semantic plan bytes digest mismatch/u);
    expect((await runAgentIdentityCli(verifyArgs('full'))).status).toBe('HISTORICAL_CONTRACT');
  }, 180_000);

  test('real committed-source CLI executes semantic packet in total order and source-integrated Full passes', () => runGuarded('real committed-source CLI', REAL_COMMITTED_SOURCE_CLI_BUDGET_MS, async guard => {
    const fixture = await createFixture();
    guard.check('fixture');
    authorizeBootstrapDecision(fixture);
    writeDocumentContractFixture(fixture);
    const runtime = await createCleanCommittedRuntime(fixture);
    guard.check('runtime');
    const prepared = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    guard.check('prepare');
    expect(prepared.status).toBe('PASS');
    const planSha = String((prepared.details as { plan_sha256: string }).plan_sha256);
    const planPath = join(fixture.runDir, 'plan.json');
    for (const project of PROJECT_NAMES) {
      await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--stage', 'structured', '--project', project, '--live', '--fixture-test-only',
      ]));
      guard.check(`apply structured ${project}`);
    }
    const applied = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]));
    guard.check('apply semantic');
    const semantic = applied.details as SemanticResults;
    expect(semantic.director_attribution).toEqual(EXPECTED_DIRECTOR_ATTRIBUTION);
    const runtimeVerifyAuthority = {
      structuredPlanBytes: readFileSync(planPath),
      semanticPlanBytes: readFileSync(join(fixture.runDir, 'semantic-plan.json')),
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
      snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
      semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
      runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
      documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
      frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')),
      attemptDirectory: join(fixture.runDir, 'results', 'semantic'),
    };
    expect(semantic.executor_kind).toBe('cp060-deterministic-migration-runner');
    expect(semantic.results.map(result => result.action_id)).toEqual(fixture.semanticPlan.actions.map(action => action.action_id));
    expect(semantic.attempts.map(attempt => attempt.action_id)).toEqual(fixture.semanticPlan.actions.map(action => action.action_id));
    expect(semantic.attempts.every(attempt => attempt.body_error === null && attempt.lifecycle_error === null)).toBe(true);
    expect(semantic.results.flatMap(result => result.core_calls).every(call => call.error === null)).toBe(true);
    const legacyAuthority = legacyNullSubjectUpdate(fixture.semanticPlan);
    const legacyResult = semantic.results.find(result => result.action_id === legacyAuthority.action_id)!;
    expect(legacyResult.disposition).toBe('UPDATE');
    expect(legacyResult.history_ids).toHaveLength(3);
    expect(legacyResult.audit_ids).toHaveLength(1);
    expect(legacyResult.core_calls[0]!.output.fields_changed).toEqual(['tags', 'subject_type', 'subject_id']);
    const normalUpdateResults = semantic.results.filter(result =>
      result.disposition === 'UPDATE' && result.action_id !== legacyAuthority.action_id
    );
    expect(normalUpdateResults).toHaveLength(21);
    expect(normalUpdateResults.every(result =>
      JSON.stringify(result.core_calls[0]!.output.fields_changed) === JSON.stringify(['tags', 'subject_id'])
    )).toBe(true);
    {
      const forged = structuredClone(semantic);
      const forgedResult = forged.results.find(result => result.core_calls.length > 0)!;
      forgedResult.core_calls[0]!.output.compact_summary_status = 'forged';
      const attempt = forged.attempts.find(item => item.action_id === forgedResult.action_id)!;
      attempt.action_result = forgedResult;
      attempt.action_result_sha256 = sha256ExactBytes(serializeDeterministicJson(forgedResult));
      const verification = runtime.migration.verifySemanticDatabase({
        ...runtimeVerifyAuthority,
        semanticResultsBytes: runtime.migration.serializeSemanticResults(forged),
      });
      expect(verification.passed).toBe(false);
    }
    {
      const forged = structuredClone(semantic);
      const forgedResult = forged.results.find(result =>
        result.disposition === 'SUPERSEDE' && result.core_calls.some(call => call.symbol === 'updateEntry')
      )!;
      const updateCall = forgedResult.core_calls.find(call => call.symbol === 'updateEntry')!;
      updateCall.output.history_id = String(forgedResult.history_ids[0]);
      const attempt = forged.attempts.find(item => item.action_id === forgedResult.action_id)!;
      attempt.action_result = forgedResult;
      attempt.action_result_sha256 = sha256ExactBytes(serializeDeterministicJson(forgedResult));
      const verification = runtime.migration.verifySemanticDatabase({
        ...runtimeVerifyAuthority,
        semanticResultsBytes: runtime.migration.serializeSemanticResults(forged),
      });
      expect(verification.passed).toBe(false);
    }
    const createdIds = fixture.semanticPlan.actions.flatMap(action =>
      action.disposition === 'SUPERSEDE' ? [action.expected_successor_entry_id]
        : action.disposition === 'BOOTSTRAP' ? [action.candidate_key] : []
    );
    for (const project of fixture.projects) {
      const db = new Database(project.dbPath, { readonly: true });
      try {
        for (const entryId of createdIds.filter(id => id.startsWith(`${project.uuid}:`))) {
          const row = db.query<{ executor_session_id: string | null }, [string]>(
            'SELECT executor_session_id FROM state_entries WHERE entry_id = ?',
          ).get(entryId);
          expect(row?.executor_session_id).toBeNull();
        }
      } finally { db.close(); }
    }
    const full = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'full', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]));
    guard.check('verify full');
    expect(full.status).toBe('PASS');
    expect(existsSync(join(fixture.runDir, 'verify', 'verify-full.json'))).toBe(true);
    const fullArtifact = JSON.parse(readFileSync(join(fixture.runDir, 'verify', 'verify-full.json'), 'utf8')) as { format_version: number; status: string; checks: Record<string, boolean> };
    expect(fullArtifact.format_version).toBe(3);
    expect(fullArtifact.status).toBe('PASS');
    expect(Object.values(fullArtifact.checks).every(Boolean)).toBe(true);
    expect(FullVerificationArtifactSchema.safeParse({ ...fullArtifact, format_version: 2 }).success).toBe(false);
    expect(FullVerificationArtifactSchema.safeParse({
      ...fullArtifact,
      status: 'PASS',
      checks: { ...fullArtifact.checks, documentary_contract: 'PASS' },
    }).success).toBe(false);

    const report = JSON.parse(readFileSync(join(fixture.runDir, 'rehearsal', 'rehearsal-report.json'), 'utf8')) as { semantic_rehearsal: { action_results: SemanticActionResult[]; strict_close_verified: boolean } };
    expect(report.semantic_rehearsal.action_results.length).toBeGreaterThan(0);
    expect(report.semantic_rehearsal.action_results.some(result => result.core_calls.length > 0)).toBe(true);
    expect(report.semantic_rehearsal.strict_close_verified).toBe(true);

    const stateModel = fixture.projects.find(project => project.name === 'state-model')!;
    const fullInput = {
      planBytes: readFileSync(planPath),
      approvedPlanSha256: planSha,
      targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
      snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
      semanticPlanBytes: readFileSync(join(fixture.runDir, 'semantic-plan.json')),
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
      runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
      documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
      semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
      frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')),
      resultDirectory: join(fixture.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(fixture.runDir, 'rollback-results'),
      stateModelRoot: stateModel.root,
      attemptDirectory: join(fixture.runDir, 'results', 'semantic'),
    };
    {
      const forgedResults = structuredClone(semantic);
      (forgedResults.director_attribution as { on_behalf_of_actor_type: string }).on_behalf_of_actor_type = 'principal-partner';
      expect(() => runtime.migration.verifySemanticDatabase({
        ...runtimeVerifyAuthority,
        semanticResultsBytes: runtime.migration.serializeDeterministicJson(forgedResults),
      })).toThrow();
      await expect(runtime.migration.verifyCp060Full({
        ...fullInput,
        semanticResultsBytes: runtime.migration.serializeDeterministicJson(forgedResults),
      })).rejects.toThrow();
      guard.check('forged results');
    }
    {
      const forgedPacket = JSON.parse(readFileSync(join(fixture.runDir, 'semantic-execution-input.json'), 'utf8')) as {
        ordered_actions: Array<{ director_attribution: { on_behalf_of_actor_type: string } }>;
      };
      forgedPacket.ordered_actions[0]!.director_attribution.on_behalf_of_actor_type = 'principal-partner';
      await expect(runtime.migration.verifyCp060Full({
        ...fullInput,
        semanticExecutionInputBytes: runtime.migration.serializeDeterministicJson(forgedPacket),
      })).rejects.toThrow();
      guard.check('forged packet');
    }
    // Each mutation block opens the project database before this call: stop before and after every verification.
    const rejectsFull = async (): Promise<void> => {
      guard.check('before a mutation verification');
      await expect(runtime.migration.verifyCp060Full(fullInput)).rejects.toThrow();
      guard.check('after a mutation verification');
    };

    {
      const legacyDb = new Database(stateModel.dbPath, { readwrite: true });
      const legacyHistoryId = legacyResult.history_ids[1]!;
      const original = legacyDb.query<{ field_changed: string }, [number]>(
        'SELECT field_changed FROM state_history WHERE id = ?',
      ).get(legacyHistoryId)!.field_changed;
      legacyDb.query("UPDATE state_history SET field_changed='subject_id' WHERE id=?").run(legacyHistoryId);
      legacyDb.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_history SET field_changed=? WHERE id=?').run(original, legacyHistoryId);
      restore.close();
    }

    const attemptDirectory = join(fixture.runDir, 'results', 'semantic');
    const firstAttemptPath = join(attemptDirectory, semantic.attempt_manifest[0]!.basename);
    const firstAttemptBytes = readFileSync(firstAttemptPath);
    const attemptEvidenceRejected = (): boolean => {
      try {
        return !runtime.migration.verifySemanticDatabase({
          ...runtimeVerifyAuthority,
          semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
        }).passed;
      } catch {
        return true;
      }
    };
    rmSync(firstAttemptPath);
    expect(attemptEvidenceRejected()).toBe(true);
    writeFileSync(firstAttemptPath, firstAttemptBytes);
    writeFileSync(firstAttemptPath, '{');
    expect(attemptEvidenceRejected()).toBe(true);
    writeFileSync(firstAttemptPath, firstAttemptBytes);
    const extraAttemptPath = join(attemptDirectory, 'extra.json');
    writeFileSync(extraAttemptPath, firstAttemptBytes);
    expect(attemptEvidenceRejected()).toBe(true);
    rmSync(extraAttemptPath);
    const firstAttemptArtifact = JSON.parse(firstAttemptBytes.toString('utf8')) as Record<string, unknown>;
    const duplicateArtifact = { ...firstAttemptArtifact, attempt_order: semantic.attempts.length };
    const duplicatePath = join(
      attemptDirectory,
      cp060AttemptEvidenceBasename(duplicateArtifact as unknown as SemanticAttempt),
    );
    writeFileSync(duplicatePath, serializeDeterministicJson(duplicateArtifact));
    expect(attemptEvidenceRejected()).toBe(true);
    rmSync(duplicatePath);
    const forgedTarget = {
      ...firstAttemptArtifact,
      target_db_path: fixture.projects.find(project => project.dbPath !== firstAttemptArtifact.target_db_path)!.dbPath,
    };
    writeFileSync(firstAttemptPath, serializeDeterministicJson(forgedTarget));
    expect(attemptEvidenceRejected()).toBe(true);
    writeFileSync(firstAttemptPath, firstAttemptBytes);

    const originalResultsBytes = readFileSync(join(fixture.runDir, 'semantic-results.json'));
    const originalAttemptBytes = new Map(semantic.attempt_manifest.map(item => [
      item.basename,
      readFileSync(join(attemptDirectory, item.basename)),
    ]));
    const restoreAttemptEvidence = (): void => {
      for (const name of readdirSync(attemptDirectory)) rmSync(join(attemptDirectory, name));
      for (const [basename, bytes] of originalAttemptBytes) writeFileSync(join(attemptDirectory, basename), bytes);
      writeFileSync(join(fixture.runDir, 'semantic-results.json'), originalResultsBytes);
    };
    const expectRelationalRejection = (
      mutate: (attempts: SemanticAttempt[], aggregate: SemanticResults) => void,
      expectedViolation: string,
    ): void => {
      const aggregate = structuredClone(semantic);
      const attempts = structuredClone(semantic.attempts);
      mutate(attempts, aggregate);
      for (const name of readdirSync(attemptDirectory)) rmSync(join(attemptDirectory, name));
      for (const attempt of attempts) {
        const artifact = {
          format_version: 3 as const,
          migration_id: AGENT_IDENTITY_MIGRATION_ID,
          executor_kind: 'cp060-deterministic-migration-runner' as const,
          ...attempt,
        };
        writeFileSync(
          join(attemptDirectory, cp060AttemptEvidenceBasename(attempt)),
          serializeDeterministicJson(artifact),
        );
      }
      const persisted = runtime.migration.readCp060AttemptEvidenceDirectory({ directory: attemptDirectory });
      const latestSuccess = new Map<string, SemanticAttempt>();
      for (const attempt of persisted.attempts) {
        if (attempt.artifact_status === 'SUCCESS') latestSuccess.set(attempt.action_id, attempt);
      }
      aggregate.attempts = persisted.attempts;
      aggregate.attempt_manifest = persisted.manifest;
      aggregate.results = fixture.semanticPlan.actions.map(action => latestSuccess.get(action.action_id)!.action_result!);
      writeFileSync(join(fixture.runDir, 'semantic-results.json'), runtime.migration.serializeSemanticResults(aggregate));
      const verification = runtime.migration.verifySemanticDatabase({
        ...runtimeVerifyAuthority,
        semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
      });
      expect(verification.passed).toBe(false);
      expect(verification.violations.some(item => item.includes(expectedViolation))).toBe(true);
      restoreAttemptEvidence();
    };

    expectRelationalRejection((attempts) => {
      const finalAttempts = attempts.filter(item => item.execution_id === semantic.execution_id);
      const first = finalAttempts[0]!;
      const second = finalAttempts[1]!;
      [first.attempt_order, second.attempt_order] = [second.attempt_order, first.attempt_order];
    }, 'execution action sequence');

    expectRelationalRejection((attempts, aggregate) => {
      const future = '2999-01-01T00:00:00.000Z';
      for (const attempt of attempts) {
        if (attempt.execution_id === semantic.execution_id) attempt.process.process_started_at = future;
      }
      aggregate.process.process_started_at = future;
    }, 'process starts after its first attempt');

    expectRelationalRejection((attempts) => {
      const supersede = attempts.find(item => item.execution_id === semantic.execution_id && item.core_calls.length === 2)!;
      supersede.core_calls[1]!.started_at = supersede.core_calls[0]!.started_at;
      if (supersede.action_result) {
        supersede.action_result.core_calls = structuredClone(supersede.core_calls);
        supersede.action_result_sha256 = sha256ExactBytes(serializeDeterministicJson(supersede.action_result));
      }
    }, 'ordinal/temporal/duration relations');

    expectRelationalRejection((attempts) => {
      const attempted = attempts.find(item => item.execution_id === semantic.execution_id && item.core_calls.length > 0)!;
      attempted.core_calls[0]!.monotonic_duration_ms = attempted.monotonic_duration_ms + 1000;
      if (attempted.action_result) {
        attempted.action_result.core_calls = structuredClone(attempted.core_calls);
        attempted.action_result_sha256 = sha256ExactBytes(serializeDeterministicJson(attempted.action_result));
      }
    }, 'ordinal/temporal/duration relations');

    const documentary = parseDocumentaryContractManifest(fullInput.documentaryContractBytes).value;
    for (const authority of documentary.files) {
      const original = readFileSync(authority.path);
      const missingPath = `${authority.path}.cp060-missing`;
      renameSync(authority.path, missingPath);
      await rejectsFull();
      renameSync(missingPath, authority.path);
      const oneLineStub = `${authority.required_clauses.map(clause => clause.exact_text).join(' ')} ${'stub '.repeat(160)}`;
      writeFileSync(authority.path, oneLineStub);
      await rejectsFull();
      writeFileSync(authority.path, original);
    }
    for (const group of documentary.equality_groups) {
      const member = group.member_paths[0]!;
      const original = readFileSync(member);
      writeFileSync(member, `${original.toString('utf8')}\n# Unauthorized divergence\nThis preserves clauses but violates the exact equality group.\n`);
      await rejectsFull();
      writeFileSync(member, original);
    }
    for (const surfaceKey of CP060_DOCUMENTARY_SURFACE_KEYS) {
      const authority = documentary.files.find(file => file.surface_key === surfaceKey)!;
      const original = readFileSync(authority.path, 'utf8');
      const clause = authority.required_clauses[0]!;
      writeFileSync(authority.path, original.split(clause.exact_text).join(`[removed-${clause.id}]`));
      await rejectsFull();
      writeFileSync(authority.path, original);
    }
    const installer = documentary.files.find(file => file.surface_key === 'installer_manifest')!;
    const installerOriginal = readFileSync(installer.path, 'utf8');
    const mapping = documentary.installer_mappings[0]!;
    writeFileSync(
      installer.path,
      `${installerOriginal.replace(`target: '${mapping.target}'`, "target: 'wrong/target.md'")}\n// clause preserved: ${mapping.source}\n`,
    );
    await rejectsFull();
    writeFileSync(installer.path, installerOriginal);

    const approvedSupersede = semantic.results.find(result => result.disposition === 'SUPERSEDE')!;
    if (approvedSupersede.disposition !== 'SUPERSEDE') throw new Error('expected supersede result');
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const before = db.query<{ expired_at: string; confidence_source: string; modified_at: string }, [string]>(
        'SELECT expired_at,confidence_source,modified_at FROM state_entries WHERE entry_id=?',
      ).get(approvedSupersede.before!.entry_id)!;
      db.query("UPDATE state_entries SET expired_at=NULL, confidence_source='inferred' WHERE entry_id=?").run(approvedSupersede.before!.entry_id);
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_entries SET expired_at=?, confidence_source=? WHERE entry_id=?')
        .run(before.expired_at, before.confidence_source, approvedSupersede.before!.entry_id);
      restore.close();
      const future = new Database(stateModel.dbPath, { readwrite: true });
      future.query("UPDATE state_entries SET modified_at='2999-01-01 00:00:00' WHERE entry_id=?")
        .run(approvedSupersede.before!.entry_id);
      future.close();
      await rejectsFull();
      const restoreTime = new Database(stateModel.dbPath, { readwrite: true });
      restoreTime.query('UPDATE state_entries SET modified_at=? WHERE entry_id=?')
        .run(before.modified_at, approvedSupersede.before!.entry_id);
      restoreTime.close();
    }
    {
      const approvedUpdate = semantic.results.find(result => result.disposition === 'UPDATE')!;
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const before = db.query<{ modified_at: string }, [string]>('SELECT modified_at FROM state_entries WHERE entry_id=?')
        .get(approvedUpdate.after!.entry_id)!;
      db.query("UPDATE state_entries SET modified_at='2999-01-01 00:00:00' WHERE entry_id=?")
        .run(approvedUpdate.after!.entry_id);
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_entries SET modified_at=? WHERE entry_id=?').run(before.modified_at, approvedUpdate.after!.entry_id);
      restore.close();
    }
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const before = db.query<{ compact_summary: string }, [string]>('SELECT compact_summary FROM state_entries WHERE entry_id=?').get(approvedSupersede.successor_entry_id)!;
      db.query("UPDATE state_entries SET compact_summary='tampered approved row' WHERE entry_id=?").run(approvedSupersede.successor_entry_id);
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_entries SET compact_summary=? WHERE entry_id=?').run(before.compact_summary, approvedSupersede.successor_entry_id);
      restore.close();
    }
    {
      const id = approvedSupersede.history_ids[0]!;
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const before = db.query<{ sequence_number: number }, [number]>('SELECT sequence_number FROM state_history WHERE id=?').get(id)!;
      db.query('UPDATE state_history SET sequence_number=? WHERE id=?').run(before.sequence_number + 1000, id);
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_history SET sequence_number=? WHERE id=?').run(before.sequence_number, id);
      restore.close();
    }
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const original = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='state_entries_fts_update'").get()!.sql;
      db.exec('DROP TRIGGER state_entries_fts_update');
      db.exec('CREATE TRIGGER state_entries_fts_update AFTER UPDATE OF title, content ON state_entries BEGIN SELECT 1; END');
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.exec('DROP TRIGGER state_entries_fts_update');
      restore.exec(original);
      restore.close();
    }
    // Each mutation is restored in-place so the file identity remains bound.
    const ambientEntry = `${stateModel.uuid}:ambient-one`;
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const before = db.query<{ content: string; tags: string; modified_at: string }, [string]>(
        'SELECT content,tags,modified_at FROM state_entries WHERE entry_id = ?',
      ).get(ambientEntry)!;
      db.query("UPDATE state_entries SET content='tampered ambient', tags='[\"tampered\"]' WHERE entry_id=?").run(ambientEntry);
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_entries SET content=?, tags=?, modified_at=? WHERE entry_id=?')
        .run(before.content, before.tags, before.modified_at, ambientEntry);
      restore.close();
    }
    for (const [table, column, selector, replacement] of [
      ['state_history', 'new_value', "actor_id='fixture'", 'tampered'],
      ['write_audit_log', 'decision_reason', "actor_id='fixture'", 'tampered'],
      ['state_lineage', 'contribution_type', "contribution_type='supporting'", 'primary'],
    ] as const) {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      const before = db.query<{ id: number; value: string }, []>(
        `SELECT id, ${column} AS value FROM ${table} WHERE ${selector} LIMIT 1`,
      ).get()!;
      db.query(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(replacement, before.id);
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(before.value, before.id);
      restore.close();
    }
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      db.query("UPDATE project_meta SET value='999' WHERE key='session_counter'").run();
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query("UPDATE project_meta SET value='4' WHERE key='session_counter'").run();
      restore.close();
    }
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      db.query("UPDATE sessions SET primary_agent='tampered' WHERE id=?").run('session-state-model-1');
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE sessions SET primary_agent=? WHERE id=?').run(AGENT_IDENTITY_SOURCE, 'session-state-model-1');
      restore.close();
    }
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      db.query("INSERT INTO project_meta (key,value) VALUES ('ambient_extra_key','x')").run();
      db.close();
      await rejectsFull();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query("DELETE FROM project_meta WHERE key='ambient_extra_key'").run();
      restore.close();
    }
    // CP-stm-106 G1: load hardening (state-model:1463 item 3). Nominal 43 s (control Full) against a 60 s limit;
    // 82.5 s passing at 86-93% host CPU. A timeout here leaves the in-process CLI work running into later files
    // (observed: broker/static failures and a 10-minute Full stall after it). The assertions are unchanged; the
    // continuation guard above stops that work at its next await point if the budget is ever exceeded.
  }), REAL_COMMITTED_SOURCE_CLI_BUDGET_MS);

  test('legacy stored-hash authority survives execution, recovery, strict verification, and Full without repair', async () => {
    const fixture = await createFixture({ legacyStoredHash: true });
    writeDocumentContractFixture(fixture);
    const runtime = await createCleanCommittedRuntime(fixture, installLegacyStoredHashNormalizationProbe);
    finalizeLegacyStoredHashFixture(fixture, runtime);
    const legacy = legacyStoredHashUpdate(fixture.semanticPlan);
    const prepared = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    expect(prepared.status).toBe('PASS');
    const planSha = String((prepared.details as { plan_sha256: string }).plan_sha256);
    const planPath = join(fixture.runDir, 'plan.json');
    const packet = runtime.migration.parseSemanticExecutionInput(
      readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
    ).value;
    const compiled = packet.ordered_actions.find(action => action.action_id === legacy.action_id)!;
    expect(compiled.director_attribution).toEqual(EXPECTED_DIRECTOR_ATTRIBUTION);
    expect(compiled.disposition).toBe('UPDATE');
    expect(compiled.expected_stable_effects.state_history_delta).toBe(2);
    expect(compiled.expected_stable_effects.backup_change_counter_delta).toBe(1);
    expect(compiled.core_calls).toHaveLength(1);
    expect(compiled.core_calls[0]!.symbol).toBe('updateEntry');
    expect(compiled.core_calls[0]!.input).not.toHaveProperty('content');
    expect(compiled.core_calls[0]!.input).not.toHaveProperty('content_hash');
    expect(compiled.core_calls[0]!.input).not.toHaveProperty('normalized_content_hash');
    expect(compiled.core_calls[0]!.input).not.toHaveProperty('target_project');
    expect(compiled.core_calls[0]!.input.on_behalf_of_actor_type).toBe(CP060_DIRECTOR_ACTOR_TYPE);

    for (const project of PROJECT_NAMES) {
      await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--stage', 'structured', '--project', project, '--live', '--fixture-test-only',
      ]));
    }
    const stateModel = fixture.projects.find(project => project.name === 'state-model')!;
    const beforeDb = new Database(stateModel.dbPath, { readonly: true });
    const before = beforeDb.query<{
      content: string;
      content_hash: string;
      embedding_status: string;
      modified_at: string;
    }, [string]>(
      'SELECT content,content_hash,embedding_status,modified_at FROM state_entries WHERE entry_id=?',
    ).get(legacy.expected_before.entry_id)!;
    const beforeVecObjects = Number(beforeDb.query<{ cnt: number }, []>(
      "SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE name='vec_state_entries'",
    ).get()!.cnt);
    beforeDb.close();

    const applied = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]));
    const semantic = applied.details as SemanticResults;
    expect(semantic.director_attribution).toEqual(EXPECTED_DIRECTOR_ATTRIBUTION);
    const result = semantic.results.find(item => item.action_id === legacy.action_id)!;
    expect(result.terminal_outcome).toBe('COMPLETED');
    expect(result.history_ids).toHaveLength(2);
    expect(result.audit_ids).toHaveLength(1);
    expect(result.core_calls).toHaveLength(1);
    expect(result.core_calls[0]!.output.fields_changed).toEqual(['tags', 'subject_id']);

    const checkDb = new Database(stateModel.dbPath, { readonly: true });
    const live = runtime.migration.readCp060SemanticEntry(checkDb, legacy.expected_before.entry_id)!;
    expect(live.content).toBe(before.content);
    expect(live.content_hash).toBe(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.stored_content_hash);
    expect(live.normalized_content_hash).toBe(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash);
    const physical = checkDb.query<{ embedding_status: string }, [string]>(
      'SELECT embedding_status FROM state_entries WHERE entry_id=?',
    ).get(legacy.expected_before.entry_id)!;
    expect(physical.embedding_status).toBe(before.embedding_status);
    expect(Number(checkDb.query<{ cnt: number }, []>(
      "SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE name='vec_state_entries'",
    ).get()!.cnt)).toBe(beforeVecObjects);
    const history = checkDb.query<{ field_changed: string }, number[]>(
      `SELECT field_changed FROM state_history WHERE id IN (${result.history_ids.map(() => '?').join(',')}) ORDER BY id`,
    ).all(...result.history_ids).map(row => row.field_changed);
    expect(history).toEqual(['tags', 'subject_id']);
    expect(history).not.toContain('content');
    expect(history).not.toContain('content_hash');
    expect(checkDb.query<{ decision_reason: string }, [number]>(
      'SELECT decision_reason FROM write_audit_log WHERE id=?',
    ).get(result.audit_ids[0]!)!.decision_reason).toBe('Updated fields: tags, subject_id');
    checkDb.close();

    const verifyAuthority = {
      structuredPlanBytes: readFileSync(planPath),
      semanticPlanBytes: readFileSync(join(fixture.runDir, 'semantic-plan.json')),
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
      targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
      snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
      semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
      runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
      documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
      frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')),
      attemptDirectory: join(fixture.runDir, 'results', 'semantic'),
    };
    expect(runtime.migration.verifySemanticDatabase(verifyAuthority).passed).toBe(true);

    rmSync(join(fixture.runDir, 'semantic-results.json'));
    const recovered = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]));
    const recoveredSemantic = recovered.details as SemanticResults;
    expect(recoveredSemantic.director_attribution).toEqual(EXPECTED_DIRECTOR_ATTRIBUTION);
    const recoveredResult = recoveredSemantic.results.find(item => item.action_id === legacy.action_id)!;
    expect(recoveredResult.terminal_outcome).toBe('RECOVERED_COMMIT');
    expect(recoveredResult.core_calls).toHaveLength(0);
    expect(recoveredResult.history_ids).toEqual(result.history_ids);
    expect(recoveredResult.audit_ids).toEqual(result.audit_ids);
    expect(runtime.migration.verifySemanticDatabase({
      ...verifyAuthority,
      semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
    }).passed).toBe(true);

    const full = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'full', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]));
    expect(full.status).toBe('PASS');

    const fullInput = {
      planBytes: readFileSync(planPath),
      approvedPlanSha256: planSha,
      targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
      snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
      semanticPlanBytes: readFileSync(join(fixture.runDir, 'semantic-plan.json')),
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
      runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
      documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
      semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
      frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')),
      resultDirectory: join(fixture.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(fixture.runDir, 'rollback-results'),
      stateModelRoot: stateModel.root,
      attemptDirectory: join(fixture.runDir, 'results', 'semantic'),
    };
    const expectStrictAndFullFailure = async (): Promise<void> => {
      expect(runtime.migration.verifySemanticDatabase({
        ...verifyAuthority,
        semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
      }).passed).toBe(false);
      await expect(runtime.migration.verifyCp060Full(fullInput)).rejects.toThrow();
    };
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      db.query('UPDATE state_entries SET content_hash=? WHERE entry_id=?')
        .run(APPROVED_SEMANTIC_LEGACY_STORED_HASH_UPDATE.normalized_content_hash, legacy.expected_before.entry_id);
      db.close();
      await expectStrictAndFullFailure();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_entries SET content_hash=?,modified_at=? WHERE entry_id=?')
        .run(before.content_hash, before.modified_at, legacy.expected_before.entry_id);
      restore.close();
    }
    {
      const db = new Database(stateModel.dbPath, { readwrite: true });
      db.query('UPDATE state_entries SET content=? WHERE entry_id=?')
        .run(`${before.content} drift`, legacy.expected_before.entry_id);
      db.close();
      await expectStrictAndFullFailure();
      const restore = new Database(stateModel.dbPath, { readwrite: true });
      restore.query('UPDATE state_entries SET content=?,modified_at=? WHERE entry_id=?')
        .run(before.content, before.modified_at, legacy.expected_before.entry_id);
      restore.close();
    }
  }, 120_000);

  test('fixture-only direct semantic executor preserves exact UPDATE and narrow SUPERSEDE recovery without duplicate calls', async () => {
    const fixture = await createFixture();
    writeDocumentContractFixture(fixture);
    const runtime = await createCleanCommittedRuntime(fixture);
    const prepared = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const planSha = String((prepared.details as { plan_sha256: string }).plan_sha256);
    const planPath = join(fixture.runDir, 'plan.json');
    for (const project of PROJECT_NAMES) {
      await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--stage', 'structured', '--project', project, '--live', '--fixture-test-only',
      ]));
    }
    const packet = JSON.parse(readFileSync(join(fixture.runDir, 'semantic-execution-input.json'), 'utf8')) as {
      ordered_actions: Array<{
        action_id: string;
        project_name: ProjectName;
        disposition: string;
        core_calls: Array<{ symbol: string; input: Record<string, unknown> }>;
      }>;
    };
    const supersedeIndex = packet.ordered_actions.findIndex(action => action.disposition === 'SUPERSEDE');
    expect(supersedeIndex).toBeGreaterThan(0);
    const prefix = packet.ordered_actions.slice(0, supersedeIndex + 1);
    const project = fixture.projects.find(item => item.name === prefix[0]!.project_name)!;
    expect(prefix.every(action => action.project_name === project.name)).toBe(true);
    const db = new Database(project.dbPath, { readwrite: true });
    try {
      for (const action of prefix) {
        const call = action.core_calls[0]!;
        if (call.symbol === 'updateEntry') {
          await runtime.write.updateEntry(db, call.input as unknown as Parameters<typeof runtime.write.updateEntry>[1], null, undefined, undefined);
        } else if (call.symbol === 'supersedeEntry') {
          await runtime.write.supersedeEntry(db, call.input as unknown as Parameters<typeof runtime.write.supersedeEntry>[1], null, undefined, undefined, undefined);
        } else throw new Error(`unexpected prefix call ${call.symbol}`);
      }
    } finally { db.close(); }

    const interruptedAction = prefix.at(-1)!;
    const interruptedAuthority = fixture.semanticPlan.actions.find(action => action.action_id === interruptedAction.action_id)!;
    if (interruptedAuthority.disposition !== 'SUPERSEDE') throw new Error('expected supersede interruption');
    const corrupt = new Database(project.dbPath, { readwrite: true });
    const predecessorTime = corrupt.query<{ modified_at: string }, [string]>(
      'SELECT modified_at FROM state_entries WHERE entry_id=?',
    ).get(interruptedAuthority.expected_before.entry_id)!.modified_at;
    corrupt.query("UPDATE state_entries SET modified_at='2999-01-01 00:00:00' WHERE entry_id=?")
      .run(interruptedAuthority.expected_before.entry_id);
    corrupt.close();
    await expect(runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]))).rejects.toThrow('predecessor invalid/expired/modified timestamp footprint mismatch');
    const stillBase = new Database(project.dbPath, { readwrite: true });
    expect(stillBase.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id=?')
      .get(interruptedAuthority.expected_successor_entry_id)!.version).toBe(1);
    stillBase.query('UPDATE state_entries SET modified_at=? WHERE entry_id=?')
      .run(predecessorTime, interruptedAuthority.expected_before.entry_id);
    stillBase.close();

    const applied = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]));
    const semantic = applied.details as SemanticResults;
    for (const action of prefix.slice(0, -1)) {
      const result = semantic.results.find(item => item.action_id === action.action_id)!;
      expect(result.terminal_outcome).toBe('RECOVERED_COMMIT');
      expect(result.core_calls).toHaveLength(0);
    }
    const legacyAuthority = legacyNullSubjectUpdate(fixture.semanticPlan);
    const legacyRecovered = semantic.results.find(result => result.action_id === legacyAuthority.action_id)!;
    expect(legacyRecovered.terminal_outcome).toBe('RECOVERED_COMMIT');
    expect(legacyRecovered.core_calls).toHaveLength(0);
    expect(legacyRecovered.history_ids).toHaveLength(3);
    expect(legacyRecovered.audit_ids).toHaveLength(1);
    const supersedeAction = prefix.at(-1)!;
    const supersedeResult = semantic.results.find(item => item.action_id === supersedeAction.action_id)!;
    expect(supersedeResult.terminal_outcome).toBe('RECOVERED_COMMIT');
    expect(supersedeResult.core_calls.map(call => call.symbol)).toEqual(['updateEntry']);
    const check = new Database(project.dbPath, { readonly: true });
    try {
      const approved = fixture.semanticPlan.actions.find(action => action.action_id === supersedeAction.action_id)!;
      if (approved.disposition !== 'SUPERSEDE') throw new Error('expected supersede');
      expect(check.query<{ count: number }, [string]>(
        `SELECT COUNT(*) AS count FROM state_entries
         WHERE supersedes_id=(SELECT id FROM state_entries WHERE entry_id=?)`,
      ).get(approved.expected_before.entry_id)!.count).toBe(1);
      const placeholders = legacyRecovered.history_ids.map(() => '?').join(', ');
      expect(check.query<{ field_changed: string }, number[]>(
        `SELECT field_changed FROM state_history WHERE id IN (${placeholders}) ORDER BY id`,
      ).all(...legacyRecovered.history_ids).map(row => row.field_changed)).toEqual([
        'tags', 'subject_type', 'subject_id',
      ]);
    } finally { check.close(); }
    rmSync(join(fixture.runDir, 'semantic-results.json'));
    const rerun = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
    ]));
    const rerunResults = (rerun.details as SemanticResults).results.filter(result =>
      result.disposition === 'SUPERSEDE' || result.disposition === 'BOOTSTRAP'
    );
    expect(rerunResults.length).toBeGreaterThan(0);
    expect(rerunResults.every(result => result.terminal_outcome === 'RECOVERED_COMMIT' && result.core_calls.length === 0)).toBe(true);
  }, 60_000);

  test('before/after-commit follow-up errors persist typed attempts and successful recovery retains the full manifest', async () => {
    for (const mode of ['before', 'after'] as const) {
      const fixture = await createFixture();
      writeDocumentContractFixture(fixture);
      const runtime = await createCleanCommittedRuntime(fixture, installCp060UpdateFailureProbe);
      const prepared = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
        documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
        externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
      });
      const planSha = String((prepared.details as { plan_sha256: string }).plan_sha256);
      const planPath = join(fixture.runDir, 'plan.json');
      for (const project of PROJECT_NAMES) {
        await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
          'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
          '--stage', 'structured', '--project', project, '--live', '--fixture-test-only',
        ]));
      }
      process.env.CP060_TEST_UPDATE_FAILURE = mode;
      try {
        await expect(runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
          'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
          '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
          '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
        ]))).rejects.toThrow();
        if (mode === 'before') {
          // The second failure is the actual recovery-follow-up path: the base
          // supersede is already committed and only ordinal-1 updateEntry is retried.
          await expect(runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
            'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
            '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
            '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
          ]))).rejects.toThrow();
          process.env.CP060_TEST_UPDATE_FAILURE = 'after';
          await expect(runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
            'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
            '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
            '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
          ]))).rejects.toThrow();
        }
      } finally {
        delete process.env.CP060_TEST_UPDATE_FAILURE;
      }
      const attemptDirectory = join(fixture.runDir, 'results', 'semantic');
      const failedEvidence = runtime.migration.readCp060AttemptEvidenceDirectory({ directory: attemptDirectory });
      const failure = failedEvidence.attempts.at(-1)!;
      expect(failure.artifact_status).toBe('FAILURE');
      const failures = failedEvidence.attempts.filter(attempt => attempt.artifact_status === 'FAILURE');
      expect(failures).toHaveLength(mode === 'before' ? 3 : 1);
      expect(failures[0]!.core_calls.map(call => call.symbol)).toEqual(['supersedeEntry', 'updateEntry']);
      expect(failure.core_calls.map(call => call.symbol)).toEqual(
        mode === 'before' ? ['updateEntry'] : ['supersedeEntry', 'updateEntry'],
      );
      expect(failure.core_calls.at(-1)!.error).toContain(
        'cannot rollback',
      );
      if (mode === 'before') {
        const recoveryBefore = failures[1]!;
        expect(recoveryBefore.core_calls.map(call => call.symbol)).toEqual(['updateEntry']);
        expect(recoveryBefore.post_call_classification).toBe('METADATA_INCOMPLETE');
        expect(recoveryBefore.terminal_outcome).toBe('SUPERSEDED_METADATA_INCOMPLETE');
        expect(recoveryBefore.action_result?.terminal_outcome).toBe('SUPERSEDED_METADATA_INCOMPLETE');
        expect(failure.post_call_classification).toBe('COMPLETE');
        expect(failure.terminal_outcome).toBe('STOPPED_MISMATCH');
        expect(failure.action_result?.terminal_outcome).toBe('STOPPED_MISMATCH');
      } else {
        expect(failure.post_call_classification).toBe('COMPLETE');
        expect(failure.terminal_outcome).toBe('STOPPED_MISMATCH');
        expect(failure.action_result?.terminal_outcome).toBe('STOPPED_MISMATCH');
        expect(failure.action_result?.disposition).toBe('SUPERSEDE');
      }

      const recovered = await runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--stage', 'semantic', '--semantic-plan', fixture.semanticPlanPath,
        '--approve-semantic-plan-sha256', fixture.semanticPlanSha256, '--live', '--fixture-test-only',
      ]));
      const results = recovered.details as SemanticResults;
      expect(results.attempts.length).toBeGreaterThan(32);
      expect(results.attempt_manifest).toHaveLength(results.attempts.length);
      const actionAttempts = results.attempts.filter(attempt => attempt.action_id === failure.action_id);
      expect(actionAttempts.map(attempt => attempt.artifact_status)).toEqual(
        mode === 'before' ? ['FAILURE', 'FAILURE', 'FAILURE', 'SUCCESS'] : ['FAILURE', 'SUCCESS'],
      );
      const success = actionAttempts.at(-1)!;
      expect(success.action_result?.terminal_outcome).toBe('RECOVERED_COMMIT');
      expect(success.core_calls.length).toBe(0);
      expect(runtime.migration.verifySemanticDatabase({
        structuredPlanBytes: readFileSync(planPath),
        semanticPlanBytes: readFileSync(join(fixture.runDir, 'semantic-plan.json')),
        approvedSemanticPlanSha256: fixture.semanticPlanSha256,
        semanticResultsBytes: readFileSync(join(fixture.runDir, 'semantic-results.json')),
        targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
        snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
        semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
        runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
        documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
        frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')),
        attemptDirectory,
      }).passed).toBe(true);
      const priorPeer = results.attempts.find(attempt =>
        attempt.execution_id === failures[0]!.execution_id && attempt.attempt_id !== failures[0]!.attempt_id
      )!;
      const priorManifest = results.attempt_manifest.find(item => item.attempt_id === priorPeer.attempt_id)!;
      const priorPath = join(attemptDirectory, priorManifest.basename);
      const priorBytes = readFileSync(priorPath);
      const forgedPrior = JSON.parse(priorBytes.toString('utf8')) as Record<string, unknown>;
      forgedPrior.process = { ...(forgedPrior.process as Record<string, unknown>), pid: 999999 };
      writeFileSync(priorPath, serializeDeterministicJson(forgedPrior));
      const forgedEvidence = runtime.migration.readCp060AttemptEvidenceDirectory({ directory: attemptDirectory });
      const forgedAggregate = { ...results, attempts: forgedEvidence.attempts, attempt_manifest: forgedEvidence.manifest };
      expect(runtime.migration.verifySemanticDatabase({
        structuredPlanBytes: readFileSync(planPath), semanticPlanBytes: readFileSync(join(fixture.runDir, 'semantic-plan.json')),
        approvedSemanticPlanSha256: fixture.semanticPlanSha256,
        semanticResultsBytes: runtime.migration.serializeSemanticResults(forgedAggregate),
        targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')), snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
        semanticExecutionInputBytes: readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
        runnerSourceBytes: readFileSync(join(fixture.runDir, 'runner-source.json')),
        documentaryContractBytes: readFileSync(join(fixture.runDir, 'documentary-contract.json')),
        frozenMarkdownBaselineBytes: readFileSync(join(fixture.runDir, 'frozen-markdown-baseline.json')), attemptDirectory,
      }).passed).toBe(false);
      writeFileSync(priorPath, priorBytes);
    }
  }, 120_000);

  test('source root, packet cross-binding, and live file identity gates fail before writes', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    expect(() => captureRunnerSourceManifest({
      gitExecutable: GIT_EXECUTABLE,
      sourceRoot: fixture.root,
      allowCandidate: true,
    }))
      .toThrow('actually executing module root');
    const semanticAuthorityDir = join(fixture.runDir, 'rehearsal', 'semantic-authority');
    const packetPath = join(semanticAuthorityDir, 'semantic-execution-input.json');
    const originalPacketBytes = readFileSync(packetPath);
    const packet = JSON.parse(readFileSync(packetPath, 'utf8')) as {
      representative_clone_authority: { path: string };
      ordered_actions: Array<{ expected_stable_effects: { backup_change_counter_delta: number } }>;
    };
    const authorityPlanPath = join(semanticAuthorityDir, 'plan.json');
    const originalAuthorityPlanBytes = readFileSync(authorityPlanPath);
    packet.ordered_actions[0]!.expected_stable_effects.backup_change_counter_delta += 1;
    const packetBytes = serializeDeterministicJson(packet);
    writeFileSync(packetPath, packetBytes);
    const authorityPlan = JSON.parse(readFileSync(authorityPlanPath, 'utf8')) as Record<string, unknown>;
    authorityPlan.semantic_execution_input_sha256 = sha256ExactBytes(packetBytes);
    const authorityPlanBytes = serializeDeterministicJson(authorityPlan);
    writeFileSync(authorityPlanPath, authorityPlanBytes);
    await expect(executeCp060RepresentativeSemanticRehearsal({
      runDir: semanticAuthorityDir,
      approvedStructuredPlanSha256: sha256ExactBytes(authorityPlanBytes),
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
    })).rejects.toThrow('deterministic recompilation');
    writeFileSync(packetPath, originalPacketBytes);
    writeFileSync(authorityPlanPath, originalAuthorityPlanBytes);

    const originalPacket = JSON.parse(originalPacketBytes.toString('utf8')) as {
      representative_clone_authority: { path: string };
    };
    const cloneReplacement = join(fixture.root, 'replacement-representative.db');
    copyFileSync(originalPacket.representative_clone_authority.path, cloneReplacement);
    rmSync(originalPacket.representative_clone_authority.path);
    copyFileSync(cloneReplacement, originalPacket.representative_clone_authority.path);
    await expect(executeCp060RepresentativeSemanticRehearsal({
      runDir: semanticAuthorityDir,
      approvedStructuredPlanSha256: sha256ExactBytes(originalAuthorityPlanBytes),
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
    })).rejects.toThrow('clone identity');

    const liveProject = fixture.projects[0]!;
    const replacement = join(fixture.root, 'replacement.db');
    copyFileSync(liveProject.dbPath, replacement);
    rmSync(liveProject.dbPath);
    copyFileSync(replacement, liveProject.dbPath);
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', join(fixture.runDir, 'plan.json'), '--approve-plan-sha256', planSha,
      '--stage', 'structured', '--project', liveProject.name, '--live', '--fixture-test-only',
    ]))).rejects.toThrow('file identity');
  }, 30_000);

  test('production source gate rejects dirty tracked transitive dependency before apply', async () => {
    const fixture = await createFixture();
    const runtime = await createCleanCommittedRuntime(fixture);
    const prepared = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const planSha = String((prepared.details as { plan_sha256: string }).plan_sha256);
    const transitive = join(runtime.root, 'src', 'utils', 'math.ts');
    writeFileSync(transitive, `${readFileSync(transitive, 'utf8')}\n// dirty transitive fixture\n`);
    await expect(runtime.cli.runAgentIdentityCli(runtime.cli.parseAgentIdentityCliArgs([
      'apply', '--plan', join(fixture.runDir, 'plan.json'), '--approve-plan-sha256', planSha,
      '--stage', 'structured', '--project', PROJECT_NAMES[0], '--live', '--fixture-test-only',
    ]))).rejects.toThrow('runner source is dirty');
  }, 30_000);

  test('production/direct CLI vectors require the one-shot gate and fixture authority cannot overlap production roots', async () => {
    const digest = 'c'.repeat(64);
    const publicIndex = readFileSync(resolve(import.meta.dir, '..', '..', 'src', 'index.ts'), 'utf8');
    expect(publicIndex).not.toContain('agent-identity-production-console');
    expect(publicIndex).not.toContain('withCp060FixtureProductionConsoleForTest');
    expect(() => parseAgentIdentityCliArgs([
      'apply', '--plan', 'p', '--approve-plan-sha256', digest,
      '--stage', 'production', '--operator-production-authorization', 'forged.json', '--live',
    ])).toThrow('Unknown flag: --operator-production-authorization');
    expect(() => parseAgentIdentityCliArgs([
      'apply', '--plan', 'p', '--approve-plan-sha256', digest,
      '--stage', 'production', '--approve-operator-production-authorization-sha256', digest, '--live',
    ])).toThrow('Unknown flag: --approve-operator-production-authorization-sha256');
    expect(() => parseAgentIdentityCliArgs([
      'apply', '--plan', 'p', '--approve-plan-sha256', digest,
      '--stage', 'structured', '--project', 'state-model', '--live',
    ])).toThrow('--fixture-test-only');
    expect(() => parseAgentIdentityCliArgs([
      'apply', '--plan', 'p', '--approve-plan-sha256', digest,
      '--stage', 'semantic', '--semantic-plan', 's', '--approve-semantic-plan-sha256', digest, '--live',
    ])).toThrow('--fixture-test-only');
    expect(() => parseAgentIdentityCliArgs([
      'rollback', '--plan', 'p', '--approve-plan-sha256', digest,
      '--project', 'state-model', '--live',
    ])).toThrow('--fixture-test-only');
    expect(() => parseAgentIdentityCliArgs([
      'apply', '--plan', 'p', '--approve-plan-sha256', digest,
      '--stage', 'production', '--semantic-plan', 's', '--approve-semantic-plan-sha256', digest,
      '--live',
    ])).toThrow('Required flag missing');

    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const plan = parseStructuredPlan(readFileSync(join(fixture.runDir, 'plan.json'))).value;
    const targets = JSON.parse(readFileSync(fixture.targetsPath, 'utf8')) as TargetsManifest;
    const forgedPlan = structuredClone(plan);
    const forgedTargets = structuredClone(targets);
    const firstName = forgedPlan.projects[0]!.project_name as ProjectName;
    forgedPlan.projects[0]!.project_root = CP060_PRODUCTION_PROJECT_ROOTS[firstName];
    forgedPlan.projects[0]!.db_path = join(CP060_PRODUCTION_PROJECT_ROOTS[firstName], '.state', 'sams.db');
    const target = forgedTargets.projects.find(project => project.project_name === firstName)!;
    target.project_root = forgedPlan.projects[0]!.project_root;
    target.db_path = forgedPlan.projects[0]!.db_path;
    expect(() => assertCp060FixtureOnlyAuthority({
      plan: forgedPlan,
      targets: forgedTargets,
      runDir: fixture.runDir,
    })).toThrow('overlaps an approved production root');
    const forgedDbPlan = structuredClone(plan);
    const forgedDbTargets = structuredClone(targets);
    const dbName = forgedDbPlan.projects[0]!.project_name as ProjectName;
    forgedDbPlan.projects[0]!.db_path = join(CP060_PRODUCTION_PROJECT_ROOTS[dbName], '.state', 'sams.db');
    forgedDbTargets.projects.find(project => project.project_name === dbName)!.db_path = forgedDbPlan.projects[0]!.db_path;
    expect(() => assertCp060FixtureOnlyAuthority({
      plan: forgedDbPlan,
      targets: forgedDbTargets,
      runDir: fixture.runDir,
    })).toThrow('overlaps an approved production root');
    const forgedFederationPlan = structuredClone(plan);
    const forgedFederationTargets = structuredClone(targets);
    forgedFederationPlan.federation_snapshot.source_path = String.raw`C:\ai-work\DTD\state-model\.state\sams.db`;
    forgedFederationTargets.federation_db_path = forgedFederationPlan.federation_snapshot.source_path;
    expect(() => assertCp060FixtureOnlyAuthority({
      plan: forgedFederationPlan,
      targets: forgedFederationTargets,
      runDir: fixture.runDir,
    })).toThrow('federation authority reaches an approved production root');

    expect(() => assertCp060FixtureOnlyAuthority({
      plan,
      targets,
      runDir: plan.projects[0]!.project_root,
    })).toThrow('fixture run directory overlaps a fixture project root');

    const overlappingPlan = structuredClone(plan);
    const overlappingTargets = structuredClone(targets);
    overlappingPlan.projects[1]!.project_root = overlappingPlan.projects[0]!.project_root;
    overlappingPlan.projects[1]!.db_path = overlappingPlan.projects[0]!.db_path;
    const overlappingTarget = overlappingTargets.projects.find(
      project => project.project_name === overlappingPlan.projects[1]!.project_name,
    )!;
    overlappingTarget.project_root = overlappingPlan.projects[0]!.project_root;
    overlappingTarget.db_path = overlappingPlan.projects[0]!.db_path;
    expect(() => assertCp060FixtureOnlyAuthority({
      plan: overlappingPlan,
      targets: overlappingTargets,
      runDir: fixture.runDir,
    })).toThrow('fixture project roots overlap');

    const overlappingFederationPlan = structuredClone(plan);
    const overlappingFederationTargets = structuredClone(targets);
    overlappingFederationPlan.federation_snapshot.source_path = plan.projects[0]!.db_path;
    overlappingFederationTargets.federation_db_path = plan.projects[0]!.db_path;
    expect(() => assertCp060FixtureOnlyAuthority({
      plan: overlappingFederationPlan,
      targets: overlappingFederationTargets,
      runDir: fixture.runDir,
    })).toThrow('fixture federation database overlaps');

    const hardLink = join(fixture.root, 'forbidden-hardlink.db');
    linkSync(plan.projects[0]!.db_path, hardLink);
    expect(() => assertCp060FixtureOnlyAuthority({
      plan,
      targets,
      runDir: fixture.runDir,
    })).toThrow('must be a single-link fixture file');
    rmSync(hardLink);
    expect(planSha).toMatch(/^[0-9a-f]{64}$/u);
    // CP-stm-106 G1: load hardening (state-model:1463 item 3): 8-10 s in the control Full, over 20 s at ~90% host CPU.
  }, 60_000);

  test('Git authority is absolute/exact, pre-exec pinned, bounded, and prepare failures preserve immutable evidence', async () => {
    const digest = 'd'.repeat(64);
    expect(() => parseAgentIdentityCliArgs([
      'prepare', '--targets', 't', '--semantic-plan', 's',
      '--approve-semantic-plan-sha256', digest, '--run-dir', 'r',
    ])).toThrow('--git-executable');
    expect(() => parseAgentIdentityCliArgs([
      'prepare', '--targets', 't', '--semantic-plan', 's',
      '--approve-semantic-plan-sha256', digest, '--run-dir', 'r', '--git-executable', 'git',
      '--approve-git-executable-sha256', TEST_PACKAGE_AUTHORITY.git_executable_sha256,
      '--bun-executable', TEST_PACKAGE_AUTHORITY.bun_executable_path,
      '--approve-bun-executable-sha256', TEST_PACKAGE_AUTHORITY.bun_executable_sha256,
      '--package-manifest', TEST_PACKAGE_AUTHORITY.package_manifest_path,
      '--approve-package-manifest-sha256', TEST_PACKAGE_AUTHORITY.package_manifest_sha256,
      '--approved-package-commit', TEST_PACKAGE_AUTHORITY.approved_package_commit,
      '--package-trust-tag', TEST_PACKAGE_AUTHORITY.package_trust_tag,
      '--runtime-manifest', TEST_PACKAGE_AUTHORITY.runtime_manifest_path,
      '--approve-runtime-manifest-sha256', TEST_PACKAGE_AUTHORITY.runtime_manifest_sha256,
    ])).toThrow('absolute');
    expect(() => captureRunnerSourceManifest({
      gitExecutable: TEST_PARENT,
      allowCandidate: true,
    })).toThrow('regular non-link file');
    const gitDirectory = dirname(GIT_EXECUTABLE);
    const nonExactGitPath = `${gitDirectory}${sep}..${sep}${basename(gitDirectory)}${sep}${basename(GIT_EXECUTABLE)}`;
    expect(() => captureRunnerSourceManifest({
      gitExecutable: nonExactGitPath,
      allowCandidate: true,
    })).toThrow('lexically exact');
    const runner = captureRunnerSourceManifest({
      gitExecutable: GIT_EXECUTABLE,
      allowCandidate: true,
    });
    expect(runner.value.git_executable_path).toBe(GIT_EXECUTABLE);
    expect(runner.value.git_executable_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(() => captureRunnerSourceManifest({
      gitExecutable: GIT_EXECUTABLE,
      expectedGitExecutableSha256: '0'.repeat(64),
      allowCandidate: true,
    })).toThrow('pre-execution digest');
    expect(() => captureRunnerSourceManifest({
      gitExecutable: GIT_EXECUTABLE,
      allowCandidate: true,
      gitTimeoutMs: 1,
    })).toThrow('bounded timeout');

    const fixture = await createFixture();
    const command = prepareArgs(fixture);
    if (command.command !== 'prepare') throw new Error('unexpected command');
    command.gitExecutable = join(fixture.root, 'missing-git.exe');
    await expect(runAgentIdentityCli(command, {
      allowCandidateSourceForPrepare: true,
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('Git executable');
    expect(existsSync(fixture.runDir)).toBe(true);
    expect(existsSync(join(fixture.runDir, 'targets.json'))).toBe(true);
    expect(existsSync(join(fixture.runDir, 'semantic-plan.json'))).toBe(true);
    const failurePath = join(fixture.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailure);
    const failureBytes = readFileSync(failurePath);
    const failure = parsePrepareFailureArtifact(failureBytes).value;
    expect(PrepareFailureArtifactSchema.parse(failure).failed_stage).toBe('runner-source');
    expect(failure.known_authority.documentary_contract_sha256)
      .toBe(sha256ExactFile(join(fixture.runDir, 'documentary-contract.json')));
    expect(failure.known_authority.frozen_markdown_baseline_sha256).toBeNull();
    expect(failure.error.safe_message).not.toContain(fixture.root);
    expect(failure.completed_artifacts.map(item => item.relative_path)).toContain('targets.json');
    expect(failure.completed_artifacts.map(item => item.relative_path)).not.toContain('prepare-failure.json');
    expect(readFileSync(join(fixture.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailureSidecar), 'utf8'))
      .toBe(`${sha256ExactBytes(failureBytes)}\n`);
    await expect(runAgentIdentityCli(command, {
      allowCandidateSourceForPrepare: true,
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('absent run directory');
    expect(readFileSync(failurePath)).toEqual(failureBytes);
  }, 30_000);

  test('canonical source artifact publication is sidecar-first and interruption permanently consumes the pair', () => {
    const root = mkdtempSync(join(TEST_PARENT, 'two-phase-publication-'));
    const path = join(root, 'external-authority.json');
    const sidecarPath = join(root, 'external-authority.sha256');
    expect(() => writeCp060CanonicalArtifactWithSidecar({
      path,
      sidecarPath,
      value: TEST_EXTERNAL_ARTIFACT.value,
      schema: Cp060ExternalAuthorityArtifactSchema,
      afterSidecarWriteForTest: () => { throw new Error('simulated interruption after durable sidecar'); },
    })).toThrow('simulated interruption');
    expect(existsSync(sidecarPath)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(sidecarPath, 'utf8')).toBe(`${TEST_EXTERNAL_ARTIFACT.sha256}\n`);
    expect(() => writeCp060CanonicalArtifactWithSidecar({
      path,
      sidecarPath,
      value: TEST_EXTERNAL_ARTIFACT.value,
      schema: Cp060ExternalAuthorityArtifactSchema,
    })).toThrow('replace or repair');
    expect(existsSync(path)).toBe(false);
  });

  test('post-snapshot prepare failure preserves every completed snapshot and permanently consumes the run path', async () => {
    const fixture = await createFixture();
    const altered = structuredClone(fixture.semanticPlan);
    const update = altered.actions.find(action => action.disposition === 'UPDATE');
    if (!update || update.disposition !== 'UPDATE') throw new Error('missing UPDATE fixture action');
    const wrongTitle = `${update.expected_before.title ?? ''} preflight-mismatch`;
    update.expected_before.title = wrongTitle;
    update.expected_after.title = wrongTitle;
    const artifact = finalizeSemanticPlan(altered);
    fixture.semanticPlan = artifact.plan;
    fixture.semanticPlanSha256 = artifact.sha256;
    writeFileSync(fixture.semanticPlanPath, artifact.bytes);
    writeFileSync(join(fixture.root, 'approved-semantic-plan.md'), artifact.markdownBytes);

    const command = prepareArgs(fixture);
    await expect(runAgentIdentityCli(command, {
      allowCandidateSourceForPrepare: true,
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('semantic preflight failed');
    const failureBytes = readFileSync(join(fixture.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailure));
    const failure = parsePrepareFailureArtifact(failureBytes).value;
    expect(failure.failed_stage).toBe('semantic-preflight');
    expect(failure.known_authority.documentary_contract_sha256)
      .toBe(sha256ExactFile(join(fixture.runDir, 'documentary-contract.json')));
    expect(failure.known_authority.frozen_markdown_baseline_sha256)
      .toBe(sha256ExactFile(join(fixture.runDir, 'frozen-markdown-baseline.json')));
    const snapshotPaths = [
      ...PROJECT_NAMES.map(name => join(fixture.runDir, 'snapshots', `${name}.sams.db`)),
      join(fixture.runDir, 'snapshots', 'federation.db'),
    ];
    expect(snapshotPaths.every(path => existsSync(path))).toBe(true);
    const completed = new Set(failure.completed_artifacts.map(item => item.relative_path));
    for (const path of [
      ...PROJECT_NAMES.map(name => `snapshots/${name}.sams.db`),
      'snapshots/federation.db',
    ]) expect(completed.has(path)).toBe(true);
    const originalFailureBytes = Buffer.from(failureBytes);
    await expect(runAgentIdentityCli(command, {
      allowCandidateSourceForPrepare: true,
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow('absent run directory');
    expect(readFileSync(join(fixture.runDir, CP060_PRODUCTION_ARTIFACT_PATHS.prepareFailure)))
      .toEqual(originalFailureBytes);
  }, 40_000);

  test('internal authority blocks non-fixture production and substitutions before marker creation or writes', async () => {
    const fixture = await createFixture();
    const runtime = await createCleanCommittedRuntime(fixture);
    const preparedResult = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const planSha = String((preparedResult.details as { plan_sha256: string }).plan_sha256);
    const review = writePreparedReviewForRuntime(fixture, runtime);
    const base = productionArgsForRuntime(fixture, runtime, planSha, review.sha256);
    if (base.command !== 'apply') throw new Error('unexpected command');

    // A direct caller can copy every prepared/package tuple string but cannot
    // substitute for source-owned external package/runtime validation.
    await expect(runtime.cli.runAgentIdentityCli(base)).rejects.toThrow(/package[- ]manifest|source-owned|source-authority|package authority/u);
    expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker))).toBe(false);

    const nonFixtureOverride = structuredClone(base);
    if (nonFixtureOverride.command !== 'apply') throw new Error('unexpected command');
    nonFixtureOverride.fixtureTestOnly = false;
    await expect(runtime.cli.runAgentIdentityCli(nonFixtureOverride, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
      beforeProductionGuardForTest: () => { throw new Error('must remain unreachable'); },
    })).rejects.toThrow('internal test authority rejects non-fixture production apply');
    expect(existsSync(join(
      fixture.runDir,
      runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocation,
    ))).toBe(false);

    // Once execution is restricted to disposable module-level tests, copied
    // or substituted production tuples cannot reopen a non-fixture route.
    const wrongCommit = structuredClone(nonFixtureOverride);
    wrongCommit.approvedPackageCommit = 'e'.repeat(40);
    const wrongManifest = structuredClone(nonFixtureOverride);
    wrongManifest.approvedPackageManifestSha256 = 'f'.repeat(64);
    const wrongTag = structuredClone(nonFixtureOverride);
    wrongTag.approvedPackageManifestSha256 = sha256ExactFile(wrongTag.packageManifest!);
    wrongTag.packageTrustTag = 'cp060-wrong-authority-tag';
    const wrongRuntime = structuredClone(nonFixtureOverride);
    wrongRuntime.approvedPackageManifestSha256 = sha256ExactFile(wrongRuntime.packageManifest!);
    wrongRuntime.packageTrustTag = 'cp060-prepared-authority-485c3884-r2';
    wrongRuntime.approvedRuntimeManifestSha256 = 'f'.repeat(64);
    const wrongBun = structuredClone(nonFixtureOverride);
    wrongBun.approvedBunExecutableSha256 = 'f'.repeat(64);
    const wrongGit = structuredClone(nonFixtureOverride);
    wrongGit.approvedGitExecutableSha256 = 'f'.repeat(64);
    for (const substitutedProductionCommand of [
      wrongCommit,
      wrongManifest,
      wrongTag,
      wrongRuntime,
      wrongBun,
      wrongGit,
    ]) {
      await expect(runtime.cli.runAgentIdentityCli(substitutedProductionCommand))
        .rejects.toThrow('internal test authority rejects non-fixture production apply');
    }

    const reviewPath = join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.preparedReview);
    const reviewBytes = readFileSync(reviewPath);
    const substituted = JSON.parse(reviewBytes.toString('utf8')) as Record<string, unknown>;
    substituted.reviewed_at = '2026-07-13T12:01:00-06:00';
    const substitutedReviewBytes = runtime.migration.serializeDeterministicJson(substituted);
    writeFileSync(reviewPath, substitutedReviewBytes);
    const reviewSidecarPath = join(
      fixture.runDir,
      runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.preparedReviewSidecar,
    );
    writeFileSync(reviewSidecarPath, `${runtime.migration.sha256ExactBytes(substitutedReviewBytes)}\n`);
    await expect(runtime.cli.runAgentIdentityCli(base, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow(/approved digest|sidecar/u);
    writeFileSync(reviewPath, reviewBytes);
    writeFileSync(reviewSidecarPath, `${review.sha256}\n`);

    expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker))).toBe(false);
    expect(readdirSync(join(fixture.runDir, 'results', 'structured'))).toHaveLength(0);
    for (const project of fixture.projects) {
      const db = new Database(project.dbPath, { readonly: true });
      try {
        expect(db.query<{ cnt: number }, []>(
          "SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id='principal-partner' COLLATE BINARY",
        ).get()!.cnt).toBe(APPROVED_STRUCTURED_SOURCE_COUNTS[project.name]);
      } finally { db.close(); }
    }
  }, 60_000);

  test('production requires attached non-redirected TTY stdin and stdout before authorization or live reads', async () => {
    for (const terminal of [
      { stdinAttached: false, stdoutAttached: false },
      { stdinIsTty: false, stdoutIsTty: false, stdinIsCharacterDevice: false, stdoutIsCharacterDevice: false },
    ]) {
      const fixture = await createFixture();
      const runtime = await createCleanCommittedRuntime(fixture);
      const preparedResult = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
        documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
        externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
      });
      const planSha = String((preparedResult.details as { plan_sha256: string }).plan_sha256);
      const review = writePreparedReviewForRuntime(fixture, runtime);
      const command = productionArgsForRuntime(fixture, runtime, planSha, review.sha256);
      const events: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
      await expect(runProductionFixture(runtime, command, {
        externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
      }, { terminal, events })).rejects.toThrow(/attached, non-redirected interactive TTY.*not cryptographic personhood/u);
      expect(events).toEqual(['invocation-created']);
      expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocation))).toBe(true);
      expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization))).toBe(false);
      expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate))).toBe(false);
      expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker))).toBe(false);
    }
  }, 120_000);

  test('wrong, old, and replayed one-time challenge responses fail closed without authorization or live reads', async () => {
    const first = await createFixture();
    const firstRuntime = await createCleanCommittedRuntime(first);
    const firstPrepared = await firstRuntime.cli.runAgentIdentityCli(prepareArgs(first), {
      documentaryDeployedConfigRootForPrepare: first.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const firstPlanSha = String((firstPrepared.details as { plan_sha256: string }).plan_sha256);
    const firstReview = writePreparedReviewForRuntime(first, firstRuntime);
    const firstCommand = productionArgsForRuntime(first, firstRuntime, firstPlanSha, firstReview.sha256);
    const firstPrompts: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060ProductionChallengePrompt> = [];
    const firstEvents: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
    await expect(runProductionFixture(firstRuntime, firstCommand, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    }, { respond: () => 'wrong response', prompts: firstPrompts, events: firstEvents }))
      .rejects.toThrow(/did not exactly match.*no authorization or live database\/path read.*not cryptographic personhood/u);
    expect(firstPrompts).toHaveLength(1);
    expect(firstEvents).toEqual([
      'invocation-created', 'tty-validated', 'challenge-displayed', 'response-read',
    ]);
    for (const artifact of [
      firstRuntime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization,
      firstRuntime.production.CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate,
      firstRuntime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker,
    ]) expect(existsSync(join(first.runDir, artifact))).toBe(false);

    // The invocation marker consumes the run. Even replaying the exact prior
    // response cannot retry the challenge or reach a live read.
    const replayEvents: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
    await expect(runProductionFixture(firstRuntime, firstCommand, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    }, { respond: () => firstPrompts[0]!.expectedResponse, events: replayEvents }))
      .rejects.toThrow(/one-shot artifact|operator-production-invocation/u);
    expect(replayEvents).toHaveLength(0);

    // An exact response to an old invocation is not valid for a fresh random
    // challenge, even though the response format and operator phrase are valid.
    const second = await createFixture();
    const secondRuntime = await createCleanCommittedRuntime(second);
    const secondPrepared = await secondRuntime.cli.runAgentIdentityCli(prepareArgs(second), {
      documentaryDeployedConfigRootForPrepare: second.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const secondPlanSha = String((secondPrepared.details as { plan_sha256: string }).plan_sha256);
    const secondReview = writePreparedReviewForRuntime(second, secondRuntime);
    const secondCommand = productionArgsForRuntime(second, secondRuntime, secondPlanSha, secondReview.sha256);
    const secondPrompts: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060ProductionChallengePrompt> = [];
    const secondEvents: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
    await expect(runProductionFixture(secondRuntime, secondCommand, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    }, {
      respond: () => firstPrompts[0]!.expectedResponse,
      prompts: secondPrompts,
      events: secondEvents,
    })).rejects.toThrow('did not exactly match');
    expect(secondPrompts).toHaveLength(1);
    expect(secondPrompts[0]!.challenge).not.toBe(firstPrompts[0]!.challenge);
    expect(secondEvents).not.toContain('authorization-created');
    expect(secondEvents).not.toContain('post-approval-live-prestate-validated');
    expect(existsSync(join(second.runDir, secondRuntime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization))).toBe(false);
    expect(existsSync(join(second.runDir, secondRuntime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker))).toBe(false);

    const unreadable = await createFixture();
    const unreadableRuntime = await createCleanCommittedRuntime(unreadable);
    const unreadablePrepared = await unreadableRuntime.cli.runAgentIdentityCli(prepareArgs(unreadable), {
      documentaryDeployedConfigRootForPrepare: unreadable.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const unreadablePlanSha = String((unreadablePrepared.details as { plan_sha256: string }).plan_sha256);
    const unreadableReview = writePreparedReviewForRuntime(unreadable, unreadableRuntime);
    const unreadableCommand = productionArgsForRuntime(
      unreadable,
      unreadableRuntime,
      unreadablePlanSha,
      unreadableReview.sha256,
    );
    const unreadableEvents: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
    await expect(runProductionFixture(unreadableRuntime, unreadableCommand, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    }, {
      respond: () => { throw new Error('simulated terminal read failure'); },
      events: unreadableEvents,
    })).rejects.toThrow(/could not be read.*no authorization or live database\/path read.*not cryptographic personhood/u);
    expect(unreadableEvents).toEqual(['invocation-created', 'tty-validated', 'challenge-displayed']);
    expect(existsSync(join(
      unreadable.runDir,
      unreadableRuntime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization,
    ))).toBe(false);
  }, 180_000);

  test('production live-prestate rejects ambient post-prepare database drift before the first structured write', async () => {
    const fixture = await createFixture();
    const runtime = await createCleanCommittedRuntime(fixture);
    const preparedResult = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const planSha = String((preparedResult.details as { plan_sha256: string }).plan_sha256);
    const review = writePreparedReviewForRuntime(fixture, runtime);
    const drifted = fixture.projects[0]!;
    const db = new Database(drifted.dbPath, { readwrite: true });
    try {
      db.query("INSERT INTO project_meta (key,value) VALUES ('cp060_ambient_drift','1')").run();
    } finally { db.close(); }
    const command = productionArgsForRuntime(fixture, runtime, planSha, review.sha256);
    const events: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
    await expect(runProductionFixture(runtime, command, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    }, { events })).rejects.toThrow('fresh live prestate differs');
    expect(readdirSync(join(fixture.runDir, 'results', 'structured'))).toHaveLength(0);
    expect(events).toContain('authorization-created');
    expect(events).toContain('post-approval-authority-validated');
    expect(events).not.toContain('post-approval-live-prestate-validated');
    expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization))).toBe(true);
    expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker))).toBe(false);
    expect(existsSync(join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate))).toBe(false);
    for (const project of fixture.projects) {
      const check = new Database(project.dbPath, { readonly: true });
      try {
        expect(check.query<{ cnt: number }, []>(
          "SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id='principal-partner' COLLATE BINARY",
        ).get()!.cnt).toBe(APPROVED_STRUCTURED_SOURCE_COUNTS[project.name]);
      } finally { check.close(); }
    }
  }, 60_000);

  test('one production command enforces exact plan order, all guards, fresh semantic execution, and immutable Full/stage evidence', async () => {
    const fixture = await createFixture();
    authorizeBootstrapDecision(fixture);
    writeDocumentContractFixture(fixture);
    const runtime = await createCleanCommittedRuntime(fixture);
    const preparedResult = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const planSha = String((preparedResult.details as { plan_sha256: string }).plan_sha256);
    const review = writePreparedReviewForRuntime(fixture, runtime);
    const command = productionArgsForRuntime(fixture, runtime, planSha, review.sha256);
    const guards: string[] = [];
    const events: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060FixtureProductionEvent> = [];
    const prompts: Array<import('../../src/cli/internal/agent-identity-production-console.js').Cp060ProductionChallengePrompt> = [];
    const result = await runProductionFixture(runtime, command, {
      beforeProductionGuardForTest: action => { guards.push(action); },
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    }, { events, prompts });
    expect(result.status).toBe('PASS');
    expect((result.details as { stage: string }).stage).toBe('production');

    const plan = runtime.migration.parseStructuredPlan(readFileSync(join(fixture.runDir, 'plan.json'))).value;
    const projectOrder = plan.projects.map(project => project.project_name as ProjectName);
    expect(guards.filter(action => action.startsWith('structured:')))
      .toEqual(projectOrder.map(project => `structured:${project}`));
    const packet = runtime.migration.parseSemanticExecutionInput(
      readFileSync(join(fixture.runDir, 'semantic-execution-input.json')),
    ).value;
    expect(guards.filter(action => action.startsWith('semantic:')))
      .toEqual(packet.ordered_actions.map(action => `semantic:${action.action_id}`));
    expect(guards.filter(action => action === 'semantic-start')).toHaveLength(1);
    expect(guards).toContain('structured-verify');
    expect(guards).toContain('semantic-verify');
    expect(guards).toContain('full');
    expect(guards).toContain('write-full-evidence');
    expect(guards).toContain('write-production-stage');

    expect(events.slice(0, 9)).toEqual([
      'invocation-created',
      'tty-validated',
      'challenge-displayed',
      'response-read',
      'authorization-created',
      'post-approval-authority-validated',
      'post-approval-live-prestate-validated',
      'live-prestate-created',
      'production-attempt-created',
    ]);
    expect(events.slice(9)).toEqual(guards.map(action => `guard:${action}` as const));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.expectedResponse).toBe(`AUTHORIZE CP-060 PRODUCTION ${prompts[0]!.challenge}`);
    expect(prompts[0]!.challenge).toMatch(/^CP060-[0-9a-f]{64}-[0-9a-f]{64}$/u);

    const invocation = runtime.production.readCp060CanonicalArtifactWithSidecar({
      path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocation),
      sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionInvocationSidecar),
      schema: runtime.production.OperatorProductionInvocationSchema,
      label: 'operator-production-invocation.json',
    });
    const authorization = runtime.production.readCp060CanonicalArtifactWithSidecar({
      path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization),
      sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorizationSidecar),
      schema: runtime.production.OperatorProductionAuthorizationSchema,
      label: 'operator-production-authorization.json',
    });
    expect(authorization.value.execution_id).toBe(invocation.value.execution_id);
    expect(authorization.value.operator_invocation_sha256).toBe(invocation.sha256);
    expect(authorization.value.structured_plan_sha256).toBe(planSha);
    expect(authorization.value.semantic_plan_sha256).toBe(fixture.semanticPlanSha256);
    expect(authorization.value.prepared_review_sha256).toBe(review.sha256);
    expect(authorization.value.challenge_evidence.challenge_sha256)
      .toBe(runtime.migration.sha256ExactBytes(new TextEncoder().encode(prompts[0]!.challenge)));
    expect(authorization.value.challenge_evidence.exact_response_sha256)
      .toBe(runtime.migration.sha256ExactBytes(new TextEncoder().encode(prompts[0]!.expectedResponse)));
    expect(authorization.value.challenge_evidence.binding_sha256).toBe(
      runtime.production.cp060ProductionChallengeBindingSha256({
        executionId: invocation.value.execution_id,
        runDir: fixture.runDir,
        structuredPlanSha256: planSha,
        semanticPlanSha256: fixture.semanticPlanSha256,
        preparedReviewSha256: review.sha256,
        operatorInvocationSha256: invocation.sha256,
        packageAuthority: TEST_PACKAGE_AUTHORITY,
        nonceSha256: authorization.value.challenge_evidence.nonce_sha256,
      }),
    );
    const authorizationText = Buffer.from(authorization.bytes).toString('utf8');
    expect(authorizationText).not.toContain(prompts[0]!.challenge);
    expect(authorizationText).not.toContain(prompts[0]!.expectedResponse);
    expect(authorization.value.operator_presence_limit).toContain('not cryptographic personhood');

    const marker = runtime.production.readCp060CanonicalArtifactWithSidecar({
      path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarker),
      sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.attemptMarkerSidecar),
      schema: runtime.production.ProductionAttemptMarkerSchema,
      label: 'production-attempt.json',
    });
    expect(marker.value.status).toBe('STARTED');
    const live = runtime.production.readCp060CanonicalArtifactWithSidecar({
      path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.livePrestate),
      sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.livePrestateSidecar),
      schema: runtime.production.LivePrestateEvidenceSchema,
      label: 'live-prestate.json',
    });
    expect(live.value.projects.map(project => project.project_name)).toEqual(projectOrder);
    expect(live.value.projects.every(project => project.identity_state === 'PENDING')).toBe(true);
    const full = runtime.production.readCp060CanonicalArtifactWithSidecar({
      path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.fullEvidence),
      sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.fullEvidenceSidecar),
      schema: runtime.production.ProductionFullEvidenceSchema,
      label: 'production-full.json',
    });
    expect(full.value.status).toBe('PASS');
    const stage = runtime.production.readCp060CanonicalArtifactWithSidecar({
      path: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.productionStage),
      sidecarPath: join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.productionStageSidecar),
      schema: runtime.production.ProductionStageEvidenceSchema,
      label: 'production-stage.json',
    });
    expect(stage.value.project_order).toEqual(projectOrder);
    expect(stage.value.structured_results.map(item => item.project_name)).toEqual(projectOrder);
    expect(stage.value.full_verification_sha256).toBe(full.sha256);
    expect(stage.value.production_attempt_sha256).toBe(marker.sha256);
    expect(stage.value.live_prestate_sha256).toBe(live.sha256);
    expect(marker.value.live_prestate_sha256).toBe(live.sha256);
    expect(marker.value.operator_invocation_sha256).toBe(invocation.sha256);
    expect(live.value.operator_invocation_sha256).toBe(invocation.sha256);
    expect(full.value.operator_invocation_sha256).toBe(invocation.sha256);
    expect(stage.value.operator_invocation_sha256).toBe(invocation.sha256);
    const attempts = runtime.migration.readCp060AttemptEvidenceDirectory({
      directory: join(fixture.runDir, 'results', 'semantic'),
    }).attempts;
    expect(attempts).toHaveLength(32);
    expect(attempts.every(attempt => attempt.artifact_status === 'SUCCESS')).toBe(true);
    expect(attempts.every(attempt => attempt.action_result?.terminal_outcome !== 'RECOVERED_COMMIT')).toBe(true);
    expect(readdirSync(join(fixture.runDir, 'rollback-results'))).toHaveLength(0);

    await expect(runtime.cli.runAgentIdentityCli(command, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow(/one-shot artifact|empty structured result directory/u);
  }, 300_000);

  test('source-created authorization deletion and tamper are caught before the first live action', async () => {
    for (const substitution of ['authorization-delete', 'authorization-tamper'] as const) {
      const fixture = await createFixture();
      const runtime = await createCleanCommittedRuntime(fixture);
      const preparedResult = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
        documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
        externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
      });
      const planSha = String((preparedResult.details as { plan_sha256: string }).plan_sha256);
      const review = writePreparedReviewForRuntime(fixture, runtime);
      const command = productionArgsForRuntime(fixture, runtime, planSha, review.sha256);
      let substituted = false;
      await expect(runProductionFixture(runtime, command, {
        externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
        beforeProductionGuardForTest: action => {
          if (substituted || !action.startsWith('structured:')) return;
          substituted = true;
          const authorizationPath = join(
            fixture.runDir,
            runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization,
          );
          if (substitution === 'authorization-delete') {
            rmSync(authorizationPath);
          } else {
            const value = JSON.parse(readFileSync(authorizationPath, 'utf8')) as Record<string, unknown>;
            value.authorized_at_cst = '2026-07-13T12:02:00-06:00';
            const bytes = runtime.migration.serializeDeterministicJson(value);
            writeFileSync(authorizationPath, bytes);
            writeFileSync(
              join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorizationSidecar),
              `${runtime.migration.sha256ExactBytes(bytes)}\n`,
            );
          }
        },
      })).rejects.toThrow(/authorization|approved digest|existing regular/u);
      expect(substituted).toBe(true);
      expect(readdirSync(join(fixture.runDir, 'results', 'structured'))).toHaveLength(0);
      for (const project of fixture.projects) {
        const db = new Database(project.dbPath, { readonly: true });
        try {
          expect(db.query<{ cnt: number }, []>(
            "SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id='principal-partner' COLLATE BINARY",
          ).get()!.cnt).toBe(APPROVED_STRUCTURED_SOURCE_COUNTS[project.name]);
        } finally { db.close(); }
      }
    }
  }, 120_000);

  test('production fail-stop detects authorization tamper before the next plan-ordered action and never rolls back, resumes, or reaches semantic', async () => {
    const fixture = await createFixture();
    const runtime = await createCleanCommittedRuntime(fixture);
    const preparedResult = await runtime.cli.runAgentIdentityCli(prepareArgs(fixture), {
      documentaryDeployedConfigRootForPrepare: fixture.deployedConfigRoot,
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    });
    const planSha = String((preparedResult.details as { plan_sha256: string }).plan_sha256);
    const review = writePreparedReviewForRuntime(fixture, runtime);
    const command = productionArgsForRuntime(fixture, runtime, planSha, review.sha256);
    const plan = runtime.migration.parseStructuredPlan(readFileSync(join(fixture.runDir, 'plan.json'))).value;
    const order = plan.projects.map(project => project.project_name as ProjectName);
    const seen: string[] = [];
    await expect(runProductionFixture(runtime, command, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
      beforeProductionGuardForTest: action => {
        seen.push(action);
        if (action !== `structured:${order[1]}`) return;
        const authorizationPath = join(
          fixture.runDir,
          runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorization,
        );
        const authorization = JSON.parse(readFileSync(authorizationPath, 'utf8')) as Record<string, unknown>;
        authorization.authorized_at_cst = '2026-07-13T12:03:00-06:00';
        const bytes = runtime.migration.serializeDeterministicJson(authorization);
        writeFileSync(authorizationPath, bytes);
        writeFileSync(
          join(fixture.runDir, runtime.production.CP060_PRODUCTION_ARTIFACT_PATHS.operatorProductionAuthorizationSidecar),
          `${runtime.migration.sha256ExactBytes(bytes)}\n`,
        );
      },
    })).rejects.toThrow(/approved digest|sidecar/u);
    expect(seen).toEqual([`structured:${order[0]}`, `structured:${order[1]}`]);
    expect(readdirSync(join(fixture.runDir, 'results', 'structured'))).toHaveLength(1);
    expect(readdirSync(join(fixture.runDir, 'results', 'semantic'))).toHaveLength(0);
    expect(readdirSync(join(fixture.runDir, 'rollback-results'))).toHaveLength(0);
    for (let index = 0; index < order.length; index++) {
      const project = fixture.projects.find(item => item.name === order[index])!;
      const db = new Database(project.dbPath, { readonly: true });
      try {
        const sourceCount = db.query<{ cnt: number }, []>(
          "SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id='principal-partner' COLLATE BINARY",
        ).get()!.cnt;
        expect(sourceCount).toBe(index === 0 ? 0 : APPROVED_STRUCTURED_SOURCE_COUNTS[project.name]);
      } finally { db.close(); }
    }
    await expect(runtime.cli.runAgentIdentityCli(command, {
      externalAuthorityForTest: TEST_EXTERNAL_AUTHORITY,
    })).rejects.toThrow();
  }, 90_000);

  test('semantic compiler rejects core-unproducible nullable titles and metadata', async () => {
    const fixture = await createFixture();
    const nullableTitle = structuredClone(fixture.semanticPlan) as unknown as Record<string, unknown>;
    const titleAction = (nullableTitle.actions as Array<Record<string, unknown>>).find(action => action.disposition === 'SUPERSEDE')!;
    (titleAction.approved_successor as Record<string, unknown>).title = null;
    expect(() => finalizeSemanticPlan(nullableTitle as unknown as SemanticPlan)).toThrow();

    const badMetadata = structuredClone(fixture.semanticPlan);
    const metadataAction = badMetadata.actions.find(action => action.disposition === 'SUPERSEDE')!;
    if (metadataAction.disposition !== 'SUPERSEDE') throw new Error('expected supersede');
    metadataAction.approved_successor.metadata_json = '{"synthetic":true}';
    metadataAction.follow_up.metadata_json = '{"synthetic":true}';
    expect(() => finalizeSemanticPlan(badMetadata)).toThrow('metadata');
  });

  test('strict close always attempts close(true) and aggregates prior lifecycle failures', async () => {
    let closeCalls = 0;
    const db = {
      inTransaction: true,
      clearQueryCache(): void { throw new Error('cache-failure'); },
      close(force: boolean): void {
        closeCalls += 1;
        expect(force).toBe(true);
        throw new Error('close-failure');
      },
    } as unknown as Database;
    await expect(closeCp060SemanticConnectionStrict({
      db,
      path: join(TEST_PARENT, 'strict-close-fixture.db'),
      kind: 'project',
      vecRequired: false,
      vecLoaded: false,
      busyTimeoutMs: 0,
    })).rejects.toThrow(/connection remained in a transaction; query-cache clear failed: cache-failure;.*close\(true\) failed: close-failure/u);
    expect(closeCalls).toBe(1);
  });

  test('strict CLI rejects old document-evidence and executor fallback surfaces', async () => {
    const fixture = await createFixture();
    const digest = 'a'.repeat(64);
    expect(() => parseAgentIdentityCliArgs([
      'apply', '--plan', 'p', '--approve-plan-sha256', digest, '--stage', 'semantic',
      '--semantic-plan', fixture.semanticPlanPath, '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
      '--project', 'state-model', '--live',
    ])).toThrow('rejects --project');
    expect(() => parseAgentIdentityCliArgs([
      'verify', '--plan', 'p', '--approve-plan-sha256', digest, '--stage', 'full',
      '--semantic-plan', fixture.semanticPlanPath, '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
      '--document-evidence', 'forged.json',
    ])).toThrow('Unknown flag');
    const source = readFileSync(resolve(import.meta.dir, '../../src/migration/agent-identity.ts'), 'utf8');
    const cli = readFileSync(resolve(import.meta.dir, '../../src/cli/agent-identity-migration.ts'), 'utf8');
    expect(source).not.toContain('FullStageDocumentEvidence');
    expect(source).not.toContain('executor_authority');
    expect(source).not.toContain('TODO(CP-061');
    expect(cli).not.toContain('document-evidence.json');
    expect(cli).not.toContain('priorSemanticPassArtifactSchema');
  });
});
