/**
 * CP-060 Phase 2A/2B structured identity migration tests.
 *
 * All databases are disposable on-disk fixtures. No production path is read.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { openFederation } from '../../src/core/federation.js';
import { applyPreCp068Schema } from '../fixtures/historical-schema.js';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_SOURCE,
  AGENT_IDENTITY_TARGET,
  APPROVED_STRUCTURED_SOURCE_COUNTS,
  StructuredAttemptResultSchema,
  applyProjectIdentity,
  buildStructuredPlan,
  captureCp060StableFileIdentity,
  classifyCohortState,
  classifyProjectState,
  parseStructuredPlan,
  parseTargetsManifest,
  readProtectedSessionAgentPreimages,
  rollbackProjectIdentity,
  serializeDeterministicJson,
  serializeStructuredPlan,
  sha256ExactBytes,
  verifyStructuredProject,
} from '../../src/migration/agent-identity.js';
import type {
  SnapshotsManifest,
  StructuredPlanArtifact,
  StructuredProjectPlan,
  TargetsManifest,
} from '../../src/migration/agent-identity.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import {
  closeExactSnapshotConnection,
  createExactSnapshot,
  openExistingDatabaseForExactSnapshot,
} from '../../src/migration/exact-snapshot.js';

const PROJECT_NAMES = ['state-model', 'opencode-pr', 'context-management', 'agentic-design'] as const;
const FORMAT2_BINDINGS = {
  semanticPlanSha256: '1'.repeat(64),
  semanticExecutionInputSha256: '2'.repeat(64),
  runnerSourceSha256: '3'.repeat(64),
  frozenMarkdownBaselineSha256: '4'.repeat(64),
  documentaryContractSha256: '5'.repeat(64),
  rehearsalAuthoritySha256: '6'.repeat(64),
  rehearsalReportSha256: '7'.repeat(64),
};

interface ProjectFixture {
  name: typeof PROJECT_NAMES[number];
  root: string;
  dbPath: string;
  pristinePath: string;
  snapshotPath: string;
  uuid: string;
  sourceCount: number;
  targetBaseline: number;
  gptBaseline: number;
}

interface CohortFixture {
  root: string;
  projects: ProjectFixture[];
  federationPath: string;
  federationSnapshotPath: string;
  targets: TargetsManifest;
  targetsBytes: Uint8Array;
  snapshots: SnapshotsManifest;
  snapshotsBytes: Uint8Array;
  planArtifact: StructuredPlanArtifact;
  resultsDir: string;
  rollbackResultsDir: string;
}

let fixture: CohortFixture;

const APPROVED_TARGET_BASELINES: Record<ProjectFixture['name'], number> = {
  'state-model': 0,
  'opencode-pr': 1,
  'context-management': 0,
  'agentic-design': 0,
};
const CURRENT_PLAN_BOUND_GPT_BASELINES: Record<ProjectFixture['name'], number> = {
  'state-model': 2,
  'opencode-pr': 9,
  'context-management': 0,
  'agentic-design': 1,
};

function stampSchemaVersion(db: Database, version = 10): void {
  for (let current = 1; current <= version; current++) {
    db.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)')
      .run(current, `fixture-v${current}`);
  }
}

function seedRawProvenance(db: Database, projectName: string): void {
  db.query(
    `INSERT INTO state_entries (
       entry_id, type, section, title, content, executor_session_id,
       director_session_id, actor_type, actor_id, epistemic_status,
       foundational, confidence, injection_priority, tags, embedding_status
     ) VALUES (?, 'observation', 'Fixture', 'Identity fixture', ?, ?, ?, 'agent',
       'principal-partner', 'verified', 0, 0.9, 'SEARCH_AVAILABLE', '[]', 'pending')`,
  ).run(`${projectName}:1`, `session-${projectName}-1`, `session-${projectName}-1`, `session-${projectName}-1`);
  const stateEntryId = Number(db.query<{ id: number }, []>('SELECT id FROM state_entries LIMIT 1').get()?.id);
  db.query(
    `INSERT INTO state_history
       (state_entry_id, action, sequence_number, field_changed, new_value,
        change_reason, actor_type, actor_id, session_id)
     VALUES (?, 'WRITE', 1, 'content', 'fixture', 'fixture', 'agent',
       'principal-partner', ?)`,
  ).run(stateEntryId, `session-${projectName}-1`);
  db.query(
    `INSERT INTO write_audit_log
       (action, target_state_entry_id, decision_reason, actor_type, actor_id,
        session_id, processing_tier)
     VALUES ('ADD', ?, 'fixture', 'agent', 'principal-partner', ?, 'rule_based')`,
  ).run(stateEntryId, `session-${projectName}-1`);
  db.query(
    `INSERT INTO retrieval_feedback
       (state_entry_id, session_id, retrieval_mode, useful_score,
        feedback_actor_type, feedback_actor_id)
     VALUES (?, ?, 'search', 0.8, 'agent', 'principal-partner')`,
  ).run(stateEntryId, `session-${projectName}-1`);
  db.query(
    `INSERT INTO validation_findings
       (finding_id, state_entry_id, session_id, finding_type, severity,
        disposition, detected_by_agent, corrected_by_agent)
     VALUES (?, ?, ?, 'consistency_bug', 'low', 'corrected',
       'principal-partner', 'principal-partner')`,
  ).run(`finding-${projectName}`, stateEntryId, `session-${projectName}-1`);
  db.query(
    `INSERT INTO tool_write_log
       (tool_name, statement_kind, target_table, reason, actor_type, actor_id,
        session_id, rows_affected)
     VALUES ('sams_sql', 'INSERT', 'session_agents', 'fixture', 'agent',
       'principal-partner', ?, 1)`,
  ).run(`session-${projectName}-1`);
  db.query(
    `INSERT INTO delegation_events
       (delegation_id, session_id, caller_agent_id, callee_agent_id,
        task_type, outcome_status)
     VALUES (?, ?, 'principal-partner', 'principal-partner',
       'implementation', 'completed')`,
  ).run(`delegation-${projectName}`, `session-${projectName}-1`);
}

function createProjectFixture(root: string, name: ProjectFixture['name'], index: number): ProjectFixture {
  const projectRoot = join(root, 'projects', name);
  const stateDir = join(projectRoot, '.state');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'sams.db');
  const uuid = `${String(index + 1).padStart(8, '0')}-1111-4111-8111-${String(index + 1).padStart(12, '0')}`;
  const targetBaseline = APPROVED_TARGET_BASELINES[name];
  const gptBaseline = CURRENT_PLAN_BOUND_GPT_BASELINES[name];
  const sourceCount = APPROVED_STRUCTURED_SOURCE_COUNTS[name];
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
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('entry_sequence', '1');
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('backup_change_counter', '0');

    for (let session = 1; session <= 5; session++) {
      db.query(
        `INSERT INTO sessions (id, started_at, primary_agent)
         VALUES (?, ?, 'principal-partner')`,
      ).run(`session-${name}-${session}`, `2026-07-1${session}T00:00:00Z`);
    }
    for (let row = 0; row < sourceCount; row++) {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'principal-partner', 'principal-partner', ?, ?, ?, ?, ?)`,
      ).run(
        `session-${name}-${(row % 3) + 1}`,
        row % 3 === 2 ? 'review' : 'implementation',
        `Source assessment ${row + 1}`,
        row % 3 === 0 ? 'high' : row % 3 === 1 ? 'good' : 'excellent',
        `source-${row + 1}`,
        `2026-07-${String((row % 20) + 1).padStart(2, '0')}T00:00:00Z`,
      );
    }
    db.query(
      `INSERT INTO session_agents
         (session_id, agent_id, agent_role, task_type, task_description,
          quality_rating, notes, created_at)
       VALUES (?, 'associate-gpt', 'associate', 'review', 'Unrelated', 'good',
         'unrelated', '2026-07-14T00:00:00Z')`,
    ).run(`session-${name}-4`);
    if (targetBaseline === 1) {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'partner-opus', 'principal-partner', 'implementation',
           'Existing target', 'excellent', 'baseline-target', '2026-07-15T00:00:00Z')`,
      ).run(`session-${name}-5`);
    }
    for (let row = 0; row < gptBaseline; row++) {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'partner-gpt', 'principal-partner', 'implementation',
           ?, 'good', ?, ?)`,
      ).run(
        `session-${name}-5`,
        `Partner-GPT assessment ${row + 1}`,
        `baseline-gpt-${row + 1}`,
        `2026-07-${String(16 + row).padStart(2, '0')}T00:00:00Z`,
      );
    }
    if (name === 'context-management') {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, task_description,
            quality_rating, notes, created_at)
         VALUES (?, 'principal-partner-fresh', 'principal-partner', 'review',
           'Fresh guard', 'good', 'protected', '2026-07-15T01:00:00Z')`,
      ).run(`session-${name}-5`);
    }
    seedRawProvenance(db, name);
  } finally {
    db.close();
  }
  const pristinePath = join(projectRoot, 'pristine.db');
  copyFileSync(dbPath, pristinePath);
  return {
    name,
    root: projectRoot,
    dbPath,
    pristinePath,
    snapshotPath: join(root, 'snapshots', `${name}.db`),
    uuid,
    sourceCount,
    targetBaseline,
    gptBaseline,
  };
}

function removeSidecars(path: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { if (existsSync(`${path}${suffix}`)) unlinkSync(`${path}${suffix}`); } catch { /* best effort */ }
  }
}

