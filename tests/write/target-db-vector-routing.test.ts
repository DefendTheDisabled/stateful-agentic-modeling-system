/**
 * CP-stm-080 Part C audit follow-up S-2 — `openTargetDb` must load sqlite-vec.
 *
 * Every `target_project` write — cross-project, AND one naming its own project — is routed by
 * `writeEntry` / `updateEntry` / `supersedeEntry` through `resolveTargetProject` (federation)
 * and `openTargetDb`, which opens its OWN cached connection. Before the fix that connection never
 * loaded vec0, so every vector write through it failed: the source of the live false-complete
 * population. These tests drive the REAL routing (input.target_project + a real federation
 * registry + real project databases built by the plugin's own initialization path); nothing calls
 * a writer on a hand-built module-less connection.
 *
 * Routing is deliberately NOT shortcut for a self-targeted write: it keeps its distinct target
 * connection and existing metadata (the routing-preservation control pins that). CP-stm-082
 * excludes self-notifications without changing this routing or vector behavior.
 *
 * Observation without module mocks: a pass-through wrapper on `Database.prototype` records, per
 * connection, every exec/run/query/prepare/loadExtension call (outermost call only) and any error
 * it threw, and is restored after each test. In the failed-load cases the same wrapper makes the
 * load GENUINELY fail by handing SQLite a path that does not exist — the real
 * `sqlite3_load_extension` failure, caught by `loadExtensions` exactly as a missing extension is.
 *
 * Each native happy test hard-requires vec0 (`vecLoaded === true`); nothing skips or returns early.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions, openDatabase } from '../../src/core/database.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { samsDebug } from '../../src/core/debug.js';
import {
  closeCachedTargetDbs,
  openFederation,
  registerProject,
  resolveTargetProject,
} from '../../src/core/federation.js';
import type { EmbeddingProvider, SessionContext } from '../../src/types.js';
import { cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { GPU_ATTR, ProvenanceMockEmbeddingProvider } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

// ─── Instrumentation: pass-through Database.prototype wrapper ──────────

type DbOp = 'loadExtension' | 'exec' | 'run' | 'query' | 'prepare';

interface DbEvent {
  conn: Database;
  op: DbOp;
  sql: string | null;
  error: string | null;
}

interface Instrumentation {
  events: DbEvent[];
  restore: () => void;
}

const WRAPPED_OPS: DbOp[] = ['loadExtension', 'exec', 'run', 'query', 'prepare'];

/**
 * Record every outermost Database call. With `failLoadPath`, loadExtension is forwarded to the
 * REAL loader with that (nonexistent) path instead, so SQLite itself fails the load.
 *
 * `open` names connections already open when instrumentation starts. watchStatements
 * (core/slow-statement.ts) gives each connection it watches its own exec/run/query/prepare, bound
 * to the prototype's methods when the connection opens, so a prototype wrapper never sees those
 * connections' calls; their own methods are wrapped as well, and restored with the prototype.
 */
function instrumentDatabase(options: { failLoadPath?: string; failSourceLookup?: Database; open?: Database[] } = {}): Instrumentation {
  const proto = Database.prototype as unknown as Record<DbOp, (...args: unknown[]) => unknown>;
  const originals = Object.fromEntries(WRAPPED_OPS.map(op => [op, proto[op]])) as Record<DbOp, (...args: unknown[]) => unknown>;
  const events: DbEvent[] = [];
  const restoreOwn: (() => void)[] = [];
  let depth = 0;
  const wrap = (op: DbOp, original: (...args: unknown[]) => unknown) => function (this: Database, ...args: unknown[]) {
    const outermost = depth === 0;
    const event: DbEvent = { conn: this, op, sql: typeof args[0] === 'string' ? args[0] : null, error: null };
    if (outermost) events.push(event);
    depth++;
    try {
      if (op === 'query' && this === options.failSourceLookup
        && event.sql?.includes("SELECT value FROM project_meta WHERE key = 'project_uuid'")) {
        throw new Error('forced post-commit source identity lookup failure');
      }
      if (op === 'loadExtension' && options.failLoadPath !== undefined) {
        return original.call(this, options.failLoadPath);
      }
      return original.apply(this, args);
    } catch (err) {
      event.error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      depth--;
    }
  };
  for (const op of WRAPPED_OPS) proto[op] = wrap(op, originals[op]);
  for (const conn of options.open ?? []) {
    const own = conn as unknown as Record<DbOp, (...args: unknown[]) => unknown>;
    for (const op of WRAPPED_OPS) {
      const descriptor = Object.getOwnPropertyDescriptor(own, op);
      if (!descriptor) continue;
      own[op] = wrap(op, descriptor.value as (...args: unknown[]) => unknown);
      restoreOwn.push(() => Object.defineProperty(own, op, descriptor));
    }
  }
  return {
    events,
    restore: () => {
      for (const op of WRAPPED_OPS) proto[op] = originals[op];
      for (const restore of restoreOwn.splice(0)) restore();
    },
  };
}

