/**
 * CP-060 Rev12 candidate structured-only migration tests.
 *
 * Every database is a disposable fixture under the OS temp directory. These
 * tests never open an approved production database or the retired Rev11 run.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { SQLQueryBindings } from 'bun:sqlite';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  APPROVED_STRUCTURED_ONLY_PROJECTS,
  STRUCTURED_ONLY_LEGACY_ROLE,
  STRUCTURED_ONLY_PROJECT_ORDER,
  STRUCTURED_ONLY_SESSION_AGENT_FIELDS,
  STRUCTURED_ONLY_SOURCE,
  STRUCTURED_ONLY_TARGET,
  applyStructuredOnlyCohort,
  buildStructuredOnlyPlan,
  classifyStructuredOnlyCohort,
  parseStructuredOnlyPlan,
  rehearseStructuredOnlyCohort,
  rollbackStructuredOnlyCohort,
  serializeStructuredOnlyJson,
  structuredOnlySha256,
  verifyStructuredOnlyCohort,
  writeStructuredOnlyPlanCreateOnly,
  type StructuredOnlyDatabasePaths,
  type StructuredOnlyPlanFile,
  type StructuredOnlyProjectName,
  type StructuredOnlySessionAgentRow,
} from '../../src/migration/agent-identity-structured-only.js';
import {
  STRUCTURED_ONLY_CLI_HELP,
  runStructuredOnlyCli,
} from '../../src/cli/agent-identity-structured-only.js';

const PROTECTED_COUNTS: Record<
  StructuredOnlyProjectName,
  { target: number; gpt: number; fresh: number }
> = {
  'opencode-pr': { target: 1, gpt: 9, fresh: 0 },
  'agentic-design': { target: 0, gpt: 1, fresh: 0 },
  'context-management': { target: 0, gpt: 0, fresh: 1 },
  'state-model': { target: 0, gpt: 2, fresh: 0 },
};

interface Fixture {
  root: string;
  paths: StructuredOnlyDatabasePaths;
  pristine: StructuredOnlyDatabasePaths;
  plan: StructuredOnlyPlanFile;
}

const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function createSchema(db: Database): void {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE project_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      primary_agent TEXT
    ) STRICT;
    CREATE TABLE session_agents (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      agent_id TEXT NOT NULL,
      agent_role TEXT CHECK (agent_role IN (
        'principal','principal-partner','associate','assistant','state-manager','acf-explorer')),
      task_type TEXT,
      task_description TEXT,
      quality_rating TEXT CHECK (quality_rating IN (
        'exceptional','excellent','high','good-high','good','medium-high','medium','low',NULL)),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    ) STRICT;
    CREATE TABLE delegation_events (
      id INTEGER PRIMARY KEY,
      delegation_id TEXT NOT NULL,
      caller_agent_id TEXT NOT NULL,
      callee_agent_id TEXT,
      payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE state_entries (
      id INTEGER PRIMARY KEY,
      entry_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      content TEXT NOT NULL
    ) STRICT;
  `);
}

function runSql(db: Database, sql: string, ...params: SQLQueryBindings[]) {
  const statement = db.prepare(sql);
  try {
    return statement.run(...params);
  } finally {
    statement.finalize();
  }
}

function getSql<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T | null {
  const statement = db.prepare<T, SQLQueryBindings[]>(sql);
  try {
    return statement.get(...params);
  } finally {
    statement.finalize();
  }
}

function insertSessionAgent(
  db: Database,
  input: Omit<StructuredOnlySessionAgentRow, 'id'>,
): number {
  const result = runSql(
    db,
    `INSERT INTO session_agents (
       session_id, agent_id, agent_role, task_type, task_description,
       quality_rating, notes, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    input.session_id,
    input.agent_id,
    input.agent_role,
    input.task_type,
    input.task_description,
    input.quality_rating,
    input.notes,
    input.created_at,
  );
  return Number(result.lastInsertRowid);
}

function createProjectDatabase(path: string, name: StructuredOnlyProjectName): void {
  const approved = APPROVED_STRUCTURED_ONLY_PROJECTS[name];
  const db = new Database(path, { create: true });
  try {
    createSchema(db);
    for (let version = 1; version <= approved.schemaVersion; version += 1) {
      runSql(db, 'INSERT INTO schema_migrations (version, name) VALUES (?, ?)', version, `fixture-${version}`);
    }
    runSql(db, 'INSERT INTO project_meta (key, value) VALUES (?, ?)', 'project_uuid', approved.projectUuid);
    runSql(db, 'INSERT INTO project_meta (key, value) VALUES (?, ?)', 'project_name', name);
    for (let session = 1; session <= 3; session += 1) {
      runSql(
        db,
        'INSERT INTO sessions (id, started_at, primary_agent) VALUES (?, ?, ?)',
        `session-${name}-${session}`,
        `2026-07-0${session}T00:00:00Z`,
        STRUCTURED_ONLY_SOURCE,
      );
    }
    runSql(
      db,
      'INSERT INTO sessions (id, started_at, primary_agent) VALUES (?, ?, ?)',
      `session-${name}-alt`,
      '2026-07-09T00:00:00Z',
      'other-agent',
    );

    for (let index = 0; index < approved.expectedSourceCount; index += 1) {
      insertSessionAgent(db, {
        session_id: `session-${name}-${(index % 3) + 1}`,
        agent_id: STRUCTURED_ONLY_SOURCE,
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: index % 2 === 0 ? 'implementation' : 'review',
        task_description: `${name} source assessment ${index + 1}`,
        quality_rating: index % 2 === 0 ? 'high' : 'excellent',
        notes: `source-note-${index + 1}`,
        created_at: `2026-06-${String((index % 20) + 1).padStart(2, '0')}T00:00:00Z`,
      });
    }

    const protectedCounts = PROTECTED_COUNTS[name];
    for (let index = 0; index < protectedCounts.target; index += 1) {
      insertSessionAgent(db, {
        session_id: `session-${name}-1`,
        agent_id: 'partner-opus',
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'native-target',
        task_description: `${name} native Partner-Opus ${index + 1}`,
        quality_rating: 'excellent',
        notes: `target-protected-${index + 1}`,
        created_at: '2026-07-10T00:00:00Z',
      });
    }
    for (let index = 0; index < protectedCounts.gpt; index += 1) {
      insertSessionAgent(db, {
        session_id: `session-${name}-2`,
        agent_id: 'partner-gpt',
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'gpt-protected',
        task_description: `${name} Partner-GPT ${index + 1}`,
        quality_rating: 'good',
        notes: `gpt-protected-${index + 1}`,
        created_at: `2026-07-${String(index + 1).padStart(2, '0')}T01:00:00Z`,
      });
    }
    for (let index = 0; index < protectedCounts.fresh; index += 1) {
      insertSessionAgent(db, {
        session_id: `session-${name}-3`,
        agent_id: 'principal-partner-fresh',
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'fresh-protected',
        task_description: `${name} Fresh ${index + 1}`,
        quality_rating: 'good',
        notes: `fresh-protected-${index + 1}`,
        created_at: '2026-07-11T00:00:00Z',
      });
    }
    insertSessionAgent(db, {
      session_id: `session-${name}-alt`,
      agent_id: 'associate-gpt',
      agent_role: 'associate',
      task_type: 'unrelated',
      task_description: 'Unrelated assessment',
      quality_rating: 'medium',
      notes: 'must remain unchanged',
      created_at: '2026-07-12T00:00:00Z',
    });
    runSql(
      db,
      'INSERT INTO delegation_events (delegation_id, caller_agent_id, callee_agent_id, payload) VALUES (?, ?, ?, ?)',
      `delegation-${name}`,
      STRUCTURED_ONLY_SOURCE,
      STRUCTURED_ONLY_SOURCE,
      'raw-runtime-provenance',
    );
    runSql(
      db,
      'INSERT INTO state_entries (entry_id, actor_id, content) VALUES (?, ?, ?)',
      `${approved.projectUuid}:1`,
      STRUCTURED_ONLY_SOURCE,
      'raw-state-provenance',
    );
  } finally {
    db.close();
  }
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'sams-structured-only-'));
  roots.push(root);
  const dbDir = join(root, 'db');
  const pristineDir = join(root, 'pristine');
  mkdirSync(dbDir);
  mkdirSync(pristineDir);
  const paths = {} as StructuredOnlyDatabasePaths;
  const pristine = {} as StructuredOnlyDatabasePaths;
  for (const name of STRUCTURED_ONLY_PROJECT_ORDER) {
    paths[name] = join(dbDir, `${name}.db`);
    pristine[name] = join(pristineDir, `${name}.db`);
    createProjectDatabase(paths[name], name);
    copyFileSync(paths[name], pristine[name]);
  }
  const plan = buildStructuredOnlyPlan({ mode: 'fixture', paths });
  return { root, paths, pristine, plan };
}

function removeSidecars(path: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { if (existsSync(`${path}${suffix}`)) unlinkSync(`${path}${suffix}`); } catch { /* best effort */ }
  }
}