function restoreLiveDatabases(): void {
  for (const project of fixture.projects) {
    removeSidecars(project.dbPath);
    copyFileSync(project.pristinePath, project.dbPath);
    removeSidecars(project.dbPath);
  }
  rmSync(fixture.resultsDir, { recursive: true, force: true });
  rmSync(fixture.rollbackResultsDir, { recursive: true, force: true });
  mkdirSync(fixture.resultsDir, { recursive: true });
  mkdirSync(fixture.rollbackResultsDir, { recursive: true });
}

async function createCohortFixture(): Promise<CohortFixture> {
  const root = createIsolatedTestDir('agent-identity-');
  mkdirSync(join(root, 'snapshots'), { recursive: true });
  const projects = PROJECT_NAMES.map((name, index) => createProjectFixture(root, name, index));

  const federationRoot = join(root, 'federation-root');
  mkdirSync(federationRoot, { recursive: true }); // CP-stm-094 A: the opener never creates the workspace itself
  const federationDb = openFederation(federationRoot);
  const federationPath = join(federationRoot, '.sams', 'federation.db');
  try {
    federationDb.query(
      `INSERT INTO projects (id, name, path, schema_version)
       VALUES ('fixture-project', 'Fixture', ?, 10)`,
    ).run(join(root, 'projects', 'state-model'));
    federationDb.query(
      'INSERT INTO schema_migrations (version, name) VALUES (1, ?)'
    ).run('fixture-federation');
  } finally {
    federationDb.close();
  }

  const targetProjects: TargetsManifest['projects'] = projects.map(project => {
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
      expected_source_count: project.sourceCount,
      expected_preexisting_target_count: project.targetBaseline,
      protected_agent_id_counts: protectedCounts,
    };
  });
  const targets: TargetsManifest = {
    format_version: 3,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    source_agent_id: AGENT_IDENTITY_SOURCE,
    target_agent_id: AGENT_IDENTITY_TARGET,
    federation_db_path: federationPath,
    representative_rehearsal_project: 'context-management',
    projects: targetProjects,
    approval: {
      approved_by: 'fixture-user',
      approved_at: '2026-07-11T12:00:00-06:00',
      decision_ref: 'CP-060 DD-01 through DD-06',
    },
  };
  const targetsBytes = serializeDeterministicJson(targets);
  const projectSnapshots = [];
  for (const project of projects) {
    const snapshot = await createExactSnapshot({
      sourcePath: project.dbPath,
      destinationPath: project.snapshotPath,
      kind: 'project',
      expectedProjectUuid: project.uuid,
      expectedSchemaVersion: 10,
    });
    const snapshotConnection = openExistingDatabaseForExactSnapshot({
      path: project.snapshotPath,
      kind: 'project',
    });
    let protectedPreimages;
    try {
      const target = targetProjects.find(candidate => candidate.project_name === project.name)!;
      protectedPreimages = readProtectedSessionAgentPreimages(
        snapshotConnection,
        target.protected_agent_id_counts,
      );
    } finally {
      closeExactSnapshotConnection(snapshotConnection);
    }
    projectSnapshots.push({
      project_name: project.name,
      project_uuid: project.uuid,
      source_path: project.dbPath,
      source_file_identity: captureCp060StableFileIdentity(project.dbPath),
      snapshot_path: project.snapshotPath,
      snapshot_sha256: snapshot.snapshotSha256,
      schema_version: 10,
      source_exact_count: project.sourceCount,
      source_case_insensitive_count: project.sourceCount,
      protected_session_agent_preimages: protectedPreimages,
    });
  }
  const federationSnapshotPath = join(root, 'snapshots', 'federation.db');
  const federationSnapshot = await createExactSnapshot({
    sourcePath: federationPath,
    destinationPath: federationSnapshotPath,
    kind: 'federation',
    expectedSchemaVersion: 1,
  });
  const snapshots: SnapshotsManifest = {
    format_version: 2,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    targets_sha256: sha256ExactBytes(targetsBytes),
    projects: projectSnapshots,
    federation: {
      source_path: federationPath,
      source_file_identity: captureCp060StableFileIdentity(federationPath),
      snapshot_path: federationSnapshotPath,
      snapshot_sha256: federationSnapshot.snapshotSha256,
      schema_version: 1,
    },
  };
  const snapshotsBytes = serializeDeterministicJson(snapshots);
  const planArtifact = await buildStructuredPlan({ targetsBytes, snapshotsBytes, ...FORMAT2_BINDINGS });
  const resultsDir = join(root, 'results');
  const rollbackResultsDir = join(root, 'rollback-results');
  mkdirSync(resultsDir);
  mkdirSync(rollbackResultsDir);
  return {
    root,
    projects,
    federationPath,
    federationSnapshotPath,
    targets,
    targetsBytes,
    snapshots,
    snapshotsBytes,
    planArtifact,
    resultsDir,
    rollbackResultsDir,
  };
}