// ─── Fixtures ───────────────────────────────────────────────

interface ProjectFixture {
  uuid: string;
  name: string;
  projectPath: string;
  dbPath: string;
}

/** A project DB built by the plugin's own path: pragmas, vec0, migrations, vec schema, meta. */
function createProject(root: string, uuid: string, name: string): ProjectFixture {
  const projectPath = join(root, name);
  mkdirSync(join(projectPath, '.state'), { recursive: true });
  const dbPath = join(projectPath, '.state', 'sams.db');
  const conn = openDatabase(dbPath);
  try {
    expect(loadExtensions(conn).vecLoaded).toBe(true);
    expect(initializeProjectDatabase(conn).migrationResult.success).toBe(true);
    applyVecSchema(conn);
    seedProjectMeta(conn, name);
    conn.prepare("INSERT INTO project_meta (key, value) VALUES ('project_uuid', ?)").run(uuid);
    expect(conn.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'").get()).not.toBeNull();
  } finally {
    cleanupDb(conn);
  }
  return { uuid, name, projectPath, dbPath };
}

/** The plugin's own write connection to a project (`db` in plugin/index.ts): vec0 loaded. */
function openLocal(project: ProjectFixture): Database {
  const conn = openDatabase(project.dbPath);
  expect(loadExtensions(conn).vecLoaded).toBe(true);
  return conn;
}

/** Independent reader with vec0, opened after the write: physical truth, not the writer's view. */
function withVerifier<T>(project: ProjectFixture, read: (conn: Database) => T): T {
  const conn = new Database(project.dbPath);
  try {
    expect(loadExtensions(conn).vecLoaded).toBe(true);
    return read(conn);
  } finally {
    cleanupDb(conn);
  }
}

interface PhysicalState {
  id: number;
  embedding_status: string;
  invalid_at: string | null;
  metadata: Record<string, unknown>;
  vector: number[] | null;
  attribution: { execution_binding: string; embedding_path: string } | null;
}

function physicalState(project: ProjectFixture, entryId: string): PhysicalState {
  return withVerifier(project, conn => {
    const row = conn.prepare('SELECT id, embedding_status, invalid_at, metadata FROM state_entries WHERE entry_id = ?')
      .get(entryId) as { id: number; embedding_status: string; invalid_at: string | null; metadata: string | null } | null;
    expect(row).not.toBeNull();
    const vector = conn.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
      .get(row!.id) as { content_embedding: Uint8Array } | null;
    const attribution = conn.prepare(
      "SELECT execution_binding, embedding_path FROM vector_provenance WHERE vec_table = 'vec_state_entries' AND vec_rowid = ?",
    ).get(row!.id) as { execution_binding: string; embedding_path: string } | null;
    return {
      id: row!.id,
      embedding_status: row!.embedding_status,
      invalid_at: row!.invalid_at,
      metadata: row!.metadata ? JSON.parse(row!.metadata) as Record<string, unknown> : {},
      vector: vector ? Array.from(vector.content_embedding) : null,
      attribution: attribution ? { ...attribution } : null,
    };
  });
}

function bytesOf(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

async function mockBytes(content: string): Promise<number[]> {
  return bytesOf((await new MockEmbeddingProvider().embedDocument(content))!);
}

/** Scalar foreground provider: same deterministic vectors, explicit GPU provenance. */
function attributedProvider(): EmbeddingProvider {
  const mock = new MockEmbeddingProvider();
  return {
    dimensions: 768,
    modelId: EMBEDDING_MODEL_ID,
    embedDocument: text => mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentAttributed: async text => ({ vector: await mock.embedDocument(text), binding: 'webgpu/fp16', attribution: GPU_ATTR }),
  };
}

function sessionContext(): SessionContext {
  return {
    session_id: 'cp080-s2-session',
    project_path: '/cp080/s2',
    session_index: 7,
    session_injected: true,
    agent_name: 'cp080-s2-agent',
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-10-11T05:00:00',
    recent_term_windows: new Map(),
    recentTurns: [],
    last_critical_check_at: null,
    message_count: 3,
  };
}

function notifications(): Array<{ from_project_id: string; to_project_id: string; source_entry_id: string }> {
  return federationDb.prepare(
    'SELECT from_project_id, to_project_id, source_entry_id FROM cross_project_notifications ORDER BY id',
  ).all() as Array<{ from_project_id: string; to_project_id: string; source_entry_id: string }>;
}

const isVecInsert = (event: DbEvent) => event.sql !== null && /INSERT INTO vec_state_entries/.test(event.sql);
const isVecWrite = (event: DbEvent) => event.sql !== null && /(INSERT INTO|DELETE FROM) vec_state_entries/.test(event.sql);

// ─── Per-test world: two registered projects, a federation, instrumentation ────

let root: string;
let federationDb: Database;
let source: ProjectFixture;
let target: ProjectFixture;
let local: Database;
let instrumentation: Instrumentation | null;
/** Events recorded during the most recent routed write (instrumentation already restored). */
let lastEvents: DbEvent[];

beforeEach(() => {
  lastEvents = [];
  root = createIsolatedTestDir('cp080-s2-');
  source = createProject(root, '11111111-1111-4111-8111-111111111111', 'cp080-source');
  target = createProject(root, '22222222-2222-4222-8222-222222222222', 'cp080-target');
  federationDb = openFederation(root);
  registerProject(federationDb, source.uuid, source.projectPath, source.name);
  registerProject(federationDb, target.uuid, target.projectPath, target.name);
  local = null as unknown as Database;
  instrumentation = null;
});

afterEach(() => {
  instrumentation?.restore();
  instrumentation = null;
  closeCachedTargetDbs();
  if (local) cleanupDb(local);
  cleanupDb(federationDb);
});

// ─── Scenarios: write / update / supersede through target routing ──────

type Scenario = 'cross-project' | 'self-target';
type Operation = 'write' | 'update' | 'supersede';

interface RoutedWrite {
  /** Entry that must now hold a vector. */
  entryId: string;
  content: string;
  /** Superseded entry (supersede only). */
  oldEntryId?: string;
  writeProject: ProjectFixture;
  localProject: ProjectFixture;
  targetConn: Database;
}

/**
 * Prepare (outside instrumentation), then perform ONE routed write. The "local" connection is
 * the writing plugin's own module-loaded `db`; for self-target it is open on the SAME file the
 * write targets.
 */
async function routedWrite(
  scenario: Scenario,
  operation: Operation,
  options: { failLoadPath?: string; targetBy?: 'name' | 'uuid'; sourceIdentity?: string; failSourceLookup?: boolean } = {},
): Promise<RoutedWrite> {
  const localProject = scenario === 'cross-project' ? source : target;
  const writeProject = target;
  // Both addressing forms must notify by the resolved identity, not the input spelling.
  const targetProject = options.targetBy === 'uuid' ? writeProject.uuid : writeProject.name;
  local = openLocal(localProject);
  const sourceIdentity = options.sourceIdentity ?? localProject.uuid;
  if (options.sourceIdentity) {
    local.prepare("UPDATE project_meta SET value = ? WHERE key = 'project_uuid'").run(sourceIdentity);
  }

  // Setup: an existing entry with a real vector in the target, written where vec0 IS loaded.
  let existingId: string | undefined;
  if (operation !== 'write') {
    const setup = openLocal(writeProject);
    try {
      const created = await writeEntry(setup, {
        type: 'decision',
        title: 'Existing decision',
        content: `Existing decision for ${scenario} ${operation}.`,
      }, attributedProvider());
      existingId = created.entry_id;
      expect(physicalState(writeProject, existingId).embedding_status).toBe('complete');
    } finally {
      cleanupDb(setup);
    }
  }

  const content = `Routed ${operation} content for the ${scenario} scenario.`;
  const ctx = sessionContext();
  instrumentation = instrumentDatabase({ failLoadPath: options.failLoadPath, failSourceLookup: options.failSourceLookup ? local : undefined,
    open: [local] });
  let entryId: string;
  try {
    if (operation === 'write') {
      const result = await writeEntry(local, {
        type: 'observation',
        title: `Routed ${scenario} write`,
        content,
        target_project: targetProject,
      }, attributedProvider(), ctx, federationDb, sourceIdentity);
      expect(result.action).toBe('CREATE');
      entryId = result.entry_id;
    } else if (operation === 'update') {
      const result = await updateEntry(local, {
        entry_id: existingId!,
        version: 1,
        content,
        target_project: targetProject,
      }, attributedProvider(), ctx, federationDb);
      expect(result.version).toBe(2);
      entryId = existingId!;
    } else {
      const result = await supersedeEntry(local, {
        entry_id: existingId!,
        new_content: content,
        reason: 'CP-stm-080 S-2 routed supersede',
        target_project: targetProject,
      }, attributedProvider(), ctx, federationDb, sourceIdentity);
      entryId = result.new_entry_id;
    }
  } finally {
    instrumentation.restore();
    lastEvents = instrumentation.events;
  }
  // The connection the routing used: the one connection the routed write opened, the only one that loaded sqlite-vec
  // during it (openTargetDb loads it on the new target connection; neither the local nor the federation connection
  // loads anything here). Since s5 write-path, the write's release closed it; it is kept here only as an identity.
  const loaded = new Set(lastEvents.filter(event => event.op === 'loadExtension').map(event => event.conn));
  expect(loaded.size).toBe(1);
  const targetConn = [...loaded][0]!;
  expect(targetConn).not.toBe(local);
  expect(targetConn).not.toBe(federationDb);
  expect(resolveTargetProject(federationDb, targetProject)).not.toBeNull();
  return { entryId, content, oldEntryId: operation === 'supersede' ? existingId : undefined, writeProject, localProject, targetConn };
}

const SCENARIOS: Scenario[] = ['cross-project', 'self-target'];
const OPERATIONS: Operation[] = ['write', 'update', 'supersede'];

describe('S-2: a target_project write ends complete with a real, attributed vector', () => {
  for (const scenario of SCENARIOS) {
    for (const operation of OPERATIONS) {
      test(`${scenario} ${operation}: complete, physical vector of the new content, GPU scalar provenance, written on the target connection`, async () => {
        const routed = await routedWrite(scenario, operation);
        const after = physicalState(routed.writeProject, routed.entryId);

        expect(after.embedding_status).toBe('complete');
        expect(after.vector).toEqual(await mockBytes(routed.content));
        expect(after.attribution).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' });

        // The vector statement ran, and succeeded, on the routed target connection — never on
        // the writer's local connection.
        const onTarget = lastEvents.filter(event => event.conn === routed.targetConn && isVecInsert(event));
        expect(onTarget.map(event => event.error)).toEqual([null]);
        expect(lastEvents.filter(event => event.conn === local && isVecWrite(event))).toEqual([]);

        if (operation === 'supersede') {
          expect(physicalState(routed.writeProject, routed.oldEntryId!).invalid_at).not.toBeNull();
        }
      });
    }
  }
});

// Release item D, round 5 (review R4-02): openTargetDb classifies the target on its connection (reading its stamps)
// before any write-affecting pragma, and runs no migration at all; the vec0 load still follows the pragmas, before
// the write. (Before round 5 the order was pragmas < load < migrations.)
const isMigrationWrite = (sql: string | null) => sql !== null && /INSERT INTO schema_migrations|^\s*(CREATE|ALTER|DROP) /i.test(sql);

describe('S-2: openTargetDb classifies before its pragmas, then loads vec0 after them, and runs no migration', () => {
  for (const scenario of SCENARIOS) {
    test(`${scenario}: exactly one successful vec0 load on the target connection, ordered classify < pragmas < load, no migration`, async () => {
      const routed = await routedWrite(scenario, 'write');
      const onTarget = lastEvents.filter(event => event.conn === routed.targetConn);
      const loads = onTarget.filter(event => event.op === 'loadExtension');
      expect(loads.map(event => event.error)).toEqual([null]);

      const loadAt = onTarget.indexOf(loads[0]!);
      const firstPragma = onTarget.findIndex(event => event.sql === 'PRAGMA journal_mode = WAL');
      const lastPragma = onTarget.findIndex(event => event.sql === 'PRAGMA optimize = 0x10002');
      const classifiedAt = onTarget.findIndex(event => event.sql !== null && event.sql.includes('schema_migrations'));
      expect(classifiedAt).toBeGreaterThanOrEqual(0);
      expect(firstPragma).toBeGreaterThan(classifiedAt);
      expect(lastPragma).toBeGreaterThan(firstPragma);
      expect(loadAt).toBeGreaterThan(lastPragma);
      expect(onTarget.filter(event => isMigrationWrite(event.sql))).toEqual([]);

      // The local connection is not where the load happened.
      expect(lastEvents.filter(event => event.conn === local && event.op === 'loadExtension')).toEqual([]);
    });
  }
});

describe('S-2 routing-preservation control: a self-targeted write keeps its separate routing', () => {
  // UUID addressing used to produce self-noise. CP-stm-082 changes only that notification.
  test('write, update and supersede naming the own project use the distinct openTargetDb connection and existing metadata without self-notifications', async () => {
    const write = await routedWrite('self-target', 'write', { targetBy: 'uuid' });
    expect(write.targetConn).not.toBe(local);
    expect(lastEvents.some(event => event.conn === write.targetConn && event.sql !== null && /INSERT INTO state_entries/.test(event.sql))).toBe(true);
    expect(lastEvents.some(event => event.conn === local && event.sql !== null && /INSERT INTO state_entries/.test(event.sql))).toBe(false);
    const written = physicalState(target, write.entryId);
    expect(written.metadata).toMatchObject({ source_project_id: target.uuid, cross_project: true, source_executor_session_id: 'cp080-s2-session' });
    expect(notifications()).toEqual([]);
    closeCachedTargetDbs();
    cleanupDb(local);

    const update = await routedWrite('self-target', 'update', { targetBy: 'uuid' });
    expect(update.targetConn).not.toBe(local);
    expect(lastEvents.some(event => event.conn === update.targetConn && event.sql !== null && /UPDATE state_entries SET/.test(event.sql))).toBe(true);
    expect(lastEvents.some(event => event.conn === local && event.sql !== null && /UPDATE state_entries SET/.test(event.sql))).toBe(false);
    expect(notifications()).toEqual([]);
    closeCachedTargetDbs();
    cleanupDb(local);

    const supersede = await routedWrite('self-target', 'supersede', { targetBy: 'uuid' });
    expect(supersede.targetConn).not.toBe(local);
    expect(lastEvents.some(event => event.conn === supersede.targetConn && event.sql !== null && /INSERT INTO state_lineage/.test(event.sql))).toBe(true);
    expect(lastEvents.some(event => event.conn === local && event.sql !== null && /INSERT INTO state_lineage/.test(event.sql))).toBe(false);
    expect(notifications()).toEqual([]);
  });
});

describe('CP-stm-082 T1/T2: resolved cross-project notification identity and nonfatal failures', () => {
  for (const targetBy of ['name', 'uuid'] as const) {
    for (const operation of OPERATIONS) {
      test(`${targetBy}-addressed ${operation} notifies the other project exactly once by its UUID`, async () => {
        const routed = await routedWrite('cross-project', operation, { targetBy });
        expect(notifications()).toEqual([{ from_project_id: source.uuid, to_project_id: target.uuid, source_entry_id: routed.entryId }]);
        expect(federationDb.prepare('SELECT source_entry_id FROM cross_project_notifications WHERE to_project_id = ? AND read = 0')
          .all(target.uuid)).toEqual([{ source_entry_id: routed.entryId }]);
        expect(physicalState(target, routed.entryId).vector).toEqual(await mockBytes(routed.content));
      });
      test(`${targetBy}-addressed self ${operation} keeps real routed vectors without notifications`, async () => {
        const routed = await routedWrite('self-target', operation, { targetBy });
        expect(routed.targetConn).not.toBe(local);
        expect(physicalState(target, routed.entryId).vector).toEqual(await mockBytes(routed.content));
        expect(notifications()).toEqual([]);
      });
    }
  }

  const unregistered = '33333333-3333-4333-8333-333333333333';
  for (const operation of OPERATIONS) {
    test(`a real notification FK failure is warned without failing committed ${operation}`, async () => {
      const warn = spyOn(samsDebug, 'warn');
      try {
        const routed = await routedWrite('cross-project', operation, { targetBy: 'uuid', sourceIdentity: unregistered });
        expect(physicalState(target, routed.entryId).vector).toEqual(await mockBytes(routed.content));
        expect(notifications()).toEqual([]);
        expect(federationDb.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
        expect(federationDb.prepare('SELECT id FROM projects WHERE id = ?').get(unregistered)).toBeNull();
        expect(lastEvents.filter(e => e.conn === routed.targetConn && e.sql === 'ROLLBACK')).toEqual([]);
        const warnings = warn.mock.calls.filter(([scope, message]) => scope === 'write' && message === 'Cross-project notification failed (non-fatal)');
        expect(warnings).toHaveLength(1);
        expect(warnings[0]![2]).toMatchObject({ operation: `sams_${operation}`, sourceProjectId: unregistered, targetProjectId: target.uuid, entryId: routed.entryId, error: expect.stringContaining('FOREIGN KEY constraint failed') });
        expect(JSON.stringify(warnings)).not.toContain(routed.content);
      } finally { warn.mockRestore(); }
    });
  }

  test('UPDATE source-UUID lookup fails only after target COMMIT and stays inside the notification boundary', async () => {
    const warn = spyOn(samsDebug, 'warn');
    try {
      const routed = await routedWrite('cross-project', 'update', { targetBy: 'uuid', failSourceLookup: true });
      expect(physicalState(target, routed.entryId).vector).toEqual(await mockBytes(routed.content));
      expect(notifications()).toEqual([]);
      const commitAt = lastEvents.findIndex(e => e.conn === routed.targetConn && e.sql === 'COMMIT');
      const failedLookupAt = lastEvents.findIndex(e => e.conn === local && e.error === 'forced post-commit source identity lookup failure');
      expect(commitAt).toBeGreaterThanOrEqual(0);
      expect(failedLookupAt).toBeGreaterThan(commitAt);
      expect(lastEvents.some(e => e.sql === 'ROLLBACK')).toBe(false);
      expect(warn.mock.calls.filter(([scope, message]) => scope === 'write' && message === 'Cross-project notification failed (non-fatal)')).toHaveLength(1);
    } finally { warn.mockRestore(); }
  });

  for (const operation of OPERATIONS) {
    // Preserve the existing UPDATE identity while adding the other post-commit boundaries.
    const name = 'a broken warning sink cannot turn a notification failure into a failed committed write';
    test(operation === 'update' ? name : `${operation}: ${name}`, async () => {
      const warn = spyOn(samsDebug, 'warn').mockImplementation(() => { throw new Error('broken debug sink'); });
      try {
        const routed = await routedWrite('cross-project', operation, { targetBy: 'uuid', sourceIdentity: unregistered });
        expect(physicalState(target, routed.entryId).vector).toEqual(await mockBytes(routed.content));
        expect(notifications()).toEqual([]);
        expect(lastEvents.some(e => e.sql === 'ROLLBACK')).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally { warn.mockRestore(); }
    });
  }

  test('REINFORCE and a version conflict add no notification beyond the original CREATE', async () => {
    const routed = await routedWrite('cross-project', 'write', { targetBy: 'uuid' });
    const reinforced = await writeEntry(local, { type: 'observation', title: 'Routed cross-project write', content: routed.content, target_project: target.name }, attributedProvider(), sessionContext(), federationDb, source.uuid);
    expect(reinforced.action).toBe('REINFORCE');
    expect(notifications()).toHaveLength(1);
    await expect(updateEntry(local, { entry_id: routed.entryId, version: -1, title: 'conflicted', target_project: target.uuid }, attributedProvider(), sessionContext(), federationDb)).rejects.toThrow();
    expect(notifications()).toHaveLength(1);
  });
});

describe('S-2: a target whose vec0 load fails stays usable; the write ends pending, never throws', () => {
  function missingExtensionPath(): string {
    return join(createIsolatedTestDir('cp080-s2-noext-'), 'no-such-vec0-extension');
  }

  test('preservation control: CREATE succeeds, the vector INSERT fails for want of vec0, the row is pending, and the target project\'s own backfill repairs it', async () => {
    const routed = await routedWrite('cross-project', 'write', { failLoadPath: missingExtensionPath() });
    const vecInserts = lastEvents.filter(event => event.conn === routed.targetConn && isVecInsert(event));
    expect(vecInserts.map(event => event.error)).toEqual(['no such module: vec0']);

    const after = physicalState(target, routed.entryId);
    expect(after.embedding_status).toBe('pending');
    expect(after.vector).toBeNull();
    expect(after.attribution).toBeNull();

    // pending is a real retry: the target project's own module-loaded backfill obtains the vector.
    const own = openLocal(target);
    try {
      expect(await backfillStateEntryEmbeddings(own, new ProvenanceMockEmbeddingProvider(), 16)).toBe(1);
    } finally {
      cleanupDb(own);
    }
    const repaired = physicalState(target, routed.entryId);
    expect(repaired.embedding_status).toBe('complete');
    expect(repaired.vector).toEqual(await mockBytes(routed.content));
  });

  test('the load IS attempted on the target connection, after its pragmas, and SQLite genuinely fails it', async () => {
    const routed = await routedWrite('cross-project', 'write', { failLoadPath: missingExtensionPath() });
    const onTarget = lastEvents.filter(event => event.conn === routed.targetConn);
    const loads = onTarget.filter(event => event.op === 'loadExtension');
    expect(loads).toHaveLength(1);
    expect(loads[0]!.error).not.toBeNull();
    expect(loads[0]!.error).not.toMatch(/no such module/);

    const loadAt = onTarget.indexOf(loads[0]!);
    expect(loadAt).toBeGreaterThan(onTarget.findIndex(event => event.sql === 'PRAGMA optimize = 0x10002'));
    // Release item D, round 5: no migration runs on a target connection (above).
    expect(onTarget.filter(event => isMigrationWrite(event.sql))).toEqual([]);

    // The failed load did not cost the target: the row was written, and the
    // connection is the cached one routing keeps using.
    expect(onTarget.some(event => event.sql !== null && /INSERT INTO state_entries/.test(event.sql) && event.error === null)).toBe(true);
    expect(physicalState(target, routed.entryId).embedding_status).toBe('pending');
  });
});
