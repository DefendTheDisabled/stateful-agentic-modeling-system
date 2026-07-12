/**
 * CP-060 Phase 2C/3 CLI, rehearsal, and semantic-contract integration tests.
 * Every database and path is disposable and created under this test directory.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openFederation } from '../../src/core/federation.js';
import { applySchema } from '../../src/core/schema.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import type { SessionContext } from '../../src/types.js';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_SOURCE,
  AGENT_IDENTITY_TARGET,
  APPROVED_SEMANTIC_ACTIVE_PROFILE_SUFFIXES,
  APPROVED_SEMANTIC_INVALIDATED_OPENCODE_SUFFIXES,
  APPROVED_SEMANTIC_SESSION_PERFORMANCE_SUFFIXES,
  finalizeSemanticPlan,
  inspectSupersedeRecovery,
  parseSemanticPlan,
  preflightSemanticPlanDatabases,
  serializeDeterministicJson,
  serializeSemanticResults,
  sha256ExactBytes,
  validateSemanticPlanAgainstTargets,
  verifyFullStageDocumentEvidence,
  verifyFullStructuredProject,
  verifySemanticDatabase,
  type FullStageDocumentEvidence,
  type SemanticAction,
  type SemanticActionResult,
  type SemanticEntryExpectation,
  type SemanticEntryTemplate,
  type SemanticPlan,
  type SemanticResults,
  type TargetsManifest,
} from '../../src/migration/agent-identity.js';
import {
  closeExactSnapshotConnection,
  inspectOpenDatabaseForExactSnapshot,
  openExistingDatabaseForExactSnapshot,
  openExistingDatabaseReadOnlyForVerification,
} from '../../src/migration/exact-snapshot.js';
import {
  parseAgentIdentityCliArgs,
  runAgentIdentityCli,
} from '../../src/cli/agent-identity-migration.js';

const TEST_PARENT = resolve(import.meta.dir);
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
const EXECUTOR_SESSION_ID = 'fixture-state-manager-session';

setDefaultTimeout(60_000);

function stateManagerSessionContext(projectPath: string): SessionContext {
  return {
    session_id: EXECUTOR_SESSION_ID,
    project_path: projectPath,
    session_index: 100,
    session_injected: true,
    agent_name: 'state-manager',
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-07-11T12:00:00Z',
    recent_term_windows: new Map(),
    recentTurns: [],
    lastMessageFingerprint: null,
    last_critical_check_at: null,
    message_count: 0,
  };
}

interface ProjectFixture {
  name: ProjectName;
  root: string;
  dbPath: string;
  uuid: string;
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
}

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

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
  subjectId?: string;
  tags?: string[];
  priority?: 'ALWAYS_LOADED' | 'SEARCH_AVAILABLE' | 'ARCHIVE';
  foundational?: boolean;
  metadataJson?: string | null;
  supersedesId?: number | null;
  actorId?: string;
  executorSessionId?: string | null;
  directorSessionId?: string | null;
}): SemanticEntryExpectation {
  const hash = computeContentHash(input.content);
  input.db.query(
    `INSERT INTO state_entries (
       entry_id, type, section, title, content, content_hash,
       executor_session_id, director_session_id, actor_type, actor_id,
       epistemic_status, foundational, confidence,
       injection_priority, subject_type, subject_id, tags, metadata,
       supersedes_id, embedding_status
      ) VALUES (?, 'agent_state', ?, ?, ?, ?, ?, ?, 'agent', ?,
       'verified', ?, 0.8, ?, 'agent', ?, ?, ?, ?, 'pending')`,
  ).run(
    input.entryId,
    input.section,
    `Title ${input.entryId}`,
    input.content,
    hash,
    input.executorSessionId ?? null,
    input.directorSessionId ?? null,
    input.actorId ?? 'principal-partner',
    input.foundational ? 1 : 0,
    input.priority ?? 'SEARCH_AVAILABLE',
    input.subjectId ?? AGENT_IDENTITY_SOURCE,
    JSON.stringify(input.tags ?? [AGENT_IDENTITY_SOURCE]),
    input.metadataJson ?? '{}',
    input.supersedesId ?? null,
  );
  return {
    entry_id: input.entryId,
    version: 1,
    type: 'agent_state',
    section: input.section,
    title: `Title ${input.entryId}`,
    content: input.content,
    content_hash: hash,
    normalized_content_hash: hash,
    invalid_at: null,
    epistemic_status: 'verified',
    subject_type: 'agent',
    subject_id: input.subjectId ?? AGENT_IDENTITY_SOURCE,
    tags: input.tags ?? [AGENT_IDENTITY_SOURCE],
    confidence: 0.8,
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

function createProject(root: string, name: ProjectName, index: number): ProjectFixture {
  const projectRoot = join(root, 'projects', name);
  const stateDir = join(projectRoot, '.state');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'sams.db');
  const uuid = `${String(index + 1).padStart(8, '0')}-2222-4222-8222-${String(index + 1).padStart(12, '0')}`;
  const db = new Database(dbPath, { create: true });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    applySchema(db);
    stampSchemaVersion(db);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('project_uuid', uuid);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('project_name', name);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('entry_sequence', String(PROJECT_ENTRY_SEQUENCE[name]));
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('backup_change_counter', '0');
    for (let index = 1; index <= 4; index++) {
      db.query('INSERT INTO sessions (id, started_at, primary_agent) VALUES (?, ?, ?)')
        .run(`session-${name}-${index}`, `2026-07-${String(index).padStart(2, '0')}T00:00:00Z`, AGENT_IDENTITY_SOURCE);
    }
    db.query(
      `INSERT INTO session_agents
         (session_id, agent_id, agent_role, task_type, task_description,
          quality_rating, notes, created_at)
       VALUES
         (?, ?, 'principal-partner', 'implementation', 'Implement', 'high', 'source-1', '2026-07-01T00:00:00Z'),
         (?, ?, 'principal-partner', 'review', 'Review', 'excellent', 'source-2', '2026-07-02T00:00:00Z'),
         (?, 'associate-gpt', 'associate', 'review', 'Other', 'good', 'unrelated', '2026-07-03T00:00:00Z')`,
    ).run(`session-${name}-1`, AGENT_IDENTITY_SOURCE, `session-${name}-2`, AGENT_IDENTITY_SOURCE, `session-${name}-3`);
    if (name === 'context-management') {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'principal-partner-fresh', 'principal-partner', 'review',
           'Fresh', 'good', 'protected', '2026-07-04T00:00:00Z')`,
      ).run(`session-${name}-4`);
    }
  } finally {
    db.close();
  }
  return { name, root: projectRoot, dbPath, uuid };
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
    director_session_id: DIRECTOR_SESSION_ID,
    supersedes_entry_id: input.supersedesEntryId,
  };
}

function buildSemanticPlan(projects: ProjectFixture[]): SemanticPlan {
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
        const before = insertStateEntry({
          db,
          entryId,
          content: `Session Performance evidence ${ordinal}`,
          section: 'Session Performance',
          tags: [AGENT_IDENTITY_SOURCE, `evidence:${ordinal}`],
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
            subject_id: AGENT_IDENTITY_TARGET,
            tags: [AGENT_IDENTITY_TARGET, `evidence:${ordinal}`],
          },
          history_min_rows: 2,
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
        history_min_rows: 3,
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
      };
    } finally { db.close(); }
  });

  return {
    format_version: 1,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    director_attribution: {
      on_behalf_of_session_id: DIRECTOR_SESSION_ID,
      on_behalf_of_actor_type: 'principal-partner',
      on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
    },
    executor_authority: {
      executor_agent_id: 'state-manager',
      expected_audit_actor_type: 'agent',
      expected_audit_actor_id: DIRECTOR_ACTOR_ID,
      expected_audit_session_id: DIRECTOR_SESSION_ID,
      expected_reason_prefix: 'fixture',
    },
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

async function createFixture(): Promise<CliFixture> {
  const root = mkdtempSync(join(TEST_PARENT, '.agent-identity-cli-'));
  roots.push(root);
  const projects = PROJECT_NAMES.map((name, index) => createProject(root, name, index));
  const federationRoot = join(root, 'federation-root');
  const federation = openFederation(federationRoot);
  const federationPath = join(federationRoot, '.sams', 'federation.db');
  try {
    federation.query('INSERT INTO schema_migrations (version, name) VALUES (1, ?)').run('fixture');
  } finally {
    federation.close();
  }
  const targets: TargetsManifest = {
    format_version: 2,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    federation_db_path: federationPath,
    representative_rehearsal_project: 'context-management',
    projects: projects.map(project => {
      const protectedIds: Record<string, number> = project.name === 'context-management'
        ? { 'principal-partner-fresh': 1 }
        : {};
      return {
        project_name: project.name,
        project_root: project.root,
        db_path: project.dbPath,
        project_uuid: project.uuid,
        expected_schema_version: 10,
        expected_source_count: 2,
        expected_preexisting_target_count: 0,
        protected_exact_agent_ids: protectedIds,
        must_be_absent_agent_ids: { 'partner-gpt': 0 },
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
  const semanticPlan = buildSemanticPlan(projects);
  const semanticArtifact = finalizeSemanticPlan(semanticPlan);
  const semanticPlanPath = join(root, 'approved-semantic-plan.json');
  writeFileSync(semanticPlanPath, semanticArtifact.bytes);
  writeFileSync(join(root, 'approved-semantic-plan.md'), semanticArtifact.markdownBytes);
  return {
    root,
    projects,
    federationPath,
    targetsPath,
    semanticPlanPath,
    semanticPlan: semanticArtifact.plan,
    semanticPlanSha256: semanticArtifact.sha256,
    runDir: join(root, 'run'),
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
  ]);
}

async function prepareFixture(fixture: CliFixture): Promise<string> {
  const result = await runAgentIdentityCli(prepareArgs(fixture));
  expect(result.status).toBe('PASS');
  return String((result.details as { plan_sha256: string }).plan_sha256);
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
  return {
    historyIds: [
      insertHistoryEvidence({
        db,
        entryId: action.expected_before.entry_id,
        sequence: 1,
        field: 'tags',
        oldValue: JSON.stringify(action.expected_before.tags),
        newValue: JSON.stringify(action.expected_after.tags),
        reason: action.reason,
      }),
      insertHistoryEvidence({
        db,
        entryId: action.expected_before.entry_id,
        sequence: 2,
        field: 'subject_id',
        oldValue: action.expected_before.subject_id,
        newValue: action.expected_after.subject_id,
        reason: action.reason,
      }),
    ],
    auditIds: [insertAuditEvidence({
      db,
      entryId: action.expected_before.entry_id,
      action: 'UPDATE',
      reason: 'Updated fields: tags, subject_id',
    })],
  };
}

function supersedeEvidenceRows(
  db: Database,
  action: Extract<SemanticAction, { disposition: 'SUPERSEDE' }>,
  successorEntryId: string,
): { historyIds: number[]; auditIds: number[] } {
  return {
    historyIds: [
      insertHistoryEvidence({
        db,
        entryId: action.expected_before.entry_id,
        sequence: 1,
        field: 'epistemic_status',
        oldValue: action.expected_before.epistemic_status,
        newValue: 'superseded',
        reason: action.reason,
      }),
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
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'UPDATE',
          status: 'COMPLETE',
          tool_action: 'sams_update',
          before: action.expected_before,
          after: action.expected_after,
          history_ids: evidence.historyIds,
          audit_ids: evidence.auditIds,
        });
      } else if (action.disposition === 'SUPERSEDE') {
        const predecessorId = Number(db.query<{ id: number }, [string]>(
          'SELECT id FROM state_entries WHERE entry_id = ?',
        ).get(action.expected_before.entry_id)!.id);
        db.query(
          `UPDATE state_entries
              SET invalid_at = '2026-07-11T18:00:00Z', epistemic_status = 'superseded',
                  injection_priority = 'ARCHIVE', confidence = 0.4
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
          executorSessionId: EXECUTOR_SESSION_ID,
          directorSessionId: action.approved_successor.director_session_id,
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
          .run(fixture.semanticPlan.executor_authority.expected_audit_session_id, lineage.id);
        const evidence = supersedeEvidenceRows(db, action, successorId);
        const predecessorAfter: SemanticEntryExpectation = {
          ...action.expected_before,
          invalid_at: '2026-07-11T18:00:00Z',
          epistemic_status: 'superseded',
          injection_priority: 'ARCHIVE',
          confidence: action.approved_predecessor_after.confidence,
        };
        results.push({
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'SUPERSEDE',
          status: 'COMPLETE',
          tool_action: 'sams_supersede+sams_update',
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
          executorSessionId: EXECUTOR_SESSION_ID,
          directorSessionId: action.approved_entry.director_session_id,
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
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'BOOTSTRAP',
          status: 'COMPLETE',
          tool_action: 'sams_write',
          before: null,
          created_entry_id: action.candidate_key,
          after: exactAfter,
          history_ids: evidence.historyIds,
          audit_ids: evidence.auditIds,
        });
      } else if (action.disposition === 'NO_ACTION') {
        results.push({
          action_id: action.action_id,
          project_name: action.project_name,
          disposition: 'NO_ACTION',
          status: 'CONFIRMED',
          tool_action: 'none',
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
      };
    } finally {
      db.close();
    }
  });
  return {
    format_version: 1,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    semantic_plan_sha256: fixture.semanticPlanSha256,
    generated_at: '2026-07-11T18:30:00Z',
    executor_session_id: EXECUTOR_SESSION_ID,
    director_attribution: fixture.semanticPlan.director_attribution,
    barrier_after: barrierAfter,
    results,
  };
}

function writeFullStageDocumentEvidence(fixture: CliFixture): FullStageDocumentEvidence {
  const stateModelRoot = fixture.projects.find(project => project.name === 'state-model')!.root;
  const paths = {
    semantic_markdown: join(fixture.runDir, 'semantic-plan.md'),
    agent_state_current_guidance: join(stateModelRoot, 'agent-state.md'),
    project_state_current_summary: join(stateModelRoot, 'project-state.md'),
    sams_project_status: join(stateModelRoot, 'project-state.md'),
    installation_documentation: join(stateModelRoot, 'sams-opencode-config', 'installation.md'),
    initial_migration_documentation: join(stateModelRoot, 'sams-opencode-config', 'initial-migration.md'),
    canonical_specification: join(stateModelRoot, 'Artifacts_Agents', 'SPEC-SAMS.md'),
    specification_changelog: join(stateModelRoot, 'Artifacts_Agents', 'SPEC-SAMS-changelog.md'),
  } as const;
  for (const [key, path] of Object.entries(paths)) {
    if (key === 'semantic_markdown' || existsSync(path)) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `# Fixture ${key}\n`);
  }
  const evidence: FullStageDocumentEvidence = {
    format_version: 1,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    semantic_plan_sha256: fixture.semanticPlanSha256,
    evidence: Object.entries(paths).map(([key, path]) => ({
      key: key as keyof typeof paths,
      path,
      sha256: sha256ExactBytes(readFileSync(path)),
      status: 'PASS' as const,
    })),
  };
  writeFileSync(join(fixture.runDir, 'document-evidence.json'), serializeDeterministicJson(evidence));
  return evidence;
}

describe('CP-060 Phase 2C/3 CLI and semantic contracts', () => {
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
    // Recording the external approval decision does not mutate the proposed bytes.
    const externalApproval = { sha256: first.sha256, approvedBy: 'fixture-user' };
    expect(externalApproval.sha256).toBe(finalizeSemanticPlan(fixture.semanticPlan).sha256);

    const legacyUpdatePlan = structuredClone(fixture.semanticPlan);
    const legacyUpdate = legacyUpdatePlan.actions.find(action => action.disposition === 'UPDATE')!;
    if (legacyUpdate.disposition !== 'UPDATE') throw new Error('expected UPDATE');
    legacyUpdate.expected_before.subject_id = 'Principal-Partner';
    legacyUpdate.expected_before.tags = ['unrelated-tag'];
    legacyUpdate.expected_after.tags = ['unrelated-tag', AGENT_IDENTITY_TARGET];
    expect(() => finalizeSemanticPlan(legacyUpdatePlan)).not.toThrow();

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

  test('prepare creates five snapshots and runs the manifest-only full rehearsal lifecycle', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    expect(existsSync(join(fixture.runDir, 'snapshots', 'federation.db'))).toBe(true);
    for (const name of PROJECT_NAMES) {
      expect(existsSync(join(fixture.runDir, 'snapshots', `${name}.sams.db`))).toBe(true);
    }
    const report = JSON.parse(readFileSync(join(fixture.runDir, 'rehearsal', 'rehearsal-report.json'), 'utf8')) as {
      status: string;
      plan_sha256: string;
      protected_fresh_unchanged: boolean;
      lifecycle: string[];
    };
    expect(report.status).toBe('PASS');
    expect(report.plan_sha256).toBe(planSha);
    expect(report.protected_fresh_unchanged).toBe(true);
    expect(report.lifecycle).toEqual([
      'APPLIED', 'VERIFY_PASS', 'ALREADY_APPLIED', 'ROLLED_BACK',
      'ALREADY_ROLLED_BACK', 'APPLIED', 'VERIFY_PASS',
    ]);
  });

  test('prepare refuses stale run directories, wrong digest, and reviewed Markdown mismatch without snapshots', async () => {
    const stale = await createFixture();
    mkdirSync(stale.runDir);
    await expect(runAgentIdentityCli(prepareArgs(stale))).rejects.toThrow('absent run directory');

    const digest = await createFixture();
    const wrong = prepareArgs(digest);
    if (wrong.command !== 'prepare') throw new Error('unexpected command');
    wrong.approvedSemanticPlanSha256 = '0'.repeat(64);
    await expect(runAgentIdentityCli(wrong)).rejects.toThrow('approved digest');
    expect(existsSync(digest.runDir)).toBe(false);

    const markdown = await createFixture();
    writeFileSync(join(markdown.root, 'approved-semantic-plan.md'), '# altered\n');
    await expect(runAgentIdentityCli(prepareArgs(markdown))).rejects.toThrow('Markdown');
    expect(existsSync(markdown.runDir)).toBe(false);
  }, 20_000);

  test('apply/verify/rollback require plan-bound PASS rehearsal and preserve Fresh', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const planPath = join(fixture.runDir, 'plan.json');
    for (const project of PROJECT_NAMES) {
      const result = await runAgentIdentityCli(parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--project', project, '--live',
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
      '--project', 'state-model', '--live',
    ]));
    expect((rollback.details as { result: { outcome: string } }).result.outcome).toBe('ROLLED_BACK');
    const noOp = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'rollback', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--project', 'state-model', '--live',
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
      '--project', 'state-model', '--live',
    ]))).rejects.toThrow('approved digest');

    const rehearsal = await createFixture();
    const rehearsalPlanSha = await prepareFixture(rehearsal);
    const reportPath = join(rehearsal.runDir, 'rehearsal', 'rehearsal-report.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    report.plan_sha256 = 'f'.repeat(64);
    writeFileSync(reportPath, serializeDeterministicJson(report));
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'apply', '--plan', join(rehearsal.runDir, 'plan.json'),
      '--approve-plan-sha256', rehearsalPlanSha, '--project', 'state-model', '--live',
    ]))).rejects.toThrow('rehearsal PASS report');
  }, 20_000);

  test('read-only semantic verifier detects live/result/hash/lineage/follow-up mismatches', async () => {
    const fixture = await createFixture();
    const results = applySemanticFixture(fixture);
    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const resultBytes = serializeSemanticResults(results);
    const targetsBytes = readFileSync(fixture.targetsPath);
    const clean = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: resultBytes,
      targetsBytes,
    });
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
      const mutations: Array<[string, string, string]> = [
        ['actor_type', 'system', provenanceAction.approved_successor.actor_type],
        ['actor_id', 'wrong-director', provenanceAction.approved_successor.actor_id],
        ['executor_session_id', 'wrong-executor', EXECUTOR_SESSION_ID],
        ['director_session_id', 'wrong-director-session', provenanceAction.approved_successor.director_session_id],
      ];
      for (const [field, wrongValue, approvedValue] of mutations) {
        provenanceDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(wrongValue, provenanceResult.successor_entry_id);
        const mismatch = verifySemanticDatabase({
          semanticPlanBytes: planBytes,
          approvedSemanticPlanSha256: fixture.semanticPlanSha256,
          semanticResultsBytes: resultBytes,
          targetsBytes,
        });
        expect(mismatch.passed).toBe(false);
        provenanceDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(approvedValue, provenanceResult.successor_entry_id);
      }
      provenanceDb.query('UPDATE state_entries SET version = 1 WHERE entry_id = ?')
        .run(provenanceResult.successor_entry_id);
      const impossibleCompletedVersion = verifySemanticDatabase({
        semanticPlanBytes: planBytes,
        approvedSemanticPlanSha256: fixture.semanticPlanSha256,
        semanticResultsBytes: resultBytes,
        targetsBytes,
      });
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
    const footprintMismatch = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: resultBytes,
      targetsBytes,
    });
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
    const liveMismatch = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: resultBytes,
      targetsBytes,
    });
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
    const resultMismatchCheck = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(resultMismatch),
      targetsBytes,
    });
    expect(resultMismatchCheck.passed).toBe(false);
    expect(resultMismatchCheck.violations.some(value => value.includes('UPDATE state mismatch'))).toBe(true);
    expect(() => verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: Buffer.concat([Buffer.from(resultBytes), Buffer.from('\n')]),
      targetsBytes,
    })).toThrow();

    const contentDb = new Database(firstUpdate.db_path, { readwrite: true });
    try {
      contentDb.query('UPDATE state_entries SET content = ? WHERE entry_id = ?')
        .run('tampered content without matching hash', firstUpdate.expected_after.entry_id);
    } finally {
      contentDb.close();
    }
    const contentMismatch = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: resultBytes,
      targetsBytes,
    });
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
    const lineageMismatch = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: resultBytes,
      targetsBytes,
    });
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
        fixture.semanticPlan.executor_authority.expected_audit_session_id,
      );
      recoveryDb.query(
        `UPDATE state_entries
            SET version = 1, tags = ?
          WHERE entry_id = ?`,
      ).run(JSON.stringify(supersedeAction.inherited_tags), supersedeResult.successor_entry_id);
      recoveryDb.query('DELETE FROM state_history WHERE id = ?').run(supersedeResult.history_ids[2]!);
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
            status: 'SUPERSEDED_METADATA_INCOMPLETE',
            follow_up_complete: false,
            successor_after: incompleteSuccessor,
            history_ids: result.history_ids.slice(0, 2),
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
        const rejectedRecovery = verifySemanticDatabase({
          semanticPlanBytes: planBytes,
          approvedSemanticPlanSha256: fixture.semanticPlanSha256,
          semanticResultsBytes: serializeSemanticResults(incomplete),
          targetsBytes,
        });
        expect(rejectedRecovery.recoveryRequiredActionIds).not.toContain(supersedeResult.action_id);
        baseGuardDb.query(`UPDATE state_entries SET "${field}" = ? WHERE entry_id = ?`)
          .run(approvedValue, supersedeResult.successor_entry_id);
      }
    } finally {
      baseGuardDb.close();
    }
    const incompleteCheck = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(incomplete),
      targetsBytes,
    });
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
    const recovered: SemanticResults = {
      ...results,
      barrier_after: results.barrier_after.map(barrier => barrier.project_name === supersedeAction.project_name
        ? {
            ...barrier,
            state_history_max_id: recoveredHistoryMax,
            write_audit_log_max_id: recoveredAuditMax,
          }
        : barrier),
      results: results.results.map(result => result.action_id === supersedeResult.action_id && result.disposition === 'SUPERSEDE'
        ? {
            ...result,
            status: 'RECOVERED',
            follow_up_complete: true,
            history_ids: [...result.history_ids.slice(0, 2), recoveredHistoryId],
            audit_ids: [...result.audit_ids.slice(0, 2), recoveredAuditId],
          }
        : result),
    };
    const recoveredCheck = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(recovered),
      targetsBytes,
    });
    expect(recoveredCheck.passed).toBe(true);
    expect(recoveredCheck.recoveryRequiredActionIds).toEqual([]);
  });

  test('semantic verification closes the post-write Session Performance census', async () => {
    const fixture = await createFixture();
    const results = applySemanticFixture(fixture);
    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const targetsBytes = readFileSync(fixture.targetsPath);
    const resultBytes = serializeSemanticResults(results);
    const project = fixture.projects.find(candidate => candidate.name === 'state-model')!;
    const verify = () => verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: resultBytes,
      targetsBytes,
    });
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
      db.query('DELETE FROM state_history WHERE id = ?').run(result.history_ids[2]!);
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
    expect(inspect().state).toBe('RECOVERABLE');
    expect(() => verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: Buffer.from('{malformed'),
      targetsBytes,
    })).toThrow();
    expect(inspect().state).toBe('RECOVERABLE');

    // A self-declared COMPLETE result cannot override the live derived state.
    const mislabelled: SemanticResults = {
      ...results,
      results: results.results.map(candidate => candidate.action_id === result.action_id && candidate.disposition === 'SUPERSEDE'
        ? { ...candidate, status: 'COMPLETE', follow_up_complete: true }
        : candidate),
    };
    const finalVerification = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(mislabelled),
      targetsBytes,
    });
    expect(finalVerification.passed).toBe(false);
    expect(inspect().state).toBe('RECOVERABLE');
  });

  test('supersede recovery is never recommended across duplicate successor/profile structure', async () => {
    const fixture = await createFixture();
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
        executorSessionId: EXECUTOR_SESSION_ID,
        directorSessionId: DIRECTOR_SESSION_ID,
      });
    } finally {
      db.close();
    }
    const check = verifySemanticDatabase({
      semanticPlanBytes: finalizeSemanticPlan(fixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(results),
      targetsBytes: readFileSync(fixture.targetsPath),
    });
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
    inconsistentAttribution.executor_authority.expected_audit_session_id = 'not-the-approved-director-session';
    expect(() => finalizeSemanticPlan(inconsistentAttribution)).toThrow('audit authority must match director attribution');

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
    await expect(runAgentIdentityCli(prepareArgs(fixture))).rejects.toThrow('approved digest');
    expect(existsSync(fixture.runDir)).toBe(false);
  });

  test('semantic preflight binds expected-before rows, barriers, and scoped NO_ACTION absence guards', async () => {
    const cleanFixture = await createFixture();
    const paths = Object.fromEntries(cleanFixture.projects.map(project => [project.name, project.dbPath])) as Record<ProjectName, string>;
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
    const context = stateManagerSessionContext(project.root);
    try {
      const updateAction = fixture.semanticPlan.actions.find(
        action => action.disposition === 'UPDATE' && action.project_name === project.name,
      )!;
      if (updateAction.disposition !== 'UPDATE') throw new Error('expected UPDATE');
      await updateEntry(db, {
        entry_id: updateAction.expected_before.entry_id,
        version: updateAction.expected_before.version,
        tags: updateAction.expected_after.tags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        reason: updateAction.reason,
        on_behalf_of_session_id: DIRECTOR_SESSION_ID,
        on_behalf_of_actor_type: 'principal-partner',
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, context);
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
        on_behalf_of_actor_type: 'principal-partner',
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, context);
      await updateEntry(db, {
        entry_id: superseded.new_entry_id,
        version: 1,
        tags: supersedeAction.follow_up.tags,
        injection_priority: 'ALWAYS_LOADED',
        foundational: true,
        reason: supersedeAction.reason,
        on_behalf_of_session_id: DIRECTOR_SESSION_ID,
        on_behalf_of_actor_type: 'principal-partner',
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, context);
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
        executor_session_id: string;
        director_session_id: string;
      }, [string]>(
        'SELECT actor_id, executor_session_id, director_session_id FROM state_entries WHERE entry_id = ?',
      ).get(superseded.new_entry_id)!;
      expect(successorProvenance).toEqual({
        actor_id: DIRECTOR_ACTOR_ID,
        executor_session_id: EXECUTOR_SESSION_ID,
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
        on_behalf_of_actor_type: 'principal-partner',
        on_behalf_of_actor_id: DIRECTOR_ACTOR_ID,
      }, null, context);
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
        executor_session_id: string;
        director_session_id: string;
      }, [string]>(
        'SELECT actor_id, executor_session_id, director_session_id FROM state_entries WHERE entry_id = ?',
      ).get(created.entry_id)!;
      expect(bootstrapProvenance).toEqual({
        actor_id: DIRECTOR_ACTOR_ID,
        executor_session_id: EXECUTOR_SESSION_ID,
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
    const runnerAgentId = 'cp060-deterministic-migration-runner';
    const runnerAttemptSessionId = 'cp060-deterministic-migration-runner:fixture-attempt-001';
    const runnerContext: SessionContext = {
      ...stateManagerSessionContext(project.root),
      session_id: runnerAttemptSessionId,
      agent_name: runnerAgentId,
    };
    const directorAttribution = {
      on_behalf_of_session_id: DIRECTOR_SESSION_ID,
      on_behalf_of_actor_type: 'principal-partner' as const,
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

      const updateAction = fixture.semanticPlan.actions.find(
        action => action.disposition === 'UPDATE' && action.project_name === project.name,
      )!;
      if (updateAction.disposition !== 'UPDATE') throw new Error('expected UPDATE');
      const updated = await updateEntry(db, {
        entry_id: updateAction.expected_before.entry_id,
        version: updateAction.expected_before.version,
        tags: updateAction.expected_after.tags,
        subject_type: 'agent',
        subject_id: AGENT_IDENTITY_TARGET,
        reason: updateAction.reason,
        ...directorAttribution,
      }, null, runnerContext);
      expect(updated.fields_changed).toEqual(['tags', 'subject_id']);
      expect(updated.version).toBe(updateAction.expected_after.version);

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
      }, null, runnerContext);
      expect(superseded.new_entry_id).toBe(supersedeAction.expected_successor_entry_id);
      const followUp = await updateEntry(db, {
        entry_id: superseded.new_entry_id,
        version: 1,
        tags: supersedeAction.follow_up.tags,
        injection_priority: 'ALWAYS_LOADED',
        foundational: true,
        reason: supersedeAction.reason,
        ...directorAttribution,
      }, null, runnerContext);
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
      }, null, runnerContext);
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
      expect(afterInspection.rowCounts.state_history - beforeInspection.rowCounts.state_history).toBe(6);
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
        actor_type: string;
        actor_id: string | null;
        session_id: string | null;
      }, [number]>(
        `SELECT se.entry_id, sh.field_changed, sh.actor_type, sh.actor_id, sh.session_id
           FROM state_history sh JOIN state_entries se ON se.id = sh.state_entry_id
          WHERE sh.id > ? ORDER BY sh.id`,
      ).all(beforeHistoryId);
      expect(history.map(row => [row.entry_id, row.field_changed])).toEqual([
        [updateAction.expected_before.entry_id, 'tags'],
        [updateAction.expected_before.entry_id, 'subject_id'],
        [supersedeAction.expected_before.entry_id, 'epistemic_status'],
        [superseded.new_entry_id, 'content'],
        [superseded.new_entry_id, 'tags'],
        [bootstrapped.entry_id, 'content'],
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
      expect(audit[0]!.decision_reason).toBe('Updated fields: tags, subject_id');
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
          executor_session_id: runnerAttemptSessionId,
          director_session_id: DIRECTOR_SESSION_ID,
          embedding_status: 'pending',
        },
        {
          entry_id: bootstrapped.entry_id,
          actor_type: 'agent',
          actor_id: DIRECTOR_ACTOR_ID,
          executor_session_id: runnerAttemptSessionId,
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
    const results = applySemanticFixture(fixture);
    const planBytes = finalizeSemanticPlan(fixture.semanticPlan).bytes;
    const targetsBytes = readFileSync(fixture.targetsPath);
    const clean = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(results),
      targetsBytes,
    });
    expect(clean.violations).toEqual([]);
    expect(clean.passed).toBe(true);

    const bootstrap = results.results.find(result => result.disposition === 'BOOTSTRAP')!;
    const wrongCreated: SemanticResults = {
      ...results,
      results: results.results.map(result => result.disposition === 'BOOTSTRAP'
        ? { ...result, created_entry_id: `${result.created_entry_id}-wrong` }
        : result),
    };
    const wrongCreatedCheck = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(wrongCreated),
      targetsBytes,
    });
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
    const extraWriteCheck = verifySemanticDatabase({
      semanticPlanBytes: planBytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(extraWrite),
      targetsBytes,
    });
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
      '--project', project.name, '--live',
    ]));
    const verify = () => verifyFullStructuredProject({
      planBytes: readFileSync(planPath),
      approvedPlanSha256: planSha,
      targetsBytes: readFileSync(join(fixture.runDir, 'targets.json')),
      snapshotsBytes: readFileSync(join(fixture.runDir, 'snapshots.json')),
      projectName: project.name,
      resultDirectory: join(fixture.runDir, 'results'),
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

  test('semantic/full stages require structured apply, prior semantic PASS, and dynamic executor binding', async () => {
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
        '--project', project, '--live',
      ]));
    }
    const results = applySemanticFixture(fixture);
    writeFileSync(join(fixture.runDir, 'semantic-results.json'), serializeSemanticResults(results));

    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'full', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]))).rejects.toThrow('prior verify-semantic PASS artifact');

    expect(DIRECTOR_SESSION_ID).not.toBe(EXECUTOR_SESSION_ID);
    expect('executor_session_id' in fixture.semanticPlan.executor_authority).toBe(false);
    expect(results.executor_session_id).toBe(EXECUTOR_SESSION_ID);
    const wrongExecutor: SemanticResults = {
      ...results,
      executor_session_id: DIRECTOR_SESSION_ID,
    };
    const executorMismatch = verifySemanticDatabase({
      semanticPlanBytes: finalizeSemanticPlan(fixture.semanticPlan).bytes,
      approvedSemanticPlanSha256: fixture.semanticPlanSha256,
      semanticResultsBytes: serializeSemanticResults(wrongExecutor),
      targetsBytes: readFileSync(fixture.targetsPath),
    });
    expect(executorMismatch.passed).toBe(false);
    expect(executorMismatch.violations.some(value =>
      value.includes('predecessor/successor/lineage mismatch') || value.includes('BOOTSTRAP state mismatch')
    )).toBe(true);
  });

  test('semantic and full CLI stages verify exact results and canonical document evidence', async () => {
    const fixture = await createFixture();
    const planSha = await prepareFixture(fixture);
    const planPath = join(fixture.runDir, 'plan.json');
    for (const project of PROJECT_NAMES) {
      await runAgentIdentityCli(parseAgentIdentityCliArgs([
        'apply', '--plan', planPath, '--approve-plan-sha256', planSha,
        '--project', project, '--live',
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

    const evidence = writeFullStageDocumentEvidence(fixture);
    const falseEvidence: FullStageDocumentEvidence = {
      ...evidence,
      evidence: evidence.evidence.map(item => ({
        ...item,
        path: fixture.semanticPlanPath,
        sha256: sha256ExactBytes(readFileSync(fixture.semanticPlanPath)),
      })),
    };
    const stateModelRoot = fixture.projects.find(project => project.name === 'state-model')!.root;
    const falseViolations = verifyFullStageDocumentEvidence(falseEvidence, {
      runDir: fixture.runDir,
      stateModelRoot,
      semanticPlanMarkdownBytes: finalizeSemanticPlan(fixture.semanticPlan).markdownBytes,
    });
    expect(falseViolations.some(value => value.includes('canonical approved path'))).toBe(true);

    const evidencePath = join(fixture.runDir, 'document-evidence.json');
    const canonicalEvidenceBytes = readFileSync(evidencePath);
    writeFileSync(evidencePath, Buffer.concat([canonicalEvidenceBytes, Buffer.from('\n')]));
    await expect(runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'full', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]))).rejects.toThrow('deterministic byte form');
    writeFileSync(evidencePath, canonicalEvidenceBytes);

    const full = await runAgentIdentityCli(parseAgentIdentityCliArgs([
      'verify', '--plan', planPath, '--approve-plan-sha256', planSha,
      '--stage', 'full', '--semantic-plan', fixture.semanticPlanPath,
      '--approve-semantic-plan-sha256', fixture.semanticPlanSha256,
    ]));
    expect(full.status).toBe('PASS');
    const persisted = JSON.parse(readFileSync(join(fixture.runDir, 'verify', 'verify-full.json'), 'utf8')) as {
      document_evidence: { sha256: string };
    };
    expect(persisted.document_evidence.sha256).toBe(
      sha256ExactBytes(readFileSync(evidencePath)),
    );
  }, 30_000);
});
