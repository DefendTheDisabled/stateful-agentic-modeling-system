/**
 * CP-060 Phase 1 exact-snapshot tests.
 *
 * Every database is a disposable on-disk fixture. No production path is read.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getLoadablePath } from 'sqlite-vec';
import { openFederation } from '../../src/core/federation.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { applyPreCp068Schema } from '../fixtures/historical-schema.js';
import {
  assertMatchingDatabaseInspections,
  closeExactSnapshotConnection,
  computeLogicalTableDigest,
  createExactSnapshot,
  inspectExistingDatabaseForExactSnapshot,
  loadSqliteVecExactlyOnce,
  openExistingDatabaseForExactSnapshot,
} from '../../src/migration/exact-snapshot.js';
import type { DatabaseInspection } from '../../src/migration/exact-snapshot.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const PROJECT_UUID = '11111111-2222-4333-8444-555555555555';
let tempRoot: string;

beforeEach(() => {
  tempRoot = createIsolatedTestDir('exact-snapshot-');
});

afterEach(() => {
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

function stampSchemaVersion(db: Database, version = 10): void {
  for (let current = 1; current <= version; current++) {
    db.query(
      'INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)',
    ).run(current, `fixture-v${current}`);
  }
}

function createProjectFixture(options: { withVec?: boolean } = {}): string {
  const stateDir = join(tempRoot, '.state');
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'sams.db');
  const db = new Database(path, { create: true });
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    // CP-068 DD-12: pinned pre-CP-068 session_agents DDL. This fixture is CP-060's
    // executable evidence and seeds the retired 'principal-partner' role value, which the
    // current CHECK no longer admits. No inserted value or assertion below is changed.
    applyPreCp068Schema(db);
    stampSchemaVersion(db);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('project_uuid', PROJECT_UUID);
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('project_name', 'Exact Snapshot Fixture');
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('backup_change_counter', '17');
    db.query('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('entry_sequence', '9');

    db.query(
      `INSERT INTO sessions (id, started_at, primary_agent)
       VALUES ('fixture-session', '2026-07-11T00:00:00Z', 'partner-opus')`,
    ).run();
    db.query(
      `INSERT INTO session_agents
         (session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes, created_at)
       VALUES
         ('fixture-session', 'principal-partner', 'principal-partner', 'implementation', 'Exact snapshot', 'high', 'source row', '2026-07-11T00:00:00Z'),
         ('fixture-session', 'principal-partner-fresh', 'principal-partner', 'review', 'Fresh guard', 'good', 'protected near-match', '2026-07-11T00:00:01Z')`,
    ).run();
    db.query(
      `INSERT INTO state_entries (
         entry_id, type, section, title, content, actor_type, actor_id,
         epistemic_status, foundational, confidence, injection_priority,
         tags, content_hash, embedding_status
       ) VALUES (
         'fixture:1', 'observation', 'Snapshot', 'Snapshot Fixture',
         'The exact snapshot preserves searchable content', 'agent', 'partner-opus',
         'verified', 0, 0.9, 'SEARCH_AVAILABLE', '["snapshot"]', 'fixture-hash', 'complete'
       )`,
    ).run();

    db.exec(`
      CREATE TABLE snapshot_probe (
        id INTEGER PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE snapshot_probe_log (
        id INTEGER PRIMARY KEY,
        probe_id INTEGER NOT NULL,
        value TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_snapshot_probe_value ON snapshot_probe(value);
      CREATE VIEW snapshot_probe_view AS SELECT id, value FROM snapshot_probe;
      CREATE TRIGGER snapshot_probe_after_insert AFTER INSERT ON snapshot_probe BEGIN
        INSERT INTO snapshot_probe_log(probe_id, value) VALUES (new.id, new.value);
      END;
      INSERT INTO snapshot_probe(value) VALUES ('preserve-me');
    `);

    if (options.withVec) {
      db.loadExtension(getLoadablePath());
      applyVecSchema(db);
      const vector = new Float32Array(768);
      vector[0] = 1.25;
      vector[767] = -0.5;
      db.query(
        'INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)',
      ).run(1, vector);
    }
  } finally {
    db.close();
  }
  return path;
}

function createFederationFixture(): string {
  const db = openFederation(tempRoot);
  try {
    db.query(
      `INSERT INTO projects (id, name, path, schema_version)
       VALUES (?, ?, ?, ?)`,
    ).run('federated-project', 'Federated Project', join(tempRoot, 'project'), 10);
    db.query(
      `INSERT INTO registry_entries
         (entry_type, type_seq, title, content, status, source_type)
       VALUES ('todo', 1, 'Fixture', 'Preserve federation row', 'open', 'user_directed')`,
    ).run();
    stampSchemaVersion(db, 1);
  } finally {
    db.close();
  }
  return join(tempRoot, '.sams', 'federation.db');
}

function projectLogicalDigest(path: string): string {
  const connection = openExistingDatabaseForExactSnapshot({ path, kind: 'project' });
  try {
    return computeLogicalTableDigest(connection, [
      'project_meta',
      'schema_migrations',
      'sessions',
      'session_agents',
      'state_entries',
      'snapshot_probe',
      'snapshot_probe_log',
    ]);
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function federationLogicalDigest(path: string): string {
  const connection = openExistingDatabaseForExactSnapshot({ path, kind: 'federation' });
  try {
    return computeLogicalTableDigest(connection, [
      'projects',
      'registry_entries',
      'user_preferences',
      'schema_migrations',
    ]);
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

describe('existing-only connection hard gate', () => {
  test('bun:sqlite create:false + readwrite:true refuses a missing file without creating it', () => {
    const missing = join(tempRoot, 'missing.db');
    expect(() => new Database(missing, { create: false, readwrite: true })).toThrow();
    expect(existsSync(missing)).toBe(false);
  });

  test('migration opener rejects a missing path before open and does not create it', () => {
    const missing = join(tempRoot, 'missing-helper.db');
    expect(() => openExistingDatabaseForExactSnapshot({ path: missing, kind: 'project' }))
      .toThrow('does not exist');
    expect(existsSync(missing)).toBe(false);
  });

  test('applies only finite busy timeout and foreign-key enforcement', () => {
    const source = createProjectFixture();
    const connection = openExistingDatabaseForExactSnapshot({
      path: source,
      kind: 'project',
      busyTimeoutMs: 1_234,
    });
    try {
      const busy = connection.db.query<Record<string, number>, []>('PRAGMA busy_timeout').get();
      const foreignKeys = connection.db.query<Record<string, number>, []>('PRAGMA foreign_keys').get();
      expect(Object.values(busy ?? {})[0]).toBe(1_234);
      expect(Object.values(foreignKeys ?? {})[0]).toBe(1);
    } finally {
      closeExactSnapshotConnection(connection);
    }
  });

  test('never migrates an old schema', () => {
    const source = createProjectFixture();
    const db = new Database(source, { create: false, readwrite: true });
    db.exec('DELETE FROM schema_migrations WHERE version = 10');
    db.close();

    expect(() => inspectExistingDatabaseForExactSnapshot(
      { path: source, kind: 'project' },
    )).toThrow('below required version 10');

    const verify = new Database(source, { readonly: true });
    try {
      const version = verify.query<{ version: number }, []>(
        'SELECT MAX(version) AS version FROM schema_migrations',
      ).get()?.version;
      expect(version).toBe(9);
    } finally {
      verify.close();
    }
  });
});

describe('sqlite-vec exact connection behavior', () => {
  test('detects vec0, loads exactly once, and rejects a second load attempt', () => {
    const source = createProjectFixture({ withVec: true });
    const connection = openExistingDatabaseForExactSnapshot({ path: source, kind: 'project' });
    try {
      expect(connection.vecRequired).toBe(true);
      expect(connection.vecLoaded).toBe(true);
      expect(() => loadSqliteVecExactlyOnce(connection)).toThrow('already attempted');
      const count = connection.db.query<{ cnt: number }, []>(
        'SELECT COUNT(*) AS cnt FROM vec_state_entries',
      ).get()?.cnt;
      expect(count).toBe(1);
    } finally {
      closeExactSnapshotConnection(connection);
    }
  });

  test('fails closed when vec0 exists but the required extension cannot load', () => {
    const source = createProjectFixture({ withVec: true });
    expect(() => openExistingDatabaseForExactSnapshot({
      path: source,
      kind: 'project',
      sqliteVecExtensionPath: join(tempRoot, 'missing-sqlite-vec-extension'),
    })).toThrow('sqlite-vec is required');
  });
});

describe('full project exact snapshot', () => {
  test('preserves vec0, FTS, custom objects, rows, hashes, and source logical state with a quoted destination', async () => {
    const source = createProjectFixture({ withVec: true });
    const quoteDir = join(tempRoot, "quote's-output");
    mkdirSync(quoteDir);
    const destination = join(quoteDir, 'project-snapshot.db');
    const beforeDigest = projectLogicalDigest(source);

    const result = await createExactSnapshot({
      sourcePath: source,
      destinationPath: destination,
      kind: 'project',
      expectedProjectUuid: PROJECT_UUID,
      expectedSchemaVersion: 10,
    });

    expect(result.tempSha256).toBe(result.snapshotSha256);
    expect(result.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(result.sourceVecLoaded).toBe(true);
    expect(result.snapshotVecLoaded).toBe(true);
    expect(result.sourceInspection.identityCounts).toEqual({
      sourceAgentId: 'principal-partner',
      exact: 1,
      caseInsensitive: 1,
    });
    expect(result.sourceInspection.schemaInventory)
      .toEqual(result.snapshotInspection.schemaInventory);
    expect(result.sourceInspection.rowCounts).toEqual(result.snapshotInspection.rowCounts);
    expect(projectLogicalDigest(source)).toBe(beforeDigest);
    expect(existsSync(`${destination}-wal`)).toBe(false);
    expect(existsSync(`${destination}-shm`)).toBe(false);

    const snapshot = openExistingDatabaseForExactSnapshot({ path: destination, kind: 'project' });
    try {
      const inventoryNames = new Set(result.snapshotInspection.schemaInventory.map(entry => entry.name));
      expect(inventoryNames.has('vec_state_entries')).toBe(true);
      expect([...inventoryNames].some(name => name.startsWith('vec_state_entries_'))).toBe(true);
      expect(inventoryNames.has('state_entries_fts')).toBe(true);
      expect(inventoryNames.has('snapshot_probe_view')).toBe(true);
      expect(inventoryNames.has('snapshot_probe_after_insert')).toBe(true);
      expect(inventoryNames.has('idx_snapshot_probe_value')).toBe(true);

      expect(snapshot.db.query<{ cnt: number }, []>(
        'SELECT COUNT(*) AS cnt FROM vec_state_entries',
      ).get()?.cnt).toBe(1);
      expect(snapshot.db.query<{ cnt: number }, []>(
        "SELECT COUNT(*) AS cnt FROM state_entries_fts WHERE state_entries_fts MATCH 'searchable'",
      ).get()?.cnt).toBe(1);
      expect(snapshot.db.query<{ value: string }, []>(
        'SELECT value FROM snapshot_probe_view',
      ).get()?.value).toBe('preserve-me');
      expect(snapshot.db.query<{ cnt: number }, []>(
        'SELECT COUNT(*) AS cnt FROM snapshot_probe_log',
      ).get()?.cnt).toBe(1);
    } finally {
      closeExactSnapshotConnection(snapshot);
    }
  });

  test('rejects exact-vs-NOCASE source identity divergence', async () => {
    const source = createProjectFixture();
    const db = new Database(source, { create: false, readwrite: true });
    db.query(
      `INSERT INTO session_agents
         (session_id, agent_id, agent_role, quality_rating)
       VALUES ('fixture-session', 'Principal-Partner', 'principal-partner', 'good')`,
    ).run();
    db.close();

    const destination = join(tempRoot, 'case-variant-snapshot.db');
    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: destination,
      kind: 'project',
    })).rejects.toThrow('case variants');
    expect(existsSync(destination)).toBe(false);
  });

  test('rejects a missing or mismatched project UUID', async () => {
    const source = createProjectFixture();
    const db = new Database(source, { create: false, readwrite: true });
    db.exec("DELETE FROM project_meta WHERE key='project_uuid'");
    db.close();

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(tempRoot, 'missing-uuid.db'),
      kind: 'project',
    })).rejects.toThrow('project_meta.project_uuid');

    const replacement = new Database(source, { create: false, readwrite: true });
    replacement.query('INSERT INTO project_meta (key, value) VALUES (?, ?)')
      .run('project_uuid', PROJECT_UUID);
    replacement.close();
    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(tempRoot, 'mismatched-uuid.db'),
      kind: 'project',
      expectedProjectUuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    })).rejects.toThrow('Project UUID mismatch');
  });

  test('rejects foreign-key violations', async () => {
    const source = createProjectFixture();
    const db = new Database(source, { create: false, readwrite: true });
    db.exec('PRAGMA foreign_keys = OFF');
    db.query(
      `INSERT INTO session_agents (session_id, agent_id, agent_role)
       VALUES ('missing-session', 'unrelated-agent', 'associate')`,
    ).run();
    db.close();

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(tempRoot, 'foreign-key-violation.db'),
      kind: 'project',
    })).rejects.toThrow('foreign_key_check');
  });

  test('reuses the post-v10 invariant check and rejects mixed attribution columns', async () => {
    const source = createProjectFixture();
    const db = new Database(source, { create: false, readwrite: true });
    db.exec('ALTER TABLE state_entries ADD COLUMN source_session_id TEXT');
    db.exec('ALTER TABLE state_entries ADD COLUMN authoring_session_id TEXT');
    db.close();

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(tempRoot, 'mixed-v10-schema.db'),
      kind: 'project',
    })).rejects.toThrow('Post-v10 state_entries schema invariant failed');
  });

  test('rejects a corrupt regular file without creating a destination', async () => {
    const source = join(tempRoot, 'corrupt.db');
    const destination = join(tempRoot, 'corrupt-output.db');
    writeFileSync(source, 'not-a-sqlite-database');

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: destination,
      kind: 'project',
    })).rejects.toThrow();
    expect(existsSync(destination)).toBe(false);
  });

  test('pure comparison rejects schema, row-count, UUID, and schema-version drift', () => {
    const source = createProjectFixture();
    const inspection = inspectExistingDatabaseForExactSnapshot({ path: source, kind: 'project' });

    const driftCases: Array<(copy: DatabaseInspection) => void> = [
      copy => { copy.schemaVersion += 1; },
      copy => { copy.projectUuid = 'different-uuid'; },
      copy => { copy.rowCounts.sessions = (copy.rowCounts.sessions ?? 0) + 1; },
      copy => { copy.schemaInventory = copy.schemaInventory.slice(1); },
    ];
    for (const mutate of driftCases) {
      const copy = structuredClone(inspection);
      mutate(copy);
      expect(() => assertMatchingDatabaseInspections(inspection, copy)).toThrow('verification mismatch');
    }
  });
});

describe('fail-closed destination guards', () => {
  test('refuses existing final output and preserves it', async () => {
    const source = createProjectFixture();
    const destination = join(tempRoot, 'existing.db');
    writeFileSync(destination, 'do-not-overwrite');

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: destination,
      kind: 'project',
    })).rejects.toThrow('already exists');
    expect(readFileSync(destination, 'utf8')).toBe('do-not-overwrite');
  });

  test('refuses stale temp output and does not delete it', async () => {
    const source = createProjectFixture();
    const destination = join(tempRoot, 'stale-target.db');
    const stale = `${destination}.tmp-stale`;
    writeFileSync(stale, 'retain-me');

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: destination,
      kind: 'project',
    })).rejects.toThrow('Stale or concurrent');
    expect(readFileSync(stale, 'utf8')).toBe('retain-me');
  });

  test('refuses same-file and live .state destinations', async () => {
    const source = createProjectFixture();
    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: source,
      kind: 'project',
    })).rejects.toThrow('source database path');

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(dirname(source), 'snapshot.db'),
      kind: 'project',
    })).rejects.toThrow('live .state/.sams');
  });

  test('refuses destinations inside an explicitly forbidden live directory', async () => {
    const source = createProjectFixture();
    const liveDirectory = join(tempRoot, 'active-project');
    mkdirSync(liveDirectory);

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(liveDirectory, 'snapshot.db'),
      kind: 'project',
      forbiddenLiveDirectories: [liveDirectory],
    })).rejects.toThrow('forbidden live directory');
  });

  test('refuses destination through a symlink or junction parent', async () => {
    const source = createProjectFixture();
    const realOutput = join(tempRoot, 'real-output');
    const linkedOutput = join(tempRoot, 'linked-output');
    mkdirSync(realOutput);
    symlinkSync(realOutput, linkedOutput, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(linkedOutput, 'snapshot.db'),
      kind: 'project',
    })).rejects.toThrow(/real directory|exact realpath/);
  });

  test('refuses a source reached through a symlink or junction parent', () => {
    const source = createProjectFixture();
    const linkedRoot = join(tempRoot, 'linked-source-root');
    symlinkSync(tempRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedSource = join(linkedRoot, '.state', 'sams.db');

    expect(() => openExistingDatabaseForExactSnapshot({
      path: linkedSource,
      kind: 'project',
    })).toThrow('exact realpath');
    expect(existsSync(source)).toBe(true);
  });

  test('refuses a case-variant source path on Windows', () => {
    if (process.platform !== 'win32') return;
    const source = createProjectFixture();
    const variant = source.replace('sams.db', 'SAMS.DB');
    expect(() => openExistingDatabaseForExactSnapshot({ path: variant, kind: 'project' }))
      .toThrow('exact realpath');
  });
});

describe('federation exact snapshot', () => {
  test('preserves the expected federation object set without loading vec or adding performance tables', async () => {
    const source = createFederationFixture();
    const outputDir = join(tempRoot, 'federation-output');
    mkdirSync(outputDir);
    const destination = join(outputDir, 'federation-snapshot.db');
    const beforeDigest = federationLogicalDigest(source);

    const result = await createExactSnapshot({
      sourcePath: source,
      destinationPath: destination,
      kind: 'federation',
      // Proves federation never attempts extension loading.
      sqliteVecExtensionPath: join(tempRoot, 'does-not-exist'),
    });

    expect(result.sourceVecLoaded).toBe(false);
    expect(result.snapshotVecLoaded).toBe(false);
    expect(result.sourceInspection.vecObjects).toEqual([]);
    expect(result.snapshotInspection.vecObjects).toEqual([]);
    expect(result.sourceInspection.schemaInventory)
      .toEqual(result.snapshotInspection.schemaInventory);
    expect(result.sourceInspection.rowCounts).toEqual(result.snapshotInspection.rowCounts);
    expect(federationLogicalDigest(source)).toBe(beforeDigest);

    const names = new Set(result.snapshotInspection.schemaInventory.map(entry => entry.name));
    expect(names.has('projects')).toBe(true);
    expect(names.has('registry_entries')).toBe(true);
    expect(names.has('idx_projects_active')).toBe(true);
    expect(names.has('session_agents')).toBe(false);
    expect(names.has('agent_task_affinity')).toBe(false);
  });

  test('fails when federation contains an agent-performance table', async () => {
    const source = createFederationFixture();
    const db = new Database(source, { create: false, readwrite: true });
    db.exec('CREATE TABLE session_agents(id INTEGER PRIMARY KEY) STRICT');
    db.close();

    await expect(createExactSnapshot({
      sourcePath: source,
      destinationPath: join(tempRoot, 'bad-federation-snapshot.db'),
      kind: 'federation',
    })).rejects.toThrow('forbidden performance objects');
  });
});