function restoreFixture(fixture: Fixture): void {
  for (const name of STRUCTURED_ONLY_PROJECT_ORDER) {
    removeSidecars(fixture.paths[name]);
    copyFileSync(fixture.pristine[name], fixture.paths[name]);
    removeSidecars(fixture.paths[name]);
  }
}

function openFixture(fixture: Fixture, name: StructuredOnlyProjectName): Database {
  return new Database(fixture.paths[name], { create: false, readwrite: true });
}

function projectPlan(fixture: Fixture, name: StructuredOnlyProjectName) {
  const project = fixture.plan.artifact.payload.projects.find(candidate => candidate.project_name === name);
  if (!project) throw new Error(`Missing fixture project ${name}`);
  return project;
}

function classify(fixture: Fixture) {
  return classifyStructuredOnlyCohort({
    plan: fixture.plan,
    approvedPlanSha256: fixture.plan.sha256,
    mode: 'fixture',
    paths: fixture.paths,
  });
}

function resultPath(fixture: Fixture, name: string): string {
  return join(fixture.root, name);
}

function queryRows(db: Database, table: string): Record<string, unknown>[] {
  const statement = db.prepare<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY rowid`);
  try {
    return statement.all();
  } finally {
    statement.finalize();
  }
}

describe('structured-only authority and plan/preimage', () => {
  test('pins exact four-project paths/UUIDs/counts and state-model-last order', () => {
    expect(STRUCTURED_ONLY_PROJECT_ORDER).toEqual([
      'opencode-pr',
      'agentic-design',
      'context-management',
      'state-model',
    ]);
    expect(STRUCTURED_ONLY_PROJECT_ORDER.at(-1)).toBe('state-model');
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS['state-model'].expectedSourceCount).toBe(35);
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS['opencode-pr'].expectedSourceCount).toBe(22);
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS['context-management'].expectedSourceCount).toBe(78);
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS['agentic-design'].expectedSourceCount).toBe(3);
    expect(Object.values(APPROVED_STRUCTURED_ONLY_PROJECTS)
      .reduce((sum, project) => sum + project.expectedSourceCount, 0)).toBe(138);
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS['opencode-pr'].projectUuid)
      .toBe('366f6a09-9684-4401-ae1b-fc4ff01a1173');
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS['state-model'].dbPath)
      .toBe(String.raw`C:\ai-work\DTD\state-model\.state\sams.db`);

    // Independent literal authority table: do not derive expected values from
    // the implementation constants this test is validating.
    expect(APPROVED_STRUCTURED_ONLY_PROJECTS).toEqual({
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
    });
  });

  test('builds one compact canonical row-level preimage with a verified digest', () => {
    const fixture = makeFixture();
    expect(fixture.plan.artifact.payload.total_source_count).toBe(138);
    expect(fixture.plan.artifact.payload.recovery_scope)
      .toBe('migration-and-protected-session_agents-rows');
    expect(fixture.plan.artifact.payload.projects.map(project => project.project_name))
      .toEqual([...STRUCTURED_ONLY_PROJECT_ORDER]);
    expect(fixture.plan.artifact.payload.projects.reduce(
      (sum, project) => sum + project.source_rows.length,
      0,
    )).toBe(138);
    expect(fixture.plan.artifact.payload.projects.reduce(
      (sum, project) => sum + project.protected_rows.length,
      0,
    )).toBe(14);
    expect(parseStructuredOnlyPlan(fixture.plan.bytes).sha256).toBe(fixture.plan.sha256);
    expect(structuredOnlySha256(serializeStructuredOnlyJson(fixture.plan.artifact.payload)))
      .toBe(fixture.plan.artifact.payload_sha256);
    const text = new TextDecoder().decode(fixture.plan.bytes).toLowerCase();
    expect(text).not.toContain('semantic_plan');
    expect(text).not.toContain('snapshot');
    expect(text).not.toContain('federation');
    expect(text).not.toContain('documentary');
    expect(text).not.toContain('runtime_package');
  });

  test('publishes plan create-only and rejects tampered/noncanonical authority', () => {
    const fixture = makeFixture();
    const path = resultPath(fixture, 'plan.json');
    const written = writeStructuredOnlyPlanCreateOnly(path, fixture.plan);
    expect(written.sha256).toBe(fixture.plan.sha256);
    expect(() => writeStructuredOnlyPlanCreateOnly(path, fixture.plan)).toThrow(/already exists/i);

    const tampered = structuredClone(fixture.plan.artifact);
    tampered.payload.projects[0]!.db_path = String.raw`C:\wrong\sams.db`;
    expect(() => parseStructuredOnlyPlan(serializeStructuredOnlyJson(tampered))).toThrow(/approved path/i);

    const digestTampered = structuredClone(fixture.plan.artifact);
    digestTampered.payload_sha256 = '0'.repeat(64);
    expect(() => parseStructuredOnlyPlan(serializeStructuredOnlyJson(digestTampered))).toThrow(/digest/i);

    const noncanonical = new TextEncoder().encode(JSON.stringify(fixture.plan.artifact) + '\n');
    expect(() => parseStructuredOnlyPlan(noncanonical)).toThrow(/canonical/i);
  });

  test('fresh planning captures every newly existing Partner-GPT row', () => {
    const fixture = makeFixture();
    const db = openFixture(fixture, 'state-model');
    try {
      insertSessionAgent(db, {
        session_id: 'session-state-model-alt',
        agent_id: 'partner-gpt',
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'new-gpt',
        task_description: 'Legitimate later Partner-GPT assessment',
        quality_rating: 'good',
        notes: 'must be captured and protected',
        created_at: '2026-07-14T00:00:00Z',
      });
    } finally {
      db.close();
    }
    const refreshed = buildStructuredOnlyPlan({ mode: 'fixture', paths: fixture.paths });
    const stateModel = refreshed.artifact.payload.projects.find(project => project.project_name === 'state-model')!;
    expect(stateModel.protected_identity_counts['partner-gpt']).toBe(3);
    expect(stateModel.protected_rows.filter(row => row.agent_id === 'partner-gpt')).toHaveLength(3);
  });

  test('fresh planning fails closed on source count drift and every protected/source case variant', () => {
    const fixture = makeFixture();
    const sourceId = projectPlan(fixture, 'state-model').source_rows[0]!.id;
    let db = openFixture(fixture, 'state-model');
    try { runSql(db, 'DELETE FROM session_agents WHERE id=?', sourceId); } finally { db.close(); }
    expect(() => buildStructuredOnlyPlan({ mode: 'fixture', paths: fixture.paths }))
      .toThrow(/source count drift/i);

    restoreFixture(fixture);
    db = openFixture(fixture, 'state-model');
    try {
      insertSessionAgent(db, {
        session_id: 'session-state-model-alt',
        agent_id: STRUCTURED_ONLY_SOURCE,
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'extra',
        task_description: 'extra source drift',
        quality_rating: 'good',
        notes: 'extra',
        created_at: '2026-07-14T00:00:00Z',
      });
    } finally { db.close(); }
    expect(() => buildStructuredOnlyPlan({ mode: 'fixture', paths: fixture.paths }))
      .toThrow(/source count drift/i);

    const variants: Array<{ project: StructuredOnlyProjectName; exact: string; variant: string }> = [
      { project: 'state-model', exact: STRUCTURED_ONLY_SOURCE, variant: 'Principal-Partner' },
      { project: 'opencode-pr', exact: 'partner-opus', variant: 'Partner-Opus' },
      { project: 'state-model', exact: 'partner-gpt', variant: 'Partner-GPT' },
      { project: 'context-management', exact: 'principal-partner-fresh', variant: 'Principal-Partner-Fresh' },
    ];
    for (const entry of variants) {
      restoreFixture(fixture);
      db = openFixture(fixture, entry.project);
      try {
        const id = getSql<{ id: number }>(
          db,
          'SELECT id FROM session_agents WHERE agent_id=? COLLATE BINARY ORDER BY id LIMIT 1',
          entry.exact,
        )!.id;
        runSql(db, 'UPDATE session_agents SET agent_id=? WHERE id=?', entry.variant, id);
      } finally { db.close(); }
      expect(() => buildStructuredOnlyPlan({ mode: 'fixture', paths: fixture.paths }), entry.exact)
        .toThrow(/case variant/i);
    }
  });
});

describe('classification, exact mutation, rollback, and restart', () => {
  test('rehearses all four shapes through apply/verify/rollback/verify/reapply', () => {
    const fixture = makeFixture();
    const rehearsed = rehearseStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      paths: fixture.paths,
      resultPath: resultPath(fixture, 'rehearsal.json'),
    });
    expect(rehearsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    const lifecycle = (rehearsed.value.payload as Record<string, unknown>).lifecycle as Record<string, any>;
    expect(lifecycle.initial.state).toBe('PENDING');
    expect(lifecycle.applied.state).toBe('APPLIED');
    expect(lifecycle.rolled_back.state).toBe('PENDING');
    expect(lifecycle.reapplied.state).toBe('APPLIED');
    expect(lifecycle.apply_records.map((record: any) => record.project_name))
      .toEqual([...STRUCTURED_ONLY_PROJECT_ORDER]);
    expect(lifecycle.rollback_records.map((record: any) => record.project_name))
      .toEqual([...STRUCTURED_ONLY_PROJECT_ORDER].reverse());
  });

  test('applies idempotently, verifies, rolls back exactly, verifies, and reapplies', () => {
    const fixture = makeFixture();
    const base = {
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture' as const,
      paths: fixture.paths,
    };
    expect(classify(fixture).state).toBe('PENDING');
    const first = applyStructuredOnlyCohort({
      ...base,
      writersPaused: false,
      resultPath: resultPath(fixture, 'apply-1.json'),
    });
    const firstRecords = (first.value.payload as Record<string, any>).records;
    expect(firstRecords.map((record: any) => record.project_name)).toEqual([...STRUCTURED_ONLY_PROJECT_ORDER]);
    expect(firstRecords.every((record: any) => record.outcome === 'APPLIED')).toBe(true);
    expect(verifyStructuredOnlyCohort({ ...base, expectedState: 'APPLIED', writersPaused: false }).passed).toBe(true);

    const second = applyStructuredOnlyCohort({
      ...base,
      writersPaused: false,
      resultPath: resultPath(fixture, 'apply-2.json'),
    });
    expect((second.value.payload as Record<string, any>).records
      .every((record: any) => record.outcome === 'SKIPPED_APPLIED')).toBe(true);

    const rollback = rollbackStructuredOnlyCohort({
      ...base,
      writersPaused: false,
      resultPath: resultPath(fixture, 'rollback.json'),
    });
    expect((rollback.value.payload as Record<string, any>).records
      .every((record: any) => record.outcome === 'ROLLED_BACK')).toBe(true);
    expect(verifyStructuredOnlyCohort({ ...base, expectedState: 'PENDING', writersPaused: false }).passed).toBe(true);

    applyStructuredOnlyCohort({
      ...base,
      writersPaused: false,
      resultPath: resultPath(fixture, 'reapply.json'),
    });
    expect(verifyStructuredOnlyCohort({ ...base, expectedState: 'APPLIED', writersPaused: false }).passed).toBe(true);
  });

  test('resumes a partial cohort by independently skipping verified APPLIED projects', () => {
    const fixture = makeFixture();
    for (const name of ['opencode-pr', 'agentic-design'] as const) {
      const project = projectPlan(fixture, name);
      const db = openFixture(fixture, name);
      try {
        const placeholders = project.source_rows.map(() => '?').join(', ');
        runSql(
          db,
          `UPDATE session_agents SET agent_id=? WHERE id IN (${placeholders})`,
          STRUCTURED_ONLY_TARGET,
          ...project.source_rows.map(row => row.id),
        );
      } finally {
        db.close();
      }
    }
    expect(classify(fixture).state).toBe('PARTIAL');
    const result = applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'partial-resume.json'),
    });
    const records = (result.value.payload as Record<string, any>).records;
    expect(records.map((record: any) => record.outcome)).toEqual([
      'SKIPPED_APPLIED',
      'SKIPPED_APPLIED',
      'APPLIED',
      'APPLIED',
    ]);
    expect(classify(fixture).state).toBe('APPLIED');
  });

  test('stops before any project write when one project is row-partial CONFLICT', () => {
    const fixture = makeFixture();
    const stateProject = projectPlan(fixture, 'state-model');
    const db = openFixture(fixture, 'state-model');
    try {
      runSql(
        db,
        'UPDATE session_agents SET agent_id=? WHERE id=?',
        STRUCTURED_ONLY_TARGET,
        stateProject.source_rows[0]!.id,
      );
    } finally {
      db.close();
    }
    expect(classify(fixture).state).toBe('CONFLICT');
    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'must-not-write.json'),
    })).toThrow(/CONFLICT/i);
    const opencode = classify(fixture).projects.find(project => project.project_name === 'opencode-pr')!;
    expect(opencode.state).toBe('PENDING');
  });

  test('rejects an out-of-order APPLIED project so state-model-last is enforced across restarts', () => {
    const fixture = makeFixture();
    const project = projectPlan(fixture, 'state-model');
    const db = openFixture(fixture, 'state-model');
    try {
      const placeholders = project.source_rows.map(() => '?').join(', ');
      runSql(
        db,
        `UPDATE session_agents SET agent_id=? WHERE id IN (${placeholders})`,
        STRUCTURED_ONLY_TARGET,
        ...project.source_rows.map(row => row.id),
      );
    } finally { db.close(); }
    const state = classify(fixture);
    expect(state.projects.every(item => item.state !== 'CONFLICT')).toBe(true);
    expect(state.state).toBe('CONFLICT');
    expect(state.reasons.join(' ')).toMatch(/APPLIED-prefix\/PENDING-suffix/i);
    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'out-of-order.json'),
    })).toThrow(/cohort CONFLICT/i);
  });

  test('restarts a partial reverse-order rollback and repeated rollback is idempotent', () => {
    const fixture = makeFixture();
    const base = {
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture' as const,
      paths: fixture.paths,
      writersPaused: false,
    };
    applyStructuredOnlyCohort({ ...base, resultPath: resultPath(fixture, 'rollback-seed.json') });
    expect(() => rollbackStructuredOnlyCohort({
      ...base,
      resultPath: resultPath(fixture, 'rollback-interrupted.json'),
      testHooks: {
        afterUpdateBeforePostcheck: project => {
          if (project === 'context-management') throw new Error('rollback interruption');
        },
      },
    })).toThrow(/rollback interruption/i);
    expect(classify(fixture).state).toBe('PARTIAL');

    const resumed = rollbackStructuredOnlyCohort({
      ...base,
      resultPath: resultPath(fixture, 'rollback-resumed.json'),
    });
    expect((resumed.value.payload as Record<string, any>).records.map((record: any) => record.outcome))
      .toEqual(['SKIPPED_PENDING', 'ROLLED_BACK', 'ROLLED_BACK', 'ROLLED_BACK']);
    expect(classify(fixture).state).toBe('PENDING');

    const repeated = rollbackStructuredOnlyCohort({
      ...base,
      resultPath: resultPath(fixture, 'rollback-repeated.json'),
    });
    expect((repeated.value.payload as Record<string, any>).records
      .every((record: any) => record.outcome === 'SKIPPED_PENDING')).toBe(true);
  });

  test('changes only planned agent_id fields and preserves all raw/protected/unrelated evidence', () => {
    const fixture = makeFixture();
    const before = new Map<StructuredOnlyProjectName, {
      agents: Record<string, unknown>[];
      delegations: Record<string, unknown>[];
      state: Record<string, unknown>[];
    }>();
    for (const name of STRUCTURED_ONLY_PROJECT_ORDER) {
      const db = openFixture(fixture, name);
      try {
        before.set(name, {
          agents: queryRows(db, 'session_agents'),
          delegations: queryRows(db, 'delegation_events'),
          state: queryRows(db, 'state_entries'),
        });
      } finally {
        db.close();
      }
    }
    applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'preservation.json'),
    });
    for (const name of STRUCTURED_ONLY_PROJECT_ORDER) {
      const db = openFixture(fixture, name);
      try {
        const afterAgents = queryRows(db, 'session_agents');
        const old = before.get(name)!;
        const plannedIds = new Set(projectPlan(fixture, name).source_rows.map(row => row.id));
        expect(afterAgents).toHaveLength(old.agents.length);
        for (let index = 0; index < old.agents.length; index += 1) {
          const beforeRow = old.agents[index]!;
          const afterRow = afterAgents[index]!;
          for (const field of STRUCTURED_ONLY_SESSION_AGENT_FIELDS) {
            if (field === 'agent_id' && plannedIds.has(Number(beforeRow.id))) {
              expect(afterRow[field], `${name}:${beforeRow.id}:${field}`).toBe(STRUCTURED_ONLY_TARGET);
            } else {
              expect(afterRow[field], `${name}:${beforeRow.id}:${field}`).toEqual(beforeRow[field]);
            }
          }
        }
        expect(queryRows(db, 'delegation_events')).toEqual(old.delegations);
        expect(queryRows(db, 'state_entries')).toEqual(old.state);
      } finally {
        db.close();
      }
    }
  });
});

describe('fail-closed drift and boundary guards', () => {
  test('rejects case variants of source, target, Partner-GPT, and Fresh', () => {
    const fixture = makeFixture();
    const cases: Array<{
      project: StructuredOnlyProjectName;
      exact: string;
      variant: string;
    }> = [
      { project: 'state-model', exact: STRUCTURED_ONLY_SOURCE, variant: 'Principal-Partner' },
      { project: 'opencode-pr', exact: 'partner-opus', variant: 'Partner-Opus' },
      { project: 'state-model', exact: 'partner-gpt', variant: 'Partner-GPT' },
      { project: 'context-management', exact: 'principal-partner-fresh', variant: 'Principal-Partner-Fresh' },
    ];
    for (const entry of cases) {
      restoreFixture(fixture);
      const db = openFixture(fixture, entry.project);
      try {
        const id = getSql<{ id: number }>(
          db,
          'SELECT id FROM session_agents WHERE agent_id=? COLLATE BINARY ORDER BY id LIMIT 1',
          entry.exact,
        )!.id;
        runSql(db, 'UPDATE session_agents SET agent_id=? WHERE id=?', entry.variant, id);
      } finally {
        db.close();
      }
      const project = classify(fixture).projects.find(candidate => candidate.project_name === entry.project)!;
      expect(project.state, entry.exact).toBe('CONFLICT');
      expect(project.reasons.join(' '), entry.exact).toMatch(/case variants|drift|missing/i);
    }
  });

  test('rejects independent drift in all nine migration-row fields', () => {
    const fixture = makeFixture();
    const first = projectPlan(fixture, 'state-model').source_rows[0]!;
    const cases: Array<{ field: string; sql: string }> = [
      { field: 'id', sql: 'UPDATE session_agents SET id=999999 WHERE id=?' },
      { field: 'session_id', sql: "UPDATE session_agents SET session_id='session-state-model-alt' WHERE id=?" },
      { field: 'agent_id', sql: "UPDATE session_agents SET agent_id='other-agent' WHERE id=?" },
      { field: 'agent_role', sql: "UPDATE session_agents SET agent_role='assistant' WHERE id=?" },
      { field: 'task_type', sql: "UPDATE session_agents SET task_type='changed' WHERE id=?" },
      { field: 'task_description', sql: "UPDATE session_agents SET task_description='changed' WHERE id=?" },
      { field: 'quality_rating', sql: "UPDATE session_agents SET quality_rating='medium' WHERE id=?" },
      { field: 'notes', sql: "UPDATE session_agents SET notes='changed' WHERE id=?" },
      { field: 'created_at', sql: "UPDATE session_agents SET created_at='2099-01-01T00:00:00Z' WHERE id=?" },
    ];
    for (const entry of cases) {
      restoreFixture(fixture);
      const db = openFixture(fixture, 'state-model');
      try { runSql(db, entry.sql, first.id); } finally { db.close(); }
      const state = classify(fixture).projects.find(project => project.project_name === 'state-model')!;
      expect(state.state, entry.field).toBe('CONFLICT');
    }
  });

  test('rejects independent drift in all nine protected-row fields', () => {
    const fixture = makeFixture();
    const first = projectPlan(fixture, 'opencode-pr').protected_rows
      .find(row => row.agent_id === 'partner-opus')!;
    const cases: Array<{ field: string; sql: string }> = [
      { field: 'id', sql: 'UPDATE session_agents SET id=999998 WHERE id=?' },
      { field: 'session_id', sql: "UPDATE session_agents SET session_id='session-opencode-pr-alt' WHERE id=?" },
      { field: 'agent_id', sql: "UPDATE session_agents SET agent_id='other-agent' WHERE id=?" },
      { field: 'agent_role', sql: "UPDATE session_agents SET agent_role='assistant' WHERE id=?" },
      { field: 'task_type', sql: "UPDATE session_agents SET task_type='changed' WHERE id=?" },
      { field: 'task_description', sql: "UPDATE session_agents SET task_description='changed' WHERE id=?" },
      { field: 'quality_rating', sql: "UPDATE session_agents SET quality_rating='medium' WHERE id=?" },
      { field: 'notes', sql: "UPDATE session_agents SET notes='changed' WHERE id=?" },
      { field: 'created_at', sql: "UPDATE session_agents SET created_at='2099-01-01T00:00:00Z' WHERE id=?" },
    ];
    for (const entry of cases) {
      restoreFixture(fixture);
      const db = openFixture(fixture, 'opencode-pr');
      try { runSql(db, entry.sql, first.id); } finally { db.close(); }
      const state = classify(fixture).projects.find(project => project.project_name === 'opencode-pr')!;
      expect(state.state, entry.field).toBe('CONFLICT');
      expect(state.protected_rows_verified, entry.field).toBe(false);
    }
  });

  test('rejects protected-row addition and source-count deletion/addition', () => {
    const fixture = makeFixture();
    let db = openFixture(fixture, 'state-model');
    try {
      insertSessionAgent(db, {
        session_id: 'session-state-model-alt',
        agent_id: 'partner-gpt',
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'late',
        task_description: 'late protected drift',
        quality_rating: 'good',
        notes: 'drift',
        created_at: '2026-07-14T00:00:00Z',
      });
    } finally { db.close(); }
    expect(classify(fixture).state).toBe('CONFLICT');

    restoreFixture(fixture);
    db = openFixture(fixture, 'state-model');
    try {
      runSql(
        db,
        'DELETE FROM session_agents WHERE id=?',
        projectPlan(fixture, 'state-model').source_rows[0]!.id,
      );
    } finally { db.close(); }
    expect(classify(fixture).state).toBe('CONFLICT');

    restoreFixture(fixture);
    db = openFixture(fixture, 'state-model');
    try {
      insertSessionAgent(db, {
        session_id: 'session-state-model-alt',
        agent_id: STRUCTURED_ONLY_SOURCE,
        agent_role: STRUCTURED_ONLY_LEGACY_ROLE,
        task_type: 'extra-source',
        task_description: 'count drift',
        quality_rating: 'good',
        notes: 'drift',
        created_at: '2026-07-14T00:00:00Z',
      });
    } finally { db.close(); }
    expect(classify(fixture).state).toBe('CONFLICT');
  });

  test('rejects wrong UUID, schema version, project/path mapping, and plan count', () => {
    const fixture = makeFixture();
    let db = openFixture(fixture, 'state-model');
    try {
      runSql(
        db,
        "UPDATE project_meta SET value='99999999-9999-4999-8999-999999999999' WHERE key='project_uuid'",
      );
    } finally { db.close(); }
    expect(() => classify(fixture)).toThrow(/UUID mismatch/i);

    restoreFixture(fixture);
    db = openFixture(fixture, 'state-model');
    try { runSql(db, 'DELETE FROM schema_migrations WHERE version=10'); } finally { db.close(); }
    expect(() => classify(fixture)).toThrow(/schema version mismatch/i);

    restoreFixture(fixture);
    const swapped = { ...fixture.paths, 'state-model': fixture.paths['opencode-pr'] };
    expect(() => classifyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: swapped,
    })).toThrow(/UUID mismatch|project name mismatch/i);

    const countTamper = structuredClone(fixture.plan.artifact);
    countTamper.payload.projects.find(project => project.project_name === 'state-model')!
      .expected_source_count = 34;
    expect(() => parseStructuredOnlyPlan(serializeStructuredOnlyJson(countTamper))).toThrow(/approved path\/UUID\/schema\/count/i);
  });
});

describe('transaction failure, result immutability, and handle release', () => {
  test('rejects hard-link fixture aliases before rehearsal can open them writable', () => {
    const fixture = makeFixture();
    const alias = join(fixture.root, 'state-model-hardlink.db');
    linkSync(fixture.paths['state-model'], alias);
    const paths = { ...fixture.paths, 'state-model': alias };
    expect(() => classifyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths,
    })).toThrow(/single-link disposable file/i);
    unlinkSync(alias);
  });

  test('rejects in-memory plan mutation even when original bytes and digest are retained', () => {
    const fixture = makeFixture();
    const mutations: Array<(plan: StructuredOnlyPlanFile) => void> = [
      plan => { plan.artifact.payload.operation_order.reverse(); },
      plan => { plan.artifact.payload.projects[0]!.source_rows[0]!.notes = 'post-approval source drift'; },
      plan => { plan.artifact.payload.projects[0]!.protected_rows[0]!.notes = 'post-approval protected drift'; },
    ];
    for (const [index, mutate] of mutations.entries()) {
      const divergent: StructuredOnlyPlanFile = {
        artifact: structuredClone(fixture.plan.artifact),
        bytes: fixture.plan.bytes.slice(),
        sha256: fixture.plan.sha256,
      };
      mutate(divergent);
      expect(() => applyStructuredOnlyCohort({
        plan: divergent,
        approvedPlanSha256: fixture.plan.sha256,
        mode: 'fixture',
        paths: fixture.paths,
        writersPaused: false,
        resultPath: resultPath(fixture, `mutated-${index}.json`),
      })).toThrow(/in-memory artifact diverge/i);
      expect(classify(fixture).state).toBe('PENDING');
    }
  });

  test('detects and rolls back successful trigger side effects outside the planned UPDATE', () => {
    const fixture = makeFixture();
    const db = openFixture(fixture, 'opencode-pr');
    const before = getSql<{ count: number }>(db, 'SELECT COUNT(*) AS count FROM state_entries')!.count;
    try {
      db.exec(`CREATE TRIGGER structured_only_side_effect
        AFTER UPDATE OF agent_id ON session_agents
        BEGIN
          INSERT INTO state_entries (entry_id, actor_id, content)
          VALUES ('trigger-' || NEW.id, NEW.agent_id, 'forbidden auxiliary write');
        END;`);
    } finally { db.close(); }
    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'trigger-side-effect.json'),
    })).toThrow(/changed \d+ rows|total database changes|side effects/i);
    expect(classify(fixture).state).toBe('PENDING');
    const afterDb = openFixture(fixture, 'opencode-pr');
    try {
      expect(getSql<{ count: number }>(afterDb, 'SELECT COUNT(*) AS count FROM state_entries')!.count)
        .toBe(before);
    } finally { afterDb.close(); }
  });

  test('rolls back an injected crash between UPDATE and postcheck', () => {
    const fixture = makeFixture();
    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'crash.json'),
      testHooks: {
        afterUpdateBeforePostcheck: project => {
          if (project === 'opencode-pr') throw new Error('injected crash');
        },
      },
    })).toThrow(/injected crash/i);
    expect(classify(fixture).state).toBe('PENDING');
  });

  test('rolls back the complete transaction when a trigger aborts a later row', () => {
    const fixture = makeFixture();
    const project = projectPlan(fixture, 'opencode-pr');
    const db = openFixture(fixture, 'opencode-pr');
    try {
      db.exec(`CREATE TRIGGER abort_structured_only
        BEFORE UPDATE OF agent_id ON session_agents
        WHEN OLD.id = ${project.source_rows[1]!.id}
        BEGIN SELECT RAISE(ABORT, 'trigger rollback'); END;`);
    } finally {
      db.close();
    }
    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'trigger.json'),
    })).toThrow(/trigger rollback/i);
    expect(classify(fixture).state).toBe('PENDING');
  });

  test('an existing result path fails before mutation and results never overwrite', () => {
    const fixture = makeFixture();
    const path = resultPath(fixture, 'existing.json');
    writeFileSync(path, 'historical evidence');
    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: path,
    })).toThrow(/already exists/i);
    expect(classify(fixture).state).toBe('PENDING');
    expect(readFileSync(path, 'utf8')).toBe('historical evidence');
  });

  test('releases file handles after verification and failed transaction', () => {
    const fixture = makeFixture();
    classify(fixture);
    const path = fixture.paths['state-model'];
    const moved = `${path}.moved`;
    renameSync(path, moved);
    renameSync(moved, path);

    expect(() => applyStructuredOnlyCohort({
      plan: fixture.plan,
      approvedPlanSha256: fixture.plan.sha256,
      mode: 'fixture',
      paths: fixture.paths,
      writersPaused: false,
      resultPath: resultPath(fixture, 'handle-failure.json'),
      testHooks: { afterUpdateBeforePostcheck: () => { throw new Error('release me'); } },
    })).toThrow(/release me/i);
    const opencodePath = fixture.paths['opencode-pr'];
    const opencodeMoved = `${opencodePath}.moved`;
    renameSync(opencodePath, opencodeMoved);
    renameSync(opencodeMoved, opencodePath);
  });
});

describe('private CLI boundary', () => {
  test('documents state-model-last, targeted pause, retry, and retired semantic authority', () => {
    expect(STRUCTURED_ONLY_CLI_HELP).toContain(
      'opencode-pr -> agentic-design -> context-management -> state-model',
    );
    expect(STRUCTURED_ONLY_CLI_HELP).toContain('state-model is deliberately last');
    expect(STRUCTURED_ONLY_CLI_HELP).toContain('Pause only writers');
    expect(STRUCTURED_ONLY_CLI_HELP).toContain('there is no one-shot prohibition');
    expect(STRUCTURED_ONLY_CLI_HELP).toContain('No semantic digest');
  });

  test('rejects production apply/rollback without exact live and writer-pause gates before plan read', () => {
    const nonexistentPlan = join(tmpdir(), 'must-not-be-read-structured-only-plan.json');
    expect(() => runStructuredOnlyCli([
      'apply',
      '--writers-paused',
      '--plan', nonexistentPlan,
      '--approved-plan-sha256', '0'.repeat(64),
      '--result', join(tmpdir(), 'never.json'),
    ], { write: () => {} })).toThrow(/--live/i);
    expect(() => runStructuredOnlyCli([
      'rollback',
      '--live',
      '--plan', nonexistentPlan,
      '--approved-plan-sha256', '0'.repeat(64),
      '--result', join(tmpdir(), 'never.json'),
    ], { write: () => {} })).toThrow(/--writers-paused/i);
    expect(() => runStructuredOnlyCli([
      'verify',
      '--live',
      '--plan', nonexistentPlan,
      '--approved-plan-sha256', '0'.repeat(64),
      '--expected', 'APPLIED',
      '--result', join(tmpdir(), 'never.json'),
    ], { write: () => {} })).toThrow(/--writers-paused/i);
    expect(() => runStructuredOnlyCli(['semantic', '--live'], { write: () => {} }))
      .toThrow(/Expected one structured-only command/i);
  });

  test('runs the rehearsal command only against disposable project-name fixtures', () => {
    const fixture = makeFixture();
    const planPath = resultPath(fixture, 'cli-plan.json');
    writeStructuredOnlyPlanCreateOnly(planPath, fixture.plan);
    const fixtureDir = join(fixture.root, 'cli-fixtures');
    mkdirSync(fixtureDir);
    for (const name of STRUCTURED_ONLY_PROJECT_ORDER) {
      copyFileSync(fixture.paths[name], join(fixtureDir, `${name}.db`));
    }
    const output: string[] = [];
    const result = runStructuredOnlyCli([
      'rehearse',
      '--plan', planPath,
      '--approved-plan-sha256', fixture.plan.sha256,
      '--fixture-dir', fixtureDir,
      '--result', resultPath(fixture, 'cli-rehearsal.json'),
    ], { write: line => output.push(line) }) as { sha256: string };
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(output.join('\n')).toContain('rehearse');
  });
});