function stateModelProject(): StructuredProjectPlan {
  const project = fixture.planArtifact.plan.projects.find(candidate => candidate.project_name === 'state-model');
  if (!project) throw new Error('state-model fixture plan missing');
  return project;
}

function openProject(project = stateModelProject()) {
  return openExistingDatabaseForExactSnapshot({ path: project.db_path, kind: 'project' });
}

function classify(project = stateModelProject()) {
  const connection = openProject(project);
  try {
    return classifyProjectState(connection, project);
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function authorityOptions() {
  return {
    planBytes: fixture.planArtifact.bytes,
    approvedPlanSha256: fixture.planArtifact.sha256,
    targetsBytes: fixture.targetsBytes,
    snapshotsBytes: fixture.snapshotsBytes,
    rollbackResultDirectory: fixture.rollbackResultsDir,
  };
}

function liveDb(): Database {
  return new Database(stateModelProject().db_path, { create: false, readwrite: true });
}

beforeAll(async () => {
  fixture = await createCohortFixture();
});

beforeEach(() => {
  restoreLiveDatabases();
});

afterAll(() => {
  try { rmSync(fixture.root, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('strict authority artifacts and deterministic plan (A-02/A-03/A-13)', () => {
  test('rejects unknown fields and non-approved source/target/project/protected-baseline shapes', () => {
    const unknown = structuredClone(fixture.targets) as TargetsManifest & { extra?: string };
    unknown.extra = 'reject';
    expect(() => parseTargetsManifest(serializeDeterministicJson(unknown))).toThrow(/strict validation/i);

    const source = structuredClone(fixture.targets) as Record<string, unknown>;
    source.source_agent_id = 'Principal-Partner';
    expect(() => parseTargetsManifest(serializeDeterministicJson(source))).toThrow();

    const added = structuredClone(fixture.targets) as TargetsManifest;
    added.projects[0]!.project_name = 'unapproved-project';
    expect(() => parseTargetsManifest(serializeDeterministicJson(added))).toThrow(/four approved projects/i);

    const protectedBaseline = structuredClone(fixture.targets) as TargetsManifest;
    protectedBaseline.projects.find(project => project.project_name === 'state-model')!
      .protected_agent_id_counts.unexpected = 0;
    expect(() => parseTargetsManifest(serializeDeterministicJson(protectedBaseline))).toThrow(/protected identities/i);

    const targetContradiction = structuredClone(fixture.targets) as TargetsManifest;
    targetContradiction.projects.find(project => project.project_name === 'opencode-pr')!
      .protected_agent_id_counts['partner-opus'] = 0;
    expect(() => parseTargetsManifest(serializeDeterministicJson(targetContradiction))).toThrow(/contradicts/i);

    const nestedUnknown = structuredClone(fixture.targets) as TargetsManifest;
    (nestedUnknown.projects[0] as TargetsManifest['projects'][number] & { extra?: boolean }).extra = true;
    expect(() => parseTargetsManifest(serializeDeterministicJson(nestedUnknown))).toThrow(/strict validation/i);

    const duplicateUuid = structuredClone(fixture.targets) as TargetsManifest;
    duplicateUuid.projects[1]!.project_uuid = duplicateUuid.projects[0]!.project_uuid;
    expect(() => parseTargetsManifest(serializeDeterministicJson(duplicateUuid))).toThrow(/duplicate project UUIDs/i);

    const duplicatePath = structuredClone(fixture.targets) as TargetsManifest;
    duplicatePath.projects[1]!.project_root = duplicatePath.projects[0]!.project_root;
    duplicatePath.projects[1]!.db_path = duplicatePath.projects[0]!.db_path;
    expect(() => parseTargetsManifest(serializeDeterministicJson(duplicatePath))).toThrow(/duplicate project roots/i);

    const oldTargets = structuredClone(fixture.targets) as unknown as Record<string, unknown>;
    oldTargets.format_version = 2;
    oldTargets.projects = (oldTargets.projects as Array<Record<string, unknown>>).map(project => {
      const protectedCounts = project.protected_agent_id_counts as Record<string, number>;
      const { protected_agent_id_counts: _removed, ...legacyProject } = project;
      return {
        ...legacyProject,
        protected_exact_agent_ids: project.project_name === 'context-management'
          ? ['principal-partner-fresh']
          : [],
        must_be_absent_agent_ids: { 'partner-gpt': 0 },
        expected_preexisting_target_count: protectedCounts['partner-opus'],
      };
    });
    expect(() => parseTargetsManifest(serializeDeterministicJson(oldTargets))).toThrow(/strict validation/i);
  });

  test('produces byte-identical sorted plans and exact digests', async () => {
    const first = await buildStructuredPlan({
      targetsBytes: fixture.targetsBytes,
      snapshotsBytes: fixture.snapshotsBytes,
      ...FORMAT2_BINDINGS,
    });
    const identical = await buildStructuredPlan({
      targetsBytes: fixture.targetsBytes,
      snapshotsBytes: fixture.snapshotsBytes,
      ...FORMAT2_BINDINGS,
    });
    expect(identical.bytes).toEqual(first.bytes);
    expect(identical.sha256).toBe(first.sha256);
    const reversedTargets = structuredClone(fixture.targets);
    reversedTargets.projects.reverse();
    const reversedTargetsBytes = serializeDeterministicJson(reversedTargets);
    const reversedSnapshots = structuredClone(fixture.snapshots);
    reversedSnapshots.targets_sha256 = sha256ExactBytes(reversedTargetsBytes);
    reversedSnapshots.projects.reverse();
    const reversed = await buildStructuredPlan({
      targetsBytes: reversedTargetsBytes,
      snapshotsBytes: serializeDeterministicJson(reversedSnapshots),
      ...FORMAT2_BINDINGS,
    });

    expect(first.plan.projects.map(project => project.project_uuid)).toEqual(
      [...first.plan.projects.map(project => project.project_uuid)].sort(),
    );
    expect(first.plan.projects.every(project =>
      project.rows.every((row, index, rows) => index === 0 || rows[index - 1]!.id < row.id),
    )).toBe(true);
    expect(first.bytes.at(-1)).toBe(10);
    expect(new TextDecoder().decode(first.bytes)).not.toContain('\r');
    expect(first.sha256).toBe(sha256ExactBytes(first.bytes));
    expect(serializeStructuredPlan(first.plan)).toEqual(first.bytes);

    // Authority digests differ because the exact targets/snapshots bytes differ,
    // while every project and row remains deterministically sorted.
    expect(reversed.plan.projects.map(project => project.project_uuid)).toEqual(
      first.plan.projects.map(project => project.project_uuid),
    );
    expect(reversed.plan.projects.flatMap(project => project.rows.map(row => row.id))).toEqual(
      first.plan.projects.flatMap(project => project.rows.map(row => row.id)),
    );
    const edited = first.bytes.slice();
    edited[20] = edited[20] === 32 ? 33 : 32;
    expect(sha256ExactBytes(edited)).not.toBe(first.sha256);
    expect(new TextDecoder().decode(first.bytes)).toContain('semantic_plan_sha256');

    const nonCanonical = new TextEncoder().encode(` ${new TextDecoder().decode(first.bytes)}`);
    expect(() => parseStructuredPlan(nonCanonical)).toThrow(/deterministic byte representation/i);

    const oldSnapshots = structuredClone(fixture.snapshots) as unknown as Record<string, unknown>;
    oldSnapshots.format_version = 1;
    expect(() => buildStructuredPlan({
      targetsBytes: fixture.targetsBytes,
      snapshotsBytes: serializeDeterministicJson(oldSnapshots),
      ...FORMAT2_BINDINGS,
    })).toThrow(/strict validation/i);

    const oldPlan = structuredClone(first.plan) as unknown as Record<string, unknown>;
    oldPlan.format_version = 2;
    expect(() => parseStructuredPlan(serializeDeterministicJson(oldPlan))).toThrow(/strict validation/i);
  });

  test('rejects wrong plan, targets, snapshots, and snapshot-file authority', async () => {
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
      approvedPlanSha256: '0'.repeat(64),
    })).rejects.toThrow(/plan digest/i);

    const wrongTargets = structuredClone(fixture.targets) as TargetsManifest;
    wrongTargets.approval.approved_by = `${wrongTargets.approval.approved_by}-edited`;
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
      targetsBytes: serializeDeterministicJson(wrongTargets),
    })).rejects.toThrow(/targets\.json digest/i);

    const wrongSnapshots = structuredClone(fixture.snapshots) as SnapshotsManifest;
    wrongSnapshots.projects[0]!.schema_version++;
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
      snapshotsBytes: serializeDeterministicJson(wrongSnapshots),
    })).rejects.toThrow(/snapshots\.json digest/i);

    const plan = structuredClone(fixture.planArtifact.plan);
    plan.projects.find(project => project.project_name === 'state-model')!.snapshot_sha256 = '0'.repeat(64);
    const planSha = sha256ExactBytes(serializeStructuredPlan(plan));
    await expect(applyProjectIdentity({
      planBytes: serializeStructuredPlan(plan),
      approvedPlanSha256: planSha,
      targetsBytes: fixture.targetsBytes,
      snapshotsBytes: fixture.snapshotsBytes,
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
      rollbackResultDirectory: fixture.rollbackResultsDir,
    })).rejects.toThrow(/authority fields mismatch/i);

    const pathPlan = structuredClone(fixture.planArtifact.plan);
    pathPlan.projects.find(project => project.project_name === 'state-model')!.db_path =
      fixture.projects.find(project => project.name === 'state-model')!.pristinePath;
    const pathBytes = serializeStructuredPlan(pathPlan);
    await expect(applyProjectIdentity({
      planBytes: pathBytes,
      approvedPlanSha256: sha256ExactBytes(pathBytes),
      targetsBytes: fixture.targetsBytes,
      snapshotsBytes: fixture.snapshotsBytes,
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
      rollbackResultDirectory: fixture.rollbackResultsDir,
    })).rejects.toThrow(/authority fields mismatch/i);

    const snapshotPath = stateModelProject().snapshot_path;
    const backupPath = join(fixture.root, 'state-model-snapshot-backup.db');
    copyFileSync(snapshotPath, backupPath);
    try {
      appendFileSync(snapshotPath, Buffer.from([0]));
      await expect(applyProjectIdentity({
        ...authorityOptions(),
        projectName: 'state-model',
        resultDirectory: fixture.resultsDir,
      })).rejects.toThrow(/snapshot.*hash mismatch/i);
    } finally {
      copyFileSync(backupPath, snapshotPath);
      unlinkSync(backupPath);
    }

    const sidecarPath = `${snapshotPath}-wal`;
    writeFileSync(sidecarPath, 'forbidden-sidecar', 'utf-8');
    try {
      await expect(applyProjectIdentity({
        ...authorityOptions(),
        projectName: 'state-model',
        resultDirectory: fixture.resultsDir,
      })).rejects.toThrow(/forbidden SQLite sidecar/i);
    } finally {
      unlinkSync(sidecarPath);
    }

    const duplicateProjectPlan = structuredClone(fixture.planArtifact.plan);
    duplicateProjectPlan.projects[3] = structuredClone(duplicateProjectPlan.projects[0]!);
    expect(() => serializeStructuredPlan(duplicateProjectPlan)).toThrow(/each approved project exactly once/i);

    const wrongNPlan = structuredClone(fixture.planArtifact.plan);
    wrongNPlan.projects[0]!.rows.pop();
    expect(() => serializeStructuredPlan(wrongNPlan)).toThrow(/planned row count/i);

    const duplicateProtectedPlan = structuredClone(fixture.planArtifact.plan);
    const duplicateProtectedProject = duplicateProtectedPlan.projects.find(project => project.project_name === 'state-model')!;
    duplicateProtectedProject.protected_session_agent_preimages.push(
      structuredClone(duplicateProtectedProject.protected_session_agent_preimages[0]!),
    );
    expect(() => serializeStructuredPlan(duplicateProtectedPlan)).toThrow(/duplicate protected row IDs/i);

    const overlappingPlan = structuredClone(fixture.planArtifact.plan);
    const overlappingProject = overlappingPlan.projects.find(project => project.project_name === 'state-model')!;
    overlappingProject.protected_session_agent_preimages[0]!.id = overlappingProject.rows[0]!.id;
    expect(() => serializeStructuredPlan(overlappingPlan)).toThrow(/overlap planned source rows/i);

    const federationSchemaPlan = structuredClone(fixture.planArtifact.plan);
    federationSchemaPlan.federation_snapshot.schema_version++;
    const federationSchemaBytes = serializeStructuredPlan(federationSchemaPlan);
    await expect(applyProjectIdentity({
      planBytes: federationSchemaBytes,
      approvedPlanSha256: sha256ExactBytes(federationSchemaBytes),
      targetsBytes: fixture.targetsBytes,
      snapshotsBytes: fixture.snapshotsBytes,
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
      rollbackResultDirectory: fixture.rollbackResultsDir,
    })).rejects.toThrow(/Federation snapshot authority mismatch/i);
  });
});

describe('project and cohort classification (A-04/A-05)', () => {
  test('classifies pending, applied, and mixed/conflict states with target-baseline formulas', async () => {
    const project = stateModelProject();
    const pending = classify(project);
    expect(pending.state).toBe('PENDING');
    expect(pending.sourceExactCount).toBe(project.expected_source_count);
    expect(pending.targetExactCount).toBe(project.expected_preexisting_target_count);

    const applied = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(applied.result.outcome).toBe('APPLIED');
    expect(applied.result.database_changes).toBe(project.expected_source_count);
    const after = classify(project);
    expect(after.state).toBe('APPLIED');
    expect(after.sourceCaseInsensitiveCount).toBe(0);
    expect(after.targetExactCount - project.expected_source_count)
      .toBe(project.expected_preexisting_target_count);

    const db = liveDb();
    try {
      db.query('UPDATE session_agents SET agent_id = ? WHERE id = ?')
        .run(AGENT_IDENTITY_SOURCE, project.rows[0]!.id);
    } finally {
      db.close();
    }
    expect(classify(project).state).toBe('CONFLICT');
  });

  test('rejects independent drift in each of all nine preimage fields', () => {
    const project = stateModelProject();
    const first = project.rows[0]!;
    const cases: Array<{ field: string; sql: string; value?: unknown }> = [
      { field: 'id', sql: 'UPDATE session_agents SET id = 999 WHERE id = ?' },
      { field: 'session_id', sql: "UPDATE session_agents SET session_id = 'session-state-model-5' WHERE id = ?" },
      { field: 'agent_id', sql: "UPDATE session_agents SET agent_id = 'other-agent' WHERE id = ?" },
      { field: 'agent_role', sql: "UPDATE session_agents SET agent_role = 'assistant' WHERE id = ?" },
      { field: 'task_type', sql: "UPDATE session_agents SET task_type = 'changed' WHERE id = ?" },
      { field: 'task_description', sql: "UPDATE session_agents SET task_description = 'changed' WHERE id = ?" },
      { field: 'quality_rating', sql: "UPDATE session_agents SET quality_rating = 'medium' WHERE id = ?" },
      { field: 'notes', sql: "UPDATE session_agents SET notes = 'changed' WHERE id = ?" },
      { field: 'created_at', sql: "UPDATE session_agents SET created_at = '2099-01-01T00:00:00Z' WHERE id = ?" },
    ];
    for (const drift of cases) {
      restoreLiveDatabases();
      const db = liveDb();
      try { db.query(drift.sql).run(first.id); } finally { db.close(); }
      const result = classify(project);
      expect(result.state, drift.field).toBe('CONFLICT');
    }
  });

  test('rejects independent drift in each of all nine protected-row preimage fields', () => {
    const project = stateModelProject();
    const first = project.protected_session_agent_preimages[0]!;
    const cases: Array<{ field: string; sql: string }> = [
      { field: 'id', sql: 'UPDATE session_agents SET id = 999 WHERE id = ?' },
      { field: 'session_id', sql: "UPDATE session_agents SET session_id = 'session-state-model-4' WHERE id = ?" },
      { field: 'agent_id', sql: "UPDATE session_agents SET agent_id = 'other-agent' WHERE id = ?" },
      { field: 'agent_role', sql: "UPDATE session_agents SET agent_role = 'assistant' WHERE id = ?" },
      { field: 'task_type', sql: "UPDATE session_agents SET task_type = 'changed' WHERE id = ?" },
      { field: 'task_description', sql: "UPDATE session_agents SET task_description = 'changed' WHERE id = ?" },
      { field: 'quality_rating', sql: "UPDATE session_agents SET quality_rating = 'medium' WHERE id = ?" },
      { field: 'notes', sql: "UPDATE session_agents SET notes = 'changed' WHERE id = ?" },
      { field: 'created_at', sql: "UPDATE session_agents SET created_at = '2099-01-01T00:00:00Z' WHERE id = ?" },
    ];
    for (const drift of cases) {
      restoreLiveDatabases();
      const db = liveDb();
      try { db.query(drift.sql).run(first.id); } finally { db.close(); }
      const result = classify(project);
      expect(result.state, drift.field).toBe('CONFLICT');
      expect(result.protectedRowsVerified, drift.field).toBe(false);
    }
  });

  test('fails closed on an exact-vs-NOCASE source variant', () => {
    const db = liveDb();
    try {
      db.query('UPDATE session_agents SET agent_id = ? WHERE id = ?')
        .run('Principal-Partner', stateModelProject().rows[0]!.id);
    } finally {
      db.close();
    }
    const result = classify();
    expect(result.state).toBe('CONFLICT');
    expect(result.reasons.join(' ')).toMatch(/case variants/i);
  });

  test('fails closed on missing rows, target case variants, and protected-count drift', () => {
    const project = stateModelProject();
    let db = liveDb();
    try { db.query('DELETE FROM session_agents WHERE id = ?').run(project.rows[0]!.id); } finally { db.close(); }
    expect(classify(project).state).toBe('CONFLICT');

    restoreLiveDatabases();
    const targetProject = fixture.planArtifact.plan.projects.find(
      candidate => candidate.project_name === 'opencode-pr',
    )!;
    db = new Database(targetProject.db_path, { create: false, readwrite: true });
    try {
      db.query("UPDATE session_agents SET agent_id='Partner-Opus' WHERE agent_id='partner-opus'").run();
    } finally { db.close(); }
    const targetConnection = openProject(targetProject);
    try {
      expect(classifyProjectState(targetConnection, targetProject).state).toBe('CONFLICT');
    } finally {
      closeExactSnapshotConnection(targetConnection);
    }

    restoreLiveDatabases();
    const contextProject = fixture.planArtifact.plan.projects.find(
      candidate => candidate.project_name === 'context-management',
    )!;
    db = new Database(contextProject.db_path, { create: false, readwrite: true });
    try { db.query("DELETE FROM session_agents WHERE agent_id='principal-partner-fresh'").run(); } finally { db.close(); }
    const connection = openProject(contextProject);
    try {
      const result = classifyProjectState(connection, contextProject);
      expect(result.state).toBe('CONFLICT');
      expect(result.reasons.join(' ')).toMatch(/protected identity/i);
    } finally {
      closeExactSnapshotConnection(connection);
    }
  });

  test('fails closed on missing, extra, and case-variant protected assessment rows', () => {
    const project = stateModelProject();
    const protectedRow = project.protected_session_agent_preimages[0]!;
    let db = liveDb();
    try { db.query('DELETE FROM session_agents WHERE id = ?').run(protectedRow.id); } finally { db.close(); }
    expect(classify(project).state).toBe('CONFLICT');

    restoreLiveDatabases();
    db = liveDb();
    try {
      db.query(
        `INSERT INTO session_agents
           (session_id, agent_id, agent_role, task_type, quality_rating, created_at)
         VALUES ('session-state-model-5', 'partner-gpt', 'principal-partner', 'extra', 'good', '2026-07-30')`,
      ).run();
    } finally { db.close(); }
    expect(classify(project).state).toBe('CONFLICT');

    restoreLiveDatabases();
    db = liveDb();
    try { db.query("UPDATE session_agents SET agent_id='Partner-GPT' WHERE id=?").run(protectedRow.id); } finally { db.close(); }
    const variant = classify(project);
    expect(variant.state).toBe('CONFLICT');
    expect(variant.reasons.join(' ')).toMatch(/protected/i);
  });

  test('covers every cohort state', () => {
    expect(classifyCohortState(['PENDING', 'PENDING'])).toBe('pending');
    expect(classifyCohortState(['PENDING', 'APPLIED'])).toBe('partial');
    expect(classifyCohortState(['APPLIED', 'APPLIED'])).toBe('complete');
    expect(classifyCohortState(['PENDING', 'CONFLICT'])).toBe('conflict');
    expect(() => classifyCohortState([])).toThrow(/empty cohort/i);
  });
});

describe('exact apply, evidence, and recovery (A-01/A-06/A-07)', () => {
  test('changes only planned exact source IDs and preserves Fresh/GPT/target/unrelated rows', async () => {
    const dbBefore = liveDb();
    const before = dbBefore.query<Record<string, unknown>, []>('SELECT * FROM session_agents ORDER BY id').all();
    dbBefore.close();

    const attempt = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(attempt.result.outcome).toBe('APPLIED');
    expect(attempt.result.database_changes).toBe(stateModelProject().expected_source_count);

    const dbAfter = liveDb();
    const after = dbAfter.query<Record<string, unknown>, []>('SELECT * FROM session_agents ORDER BY id').all();
    dbAfter.close();
    expect(after).toHaveLength(before.length);
    const plannedIds = new Set(stateModelProject().rows.map(row => row.id));
    for (let index = 0; index < before.length; index++) {
      const oldRow = before[index]!;
      const newRow = after[index]!;
      for (const key of Object.keys(oldRow)) {
        if (key === 'agent_id' && plannedIds.has(Number(oldRow.id))) {
          expect(newRow[key]).toBe(AGENT_IDENTITY_TARGET);
        } else {
          expect(newRow[key]).toEqual(oldRow[key]);
        }
      }
    }
    expect(after.filter(row => row.agent_id === 'partner-gpt')).toHaveLength(2);
    expect(after.some(row => row.agent_id === 'associate-gpt')).toBe(true);
  });

  test('preserves the context-management Fresh near-match exactly', async () => {
    const project = fixture.planArtifact.plan.projects.find(
      candidate => candidate.project_name === 'context-management',
    )!;
    const dbBefore = new Database(project.db_path, { create: false, readwrite: true });
    const before = dbBefore.query<Record<string, unknown>, []>(
      "SELECT * FROM session_agents WHERE agent_id='principal-partner-fresh'",
    ).get();
    dbBefore.close();
    expect(before).toBeTruthy();
    const applied = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'context-management',
      resultDirectory: fixture.resultsDir,
    });
    expect(applied.result.outcome).toBe('APPLIED');
    const dbAfter = new Database(project.db_path, { create: false, readwrite: true });
    const after = dbAfter.query<Record<string, unknown>, []>(
      "SELECT * FROM session_agents WHERE agent_id='principal-partner-fresh'",
    ).get();
    dbAfter.close();
    expect(after).toEqual(before);
  });

  test('rolls back the whole transaction when a later row update aborts', async () => {
    const project = stateModelProject();
    const db = liveDb();
    try {
      db.exec(`CREATE TRIGGER abort_second_identity_update
        BEFORE UPDATE OF agent_id ON session_agents
        WHEN OLD.id = ${project.rows[1]!.id}
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
    } finally {
      db.close();
    }
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    })).rejects.toThrow(/injected failure/i);
    const state = classify(project);
    expect(state.state).toBe('PENDING');
    expect(state.sourceExactCount).toBe(project.expected_source_count);
  });

  test('second apply is zero-write ALREADY_APPLIED and preserves immutable attempt history', async () => {
    const first = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const firstBytes = readFileSync(first.path);
    const second = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(second.result.outcome).toBe('ALREADY_APPLIED');
    expect(second.result.format_version).toBe(2);
    expect(StructuredAttemptResultSchema.safeParse(second.result).success).toBe(true);
    expect(StructuredAttemptResultSchema.safeParse({ ...second.result, format_version: 1 }).success).toBe(false);
    expect(second.result.database_changes).toBe(0);
    expect(second.path).not.toBe(first.path);
    expect(readFileSync(first.path)).toEqual(firstBytes);
    expect(readdirSync(fixture.resultsDir).filter(name => name.endsWith('.json'))).toHaveLength(2);
  });

  test('recovers a committed apply with no result as RECOVERED_COMMIT', async () => {
    const missingResultDirectory = join(fixture.root, 'missing-results');
    rmSync(missingResultDirectory, { recursive: true, force: true });
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: missingResultDirectory,
    })).rejects.toThrow();
    expect(classify().state).toBe('APPLIED');
    writeFileSync(join(fixture.resultsDir, 'state-model-malformed.json'), '{not-json', 'utf-8');
    const recovered = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(recovered.result.outcome).toBe('RECOVERED_COMMIT');
    expect(recovered.result.database_changes).toBe(0);
    expect(readFileSync(join(fixture.resultsDir, 'state-model-malformed.json'), 'utf-8')).toBe('{not-json');
  });
});

describe('identity-only rollback and reapply eligibility (A-08)', () => {
  test('TARGET_APPLIED rolls back to SOURCE_PREIMAGE, retries no-op, and permits reapply', async () => {
    const project = stateModelProject();
    const protectedIds = project.protected_session_agent_preimages.map(row => row.id);
    const beforeDb = liveDb();
    const protectedBefore = beforeDb.query<Record<string, unknown>, [number, number]>(
      'SELECT * FROM session_agents WHERE id IN (?, ?) ORDER BY id',
    ).all(protectedIds[0]!, protectedIds[1]!);
    beforeDb.close();
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const rolledBack = await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    expect(rolledBack.result.before_state).toBe('TARGET_APPLIED');
    expect(rolledBack.result.after_state).toBe('SOURCE_PREIMAGE');
    expect(rolledBack.result.database_changes).toBe(project.expected_source_count);
    expect(rolledBack.result.reapply_eligible).toBe(true);
    const retry = await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    expect(retry.result.before_state).toBe('SOURCE_PREIMAGE');
    expect(retry.result.database_changes).toBe(0);
    expect(retry.result.reapply_eligible).toBe(true);
    const reapplied = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(reapplied.result.outcome).toBe('APPLIED');
    const afterDb = liveDb();
    const protectedAfter = afterDb.query<Record<string, unknown>, [number, number]>(
      'SELECT * FROM session_agents WHERE id IN (?, ?) ORDER BY id',
    ).all(protectedIds[0]!, protectedIds[1]!);
    afterDb.close();
    expect(protectedAfter).toEqual(protectedBefore);
  });

  test('preserves later nonidentity drift and blocks old-plan reapply', async () => {
    const project = stateModelProject();
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const driftedId = project.rows[0]!.id;
    const db = liveDb();
    try {
      db.query("UPDATE session_agents SET notes = 'later-edit' WHERE id = ?").run(driftedId);
    } finally {
      db.close();
    }
    const rolledBack = await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    expect(rolledBack.result.after_state).toBe('SOURCE_DRIFTED');
    expect(rolledBack.result.reapply_eligible).toBe(false);
    const retry = await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    expect(retry.result.before_state).toBe('SOURCE_DRIFTED');
    expect(retry.result.database_changes).toBe(0);
    expect(retry.result.reapply_eligible).toBe(false);
    const check = liveDb();
    expect(check.query<{ notes: string }, [number]>('SELECT notes FROM session_agents WHERE id = ?').get(driftedId)?.notes)
      .toBe('later-edit');
    check.close();
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    })).rejects.toThrow(/CONFLICT/i);
  });

  test('mixed identities are rollback CONFLICT and never resume', async () => {
    const project = stateModelProject();
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const db = liveDb();
    try {
      db.query('UPDATE session_agents SET agent_id = ? WHERE id = ?')
        .run(AGENT_IDENTITY_SOURCE, project.rows[0]!.id);
    } finally {
      db.close();
    }
    await expect(rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    })).rejects.toThrow(/CONFLICT/i);
  });

  test('high-level rollback writes immutable ROLLED_BACK and ALREADY_ROLLED_BACK evidence', async () => {
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const first = await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    const second = await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    expect(first.result.outcome).toBe('ROLLED_BACK');
    expect(first.result.reapply_eligible).toBe(true);
    expect(second.result.outcome).toBe('ALREADY_ROLLED_BACK');
    expect(second.path).not.toBe(first.path);
  });

  test('reapply commit after rollback with missing result becomes RECOVERED_COMMIT', async () => {
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    await rollbackProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.rollbackResultsDir,
    });
    const missingResultDirectory = join(fixture.root, 'missing-reapply-results');
    rmSync(missingResultDirectory, { recursive: true, force: true });
    await expect(applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: missingResultDirectory,
    })).rejects.toThrow();
    expect(classify().state).toBe('APPLIED');
    const recovered = await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(recovered.result.outcome).toBe('RECOVERED_COMMIT');
  });
});

describe('structured verification, affinity, provenance, and live mismatch guards (A-13/A-14)', () => {
  test('positively verifies target affinity and unchanged raw provenance', async () => {
    const beforeRaw = stateModelProject().raw_provenance;
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const verified = await verifyStructuredProject({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(verified.passed).toBe(true);
    expect(verified.identityState).toBe('APPLIED');
    expect(verified.affinity).toEqual(stateModelProject().expected_agent_task_affinity);
    expect(verified.rawProvenance).toEqual(beforeRaw);
    expect(verified.classification.sourceCaseInsensitiveCount).toBe(0);
  });

  test('reports full-verification drift while retaining APPLIED identity classification', async () => {
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const db = liveDb();
    try {
      db.query("UPDATE session_agents SET notes = 'legitimate-later-drift' WHERE id = ?")
        .run(stateModelProject().rows[0]!.id);
    } finally {
      db.close();
    }
    const verified = await verifyStructuredProject({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(verified.identityState).toBe('APPLIED');
    expect(verified.passed).toBe(false);
    expect(verified.violations.join(' ')).toMatch(/drifted field notes/i);
  });

  test('rejects live UUID, schema, target-baseline, and absent-identity mismatches', async () => {
    const cases: Array<{ label: string; mutate: (db: Database) => void; pattern: RegExp }> = [
      {
        label: 'UUID',
        mutate: db => { db.query("UPDATE project_meta SET value = '99999999-9999-4999-8999-999999999999' WHERE key='project_uuid'").run(); },
        pattern: /UUID mismatch/i,
      },
      {
        label: 'schema',
        mutate: db => { db.query('DELETE FROM schema_migrations WHERE version = 10').run(); },
        pattern: /schema version (?:mismatch|9 is below required)/i,
      },
      {
        label: 'target baseline',
        mutate: db => {
          db.query(
            `INSERT INTO session_agents
               (session_id, agent_id, agent_role, task_type, quality_rating, created_at)
             VALUES ('session-state-model-5', 'partner-opus', 'principal-partner', 'extra', 'good', '2026-07-16')`,
          ).run();
        },
        pattern: /CONFLICT/i,
      },
      {
        label: 'GPT absence',
        mutate: db => {
          db.query(
            `INSERT INTO session_agents
               (session_id, agent_id, agent_role, task_type, quality_rating, created_at)
             VALUES ('session-state-model-5', 'partner-gpt', 'principal-partner', 'extra', 'good', '2026-07-16')`,
          ).run();
        },
        pattern: /CONFLICT/i,
      },
    ];
    for (const entry of cases) {
      restoreLiveDatabases();
      const db = liveDb();
      try { entry.mutate(db); } finally { db.close(); }
      await expect(applyProjectIdentity({
        ...authorityOptions(),
        projectName: 'state-model',
        resultDirectory: fixture.resultsDir,
      }), entry.label).rejects.toThrow(entry.pattern);
    }
  });

  test('detects raw-provenance mutation independently of identity success', async () => {
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    const db = liveDb();
    try {
      db.query("UPDATE sessions SET primary_agent = 'tampered' WHERE id = 'session-state-model-1'").run();
    } finally {
      db.close();
    }
    const verified = await verifyStructuredProject({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(verified.identityState).toBe('APPLIED');
    expect(verified.passed).toBe(false);
    expect(verified.violations).toContain('raw provenance projection changed');
  });

  test('requires current immutable apply evidence', async () => {
    await applyProjectIdentity({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    rmSync(fixture.resultsDir, { recursive: true, force: true });
    mkdirSync(fixture.resultsDir);
    const verified = await verifyStructuredProject({
      ...authorityOptions(),
      projectName: 'state-model',
      resultDirectory: fixture.resultsDir,
    });
    expect(verified.passed).toBe(false);
    expect(verified.violations.join(' ')).toMatch(/no current immutable apply result evidence/i);
  });
});
