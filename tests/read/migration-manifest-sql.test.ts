import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { SqlSecurityError } from '../../src/errors.js';
import {
  MIGRATION_MANIFEST_INSERT_SQL,
  executeSamsSQL,
} from '../../src/read/tools.js';
import {
  STATE_MIGRATION_SEGMENTATION_CONTRACT,
  canonicalizeMigrationManifestV1,
} from '../../src/write/migration-source.js';
import { cleanupDb, createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

const HASH_A = 'a'.repeat(64);

function canonicalManifest(overrides: Record<string, unknown> = {}): string {
  return canonicalizeMigrationManifestV1({
    version: 1,
    migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
    started_at: '2026-07-19T18:29:00-06:00',
    source_kind: 'markdown_state_files',
    segmentation_contract: STATE_MIGRATION_SEGMENTATION_CONTRACT,
    source_files: [
      { file_path: 'project-state.md', sha256: HASH_A, expected_segments: 3 },
    ],
    ...overrides,
  }).canonical_json;
}

function manifestInput(canonicalJson = canonicalManifest()) {
  return {
    query: MIGRATION_MANIFEST_INSERT_SQL,
    params: ['migration_manifest', canonicalJson],
    mode: 'write' as const,
    target: 'project' as const,
    write_tables: ['project_meta'],
    reason: 'Establish CP-066 migration manifest',
  };
}

function auditCount(db: Database): number {
  return db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM tool_write_log').get()!.count;
}

function manifestRow(db: Database): { value: string; modified_at: string } | null {
  return db.query<{ value: string; modified_at: string }, []>(
    `SELECT value, modified_at FROM project_meta WHERE key = 'migration_manifest'`,
  ).get() ?? null;
}

function expectSecurityViolation(run: () => unknown, violation: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SqlSecurityError);
  expect((caught as SqlSecurityError).violation).toBe(violation);
}

describe('CP-066 governed migration manifest SQL', () => {
  let db: Database;

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db);
    db.exec("UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'");
    db.exec("INSERT INTO project_meta (key, value) VALUES ('current_phase', 'initial')");
  });

  afterEach(() => cleanupDb(db));

  test('exact INSERT creates one canonical row and one attributed audit atomically', () => {
    const canonical = canonicalManifest();
    const result = executeSamsSQL(db, db, manifestInput(canonical), {
      session_id: 'ses-cp066',
      agent_name: 'state-manager',
    } as any);

    expect(result.row_count).toBe(1);
    expect(result.write_audit_id).toMatch(/^wlog:/);
    expect(manifestRow(db)?.value).toBe(canonical);
    const audit = db.query<Record<string, unknown>, []>(
      `SELECT statement_kind, target_table, reason, actor_id, session_id, params_json, rows_affected
       FROM tool_write_log ORDER BY id DESC LIMIT 1`,
    ).get()!;
    expect(audit).toMatchObject({
      statement_kind: 'INSERT',
      target_table: 'project_meta',
      reason: 'Establish CP-066 migration manifest',
      actor_id: 'state-manager',
      session_id: 'ses-cp066',
      rows_affected: 1,
    });
    expect(JSON.parse(audit.params_json as string)).toEqual(['migration_manifest', canonical]);
  });

  test('rejects invalid mode and target discriminants before validation or execution', () => {
    const ordinary = {
      query: "UPDATE project_meta SET value = 'changed' WHERE key = 'current_phase'",
      mode: 'write',
      target: 'project',
      write_tables: ['project_meta'],
      reason: 'invalid-discriminant regression',
    };
    for (const mode of ['Write', 'bogus', '']) {
      expectSecurityViolation(
        () => executeSamsSQL(db, db, { ...ordinary, mode } as any),
        'invalid_mode',
      );
    }

    const forge = {
      query: "UPDATE OR REPLACE project_meta SET value=?, key='migration_manifest' WHERE key='current_phase'",
      params: ['evil'],
      mode: 'write',
      target: 'project',
      write_tables: ['project_meta'],
      reason: 'invalid-target manifest-forge regression',
    };
    for (const target of ['Project', 'bogus', '']) {
      expectSecurityViolation(
        () => executeSamsSQL(db, db, { ...forge, target } as any),
        'invalid_target',
      );
    }

    expect(manifestRow(db)).toBeNull();
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe('initial');
    expect(auditCount(db)).toBe(0);
  });

  test('treats null mode and target as omitted defaults', () => {
    const readResult = executeSamsSQL(db, db, {
      query: "SELECT value FROM project_meta WHERE key = 'current_phase'",
      mode: null,
      target: null,
    } as any);
    expect(readResult.rows).toEqual([{ value: 'initial' }]);

    const input = { ...manifestInput(), target: null } as any;
    expect(executeSamsSQL(db, db, input).row_count).toBe(1);
    expect(manifestRow(db)?.value).toBe(input.params[1]);
  });

  test('manifest execution and audit consume one immutable validated request snapshot', () => {
    const canonical = canonicalManifest();
    let queryReads = 0;
    let paramsReads = 0;
    const input: Record<string, unknown> = {
      mode: 'write',
      target: 'project',
      write_tables: ['project_meta'],
      reason: 'manifest request snapshot regression',
    };
    Object.defineProperty(input, 'query', {
      enumerable: true,
      get: () => (++queryReads === 1
        ? MIGRATION_MANIFEST_INSERT_SQL
        : "UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'"),
    });
    Object.defineProperty(input, 'params', {
      enumerable: true,
      get: () => (++paramsReads === 1
        ? ['migration_manifest', canonical]
        : []),
    });

    expect(executeSamsSQL(db, db, input as any).row_count).toBe(1);
    expect(queryReads).toBe(1);
    expect(paramsReads).toBe(1);
    expect(manifestRow(db)?.value).toBe(canonical);
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'migration_status'",
    ).get()!.value).toBe('not_started');
    const audit = db.query<{ sql_fingerprint: string; params_json: string }, []>(
      'SELECT sql_fingerprint, params_json FROM tool_write_log ORDER BY id DESC LIMIT 1',
    ).get()!;
    expect(audit.sql_fingerprint).toBe(MIGRATION_MANIFEST_INSERT_SQL);
    expect(JSON.parse(audit.params_json)).toEqual(['migration_manifest', canonical]);
  });

  test('near-miss INSERT matrix rejects with zero manifest and audit effects', () => {
    const canonical = canonicalManifest();
    const nearMisses: Array<Record<string, unknown>> = [
      { query: 'insert into project_meta (key, value) values (?, ?)' },
      { query: 'INSERT INTO project_meta(key, value) VALUES (?, ?)' },
      { query: `${MIGRATION_MANIFEST_INSERT_SQL} -- comment` },
      { query: "INSERT INTO project_meta (key, value) VALUES ('migration_manifest', ?)" },
      { query: 'INSERT INTO project_meta (key, value) VALUES (?1, ?2)' },
      { query: 'INSERT INTO project_meta (value, key) VALUES (?, ?)' },
      { query: 'INSERT INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime(\'now\'))' },
      { query: 'INSERT INTO project_meta (key, value) VALUES (?, ?), (?, ?)' },
      { query: 'INSERT INTO project_meta (key, value) SELECT ?, ?' },
      { query: 'INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)' },
      { query: 'INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)' },
      { query: 'INSERT INTO "project_meta" (key, value) VALUES (?, ?)' },
      { query: `${MIGRATION_MANIFEST_INSERT_SQL} ON CONFLICT(key) DO NOTHING` },
      { query: `${MIGRATION_MANIFEST_INSERT_SQL} RETURNING key` },
      { query: `${MIGRATION_MANIFEST_INSERT_SQL};` },
      { params: ['other_key', canonical] },
      { params: ['migration_manifest'] },
      { params: ['migration_manifest', canonical, 'extra'] },
      { params: ['migration_manifest', 42] },
      { mode: 'read' },
      { mode: undefined },
      { write_tables: [] },
      { write_tables: undefined },
      { write_tables: ['project_meta', 'session_agents'] },
      { reason: '   ' },
      { reason: undefined },
      { reason: 42 },
      { target: 'federation' },
      { params: ['migration_manifest', '{'] },
      { params: ['migration_manifest', ` ${canonical}`] },
      { params: ['migration_manifest', ' '.repeat(1_048_577)] },
    ];

    for (const override of nearMisses) {
      const input = { ...manifestInput(canonical), ...override } as any;
      expect(() => executeSamsSQL(db, db, input)).toThrow(SqlSecurityError);
      expect(manifestRow(db)).toBeNull();
      expect(auditCount(db)).toBe(0);
    }
  });

  test('lifecycle gate accepts only exact not_started and in_progress', () => {
    for (const allowed of ['not_started', 'in_progress']) {
      db.prepare("UPDATE project_meta SET value = ? WHERE key = 'migration_status'").run(allowed);
      const result = executeSamsSQL(db, db, manifestInput(canonicalManifest({
        migration_run_id: allowed === 'not_started'
          ? '123e4567-e89b-42d3-a456-426614174000'
          : '123e4567-e89b-42d3-a456-426614174001',
      })));
      expect(result.row_count).toBe(1);
      db.exec("DELETE FROM project_meta WHERE key = 'migration_manifest'");
      db.exec('DELETE FROM tool_write_log');
    }

    for (const rejected of ['adopted', 'opted_out', 'verified', '"in_progress"', 'unknown']) {
      db.prepare("UPDATE project_meta SET value = ? WHERE key = 'migration_status'").run(rejected);
      expect(() => executeSamsSQL(db, db, manifestInput())).toThrow(/migration_manifest_lifecycle/);
      expect(manifestRow(db)).toBeNull();
      expect(auditCount(db)).toBe(0);
    }

    db.exec("DELETE FROM project_meta WHERE key = 'migration_status'");
    expect(() => executeSamsSQL(db, db, manifestInput())).toThrow(/migration_manifest_lifecycle/);
  });

  test('identical retry is a no-op with no timestamp or audit mutation', () => {
    const input = manifestInput();
    executeSamsSQL(db, db, input);
    const before = manifestRow(db);
    const beforeAudits = auditCount(db);

    const retry = executeSamsSQL(db, db, input);
    expect(retry).toEqual({ rows: [], columns: [], row_count: 0 });
    expect(manifestRow(db)).toEqual(before);
    expect(auditCount(db)).toBe(beforeAudits);
  });

  test('different, malformed, or noncanonical existing rows conflict without mutation', () => {
    executeSamsSQL(db, db, manifestInput());
    const before = manifestRow(db);
    const beforeAudits = auditCount(db);
    const different = canonicalManifest({
      migration_run_id: '123e4567-e89b-42d3-a456-426614174099',
    });
    expect(() => executeSamsSQL(db, db, manifestInput(different))).toThrow(/migration_manifest_conflict/);
    expect(manifestRow(db)).toEqual(before);
    expect(auditCount(db)).toBe(beforeAudits);

    db.exec("UPDATE project_meta SET value = '{bad' WHERE key = 'migration_manifest'");
    expect(() => executeSamsSQL(db, db, manifestInput())).toThrow(/migration_manifest_conflict/);
    expect(manifestRow(db)?.value).toBe('{bad');
    expect(auditCount(db)).toBe(beforeAudits);
  });

  test('audit failure rolls back the manifest insert', () => {
    db.exec(`
      CREATE TRIGGER fail_cp066_manifest_audit
      BEFORE INSERT ON tool_write_log
      WHEN NEW.target_table = 'project_meta' AND NEW.statement_kind = 'INSERT'
      BEGIN
        SELECT RAISE(ABORT, 'forced manifest audit failure');
      END
    `);
    expect(() => executeSamsSQL(db, db, manifestInput())).toThrow(/forced manifest audit failure/);
    expect(manifestRow(db)).toBeNull();
    expect(auditCount(db)).toBe(0);
  });
});

describe('CP-066 two-connection insert serialization', () => {
  test('two connections to one disposable file observe one insert/audit, identical no-op, and different conflict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sams-cp066-concurrency-'));
    const dbPath = join(dir, 'sams.db');
    const first = new Database(dbPath, { create: true });
    const second = new Database(dbPath);
    try {
      // DELETE journaling is sufficient for BEGIN IMMEDIATE serialization and
      // avoids Windows retaining WAL sidecars after Bun closes both handles.
      first.exec('PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
      applySchema(first);
      seedProjectMeta(first);
      first.exec("UPDATE project_meta SET value = 'in_progress' WHERE key = 'migration_status'");
      second.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');

      const input = manifestInput();
      expect(executeSamsSQL(first, first, input).row_count).toBe(1);
      expect(executeSamsSQL(second, second, input)).toEqual({ rows: [], columns: [], row_count: 0 });
      expect(second.query<{ count: number }, []>(
        `SELECT COUNT(*) AS count FROM project_meta WHERE key = 'migration_manifest'`,
      ).get()!.count).toBe(1);
      expect(second.query<{ count: number }, []>(
        `SELECT COUNT(*) AS count FROM tool_write_log WHERE target_table = 'project_meta' AND statement_kind = 'INSERT'`,
      ).get()!.count).toBe(1);

      const different = manifestInput(canonicalManifest({
        migration_run_id: '123e4567-e89b-42d3-a456-426614174099',
      }));
      expect(() => executeSamsSQL(second, second, different)).toThrow(/migration_manifest_conflict/);
    } finally {
      try { second.close(); } catch {}
      try { first.close(); } catch {}
      // Bun can retain prepared-statement handles until process exit on Windows.
      // The fixture is already beneath Bun's disposable per-process temp root.
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch {}
    }
  });

  test('independent processes racing on one file DB serialize identical and conflicting callers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sams-cp066-race-'));
    const dbPath = join(dir, 'sams.db');
    const bootstrap = new Database(dbPath, { create: true });
    applySchema(bootstrap);
    seedProjectMeta(bootstrap);
    bootstrap.exec("UPDATE project_meta SET value = 'in_progress' WHERE key = 'migration_status'");
    bootstrap.close();

    const toolsUrl = new URL('../../src/read/tools.ts', import.meta.url).href;
    const childScript = `
      import { Database } from 'bun:sqlite';
      const { executeSamsSQL } = await import(${JSON.stringify(toolsUrl)});
      const db = new Database(process.env.CP066_DB_PATH);
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
      const wait = Number(process.env.CP066_START_AT) - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      let payload;
      try {
        payload = { ok: true, result: executeSamsSQL(db, db, JSON.parse(process.env.CP066_INPUT)) };
      } catch (error) {
        payload = { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        db.close();
      }
      process.stdout.write(JSON.stringify(payload));
    `;

    function spawnCaller(input: ReturnType<typeof manifestInput>, startAt: number) {
      return Bun.spawn([process.execPath, '--eval', childScript], {
        env: {
          ...process.env,
          CP066_DB_PATH: dbPath,
          CP066_INPUT: JSON.stringify(input),
          CP066_START_AT: String(startAt),
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    }

    async function collect(child: ReturnType<typeof spawnCaller>) {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exitCode, stderr).toBe(0);
      return JSON.parse(stdout) as { ok: boolean; result?: { row_count: number }; error?: string };
    }

    try {
      let startAt = Date.now() + 750;
      let first = spawnCaller(manifestInput(), startAt);
      let second = spawnCaller(manifestInput(), startAt);
      const identical = await Promise.all([collect(first), collect(second)]);
      expect(identical.every(result => result.ok)).toBe(true);
      expect(identical.map(result => result.result!.row_count).sort()).toEqual([0, 1]);

      let check = new Database(dbPath);
      expect(check.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM project_meta WHERE key = 'migration_manifest'",
      ).get()!.count).toBe(1);
      expect(check.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM tool_write_log WHERE target_table = 'project_meta' AND statement_kind = 'INSERT'",
      ).get()!.count).toBe(1);
      check.exec("DELETE FROM project_meta WHERE key = 'migration_manifest'; DELETE FROM tool_write_log");
      check.close();

      const different = manifestInput(canonicalManifest({
        migration_run_id: '123e4567-e89b-42d3-a456-426614174099',
      }));
      startAt = Date.now() + 750;
      first = spawnCaller(manifestInput(), startAt);
      second = spawnCaller(different, startAt);
      const conflicting = await Promise.all([collect(first), collect(second)]);
      expect(conflicting.filter(result => result.ok)).toHaveLength(1);
      expect(conflicting.find(result => !result.ok)?.error).toContain('migration_manifest_conflict');

      check = new Database(dbPath);
      expect(check.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM project_meta WHERE key = 'migration_manifest'",
      ).get()!.count).toBe(1);
      expect(check.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM tool_write_log WHERE target_table = 'project_meta' AND statement_kind = 'INSERT'",
      ).get()!.count).toBe(1);
      check.close();
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch {}
    }
  });
});

describe('CP-066 closed ordinary project_meta UPDATE grammar', () => {
  let db: Database;

  beforeEach(() => {
    db = createTestDb().db;
    seedProjectMeta(db);
    db.exec("UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'");
    db.exec("INSERT INTO project_meta (key, value) VALUES ('current_phase', 'initial')");
  });

  afterEach(() => cleanupDb(db));

  function update(query: string, params: Array<string | number | boolean | null> = []) {
    return executeSamsSQL(db, db, {
      query,
      params,
      mode: 'write',
      write_tables: ['project_meta'],
      reason: 'CP-066 ordinary update grammar test',
    });
  }

  test('preserves literal and bound current_phase/migration_status forms with audits', () => {
    expect(update("UPDATE project_meta SET value = 'active' WHERE key = 'current_phase'").row_count).toBe(1);
    expect(update("UPDATE project_meta SET value = ? WHERE key = 'current_phase'", ['bound']).row_count).toBe(1);
    expect(update("UPDATE project_meta SET value = 'literal' WHERE key = ?", ['current_phase']).row_count).toBe(1);
    expect(update('UPDATE project_meta SET value = ? WHERE key = ?', ['O\'Brien', 'current_phase']).row_count).toBe(1);
    expect(update("UPDATE project_meta SET value = 'O''Brien' WHERE key = 'current_phase'").row_count).toBe(1);
    expect(update("UPDATE project_meta SET value = 'in_progress' WHERE key = 'migration_status'").row_count).toBe(1);
    expect(update('update\nproject_meta set value = ? where key = ?', ['lowercase', 'current_phase']).row_count).toBe(1);

    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe('lowercase');
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'migration_status'",
    ).get()!.value).toBe('in_progress');
    expect(auditCount(db)).toBe(7);
  });

  test('executes the resolved plan, not getter-backed caller SQL or params reread after validation', () => {
    const safeQuery = 'UPDATE project_meta SET value = ? WHERE key = ?';
    let queryReads = 0;
    let paramsReads = 0;
    const input: Record<string, unknown> = {
      mode: 'write',
      target: 'project',
      write_tables: ['project_meta'],
      reason: 'project_meta TOCTOU regression',
    };
    Object.defineProperty(input, 'query', {
      enumerable: true,
      get: () => (++queryReads === 1
        ? safeQuery
        : "UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'"),
    });
    Object.defineProperty(input, 'params', {
      enumerable: true,
      get: () => (++paramsReads === 1 ? ['safe-change', 'current_phase'] : []),
    });

    const result = executeSamsSQL(db, db, input as any);
    expect(result.row_count).toBe(1);
    expect(queryReads).toBe(1);
    expect(paramsReads).toBe(1);
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe('safe-change');
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'migration_status'",
    ).get()!.value).toBe('not_started');
    const audit = db.query<{ sql_fingerprint: string; params_json: string }, []>(
      'SELECT sql_fingerprint, params_json FROM tool_write_log ORDER BY id DESC LIMIT 1',
    ).get()!;
    expect(audit.sql_fingerprint).toBe(safeQuery);
    expect(JSON.parse(audit.params_json)).toEqual(['safe-change', 'current_phase']);
  });

  test('accepted single-key update remains atomic and preserves an existing manifest exactly', () => {
    executeSamsSQL(db, db, manifestInput());
    const beforeManifest = manifestRow(db);
    const result = update("UPDATE project_meta SET value = 'after-manifest' WHERE key = 'current_phase'");
    expect(result.row_count).toBe(1);
    expect(result.write_audit_id).toMatch(/^wlog:/);
    expect(manifestRow(db)).toEqual(beforeManifest);
    expect(auditCount(db)).toBe(2);
  });

  test('missing non-manifest key remains a valid zero-row audited update', () => {
    const result = update("UPDATE project_meta SET value = 'x' WHERE key = 'missing_key'");
    expect(result.row_count).toBe(0);
    expect(result.write_audit_id).toMatch(/^wlog:/);
    expect(auditCount(db)).toBe(1);
  });

  test('verified SET-clause exploit rejects with and without an existing manifest', () => {
    const exploit = "UPDATE OR REPLACE project_meta SET value=?, key='migration_manifest' WHERE key='current_phase'";
    expect(() => update(exploit, ['evil'])).toThrow(/project_meta_update_shape/);
    expect(manifestRow(db)).toBeNull();
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe('initial');

    executeSamsSQL(db, db, manifestInput());
    const before = manifestRow(db);
    expect(() => update(exploit, ['evil'])).toThrow(/project_meta_update_shape/);
    expect(manifestRow(db)).toEqual(before);
  });

  test('reject-by-default adversarial matrix has no data or audit effects', () => {
    const invalid: Array<[string, Array<string | number | boolean | null>]> = [
      ["UPDATE project_meta SET value = 'x', key = 'other' WHERE key = 'current_phase'", []],
      ["UPDATE OR IGNORE project_meta SET value = 'x' WHERE key = 'current_phase'", []],
      ["UPDATE project_meta SET value = 'x' WHERE key = 'current_phase' -- comment", []],
      ["UPDATE \"project_meta\" SET value = 'x' WHERE key = 'current_phase'", []],
      ["UPDATE [project_meta] SET value = 'x' WHERE key = 'current_phase'", []],
      ["UPDATE `project_meta` SET value = 'x' WHERE key = 'current_phase'", []],
      ["UPDATE project_meta SET \"value\" = 'x' WHERE key = 'current_phase'", []],
      ["UPDATE project_meta SET [value] = 'x' WHERE key = 'current_phase'", []],
      ["UPDATE project_meta SET value = 'x' WHERE \"key\" = 'current_phase'", []],
      ['UPDATE project_meta SET value = ?1 WHERE key = ?2', ['x', 'current_phase']],
      ['UPDATE project_meta SET value = ? WHERE key = ?2', ['x', 'current_phase']],
      ['UPDATE project_meta SET value = :value WHERE key = :key', ['x', 'current_phase']],
      ['UPDATE project_meta SET value = ? WHERE key = ?', ['x', 'current_phase', 'extra']],
      ['UPDATE project_meta SET value = ? WHERE key = ?', ['x']],
      ["UPDATE project_meta SET value = 'x'", []],
      ["UPDATE project_meta SET value = 'x' WHERE key IN ('current_phase')", []],
      ["UPDATE project_meta SET value = 'x' WHERE key = 'current_phase' OR key = 'migration_status'", []],
      ["UPDATE project_meta SET value = 'x' WHERE key = 'current_phase' AND 1 = 1", []],
      ["UPDATE project_meta SET value = upper('x') WHERE key = 'current_phase'", []],
      ["UPDATE project_meta SET value = (SELECT 'x') WHERE key = 'current_phase'", []],
      ["UPDATE project_meta SET value = 'x' WHERE (key = 'current_phase')", []],
      ["UPDATE project_meta SET value = 'x' WHERE key = 'current_phase' COLLATE NOCASE", []],
      ["UPDATE project_meta SET value = 'x' WHERE key = 'current_phase' RETURNING key", []],
      ["UPDATE project_meta SET value = 'x' WHERE key = 'migration_manifest'", []],
      ['UPDATE project_meta SET value = ? WHERE key = ?', [42, 'current_phase']],
      ['UPDATE project_meta SET value = ? WHERE key = ?', ['x', 42]],
      ['UPDATE project_meta SET value = ? WHERE key = ?', ['x', '   ']],
    ];

    for (const [query, params] of invalid) {
      const beforePhase = db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key = 'current_phase'",
      ).get()!.value;
      const beforeAudits = auditCount(db);
      expect(() => update(query, params)).toThrow(SqlSecurityError);
      expect(db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key = 'current_phase'",
      ).get()!.value).toBe(beforePhase);
      expect(auditCount(db)).toBe(beforeAudits);
      expect(manifestRow(db)).toBeNull();
    }
  });

  test('before/after manifest invariant rolls back parser/execution drift', () => {
    executeSamsSQL(db, db, manifestInput());
    const beforeManifest = manifestRow(db);
    const beforePhase = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value;
    const beforeAudits = auditCount(db);
    db.exec(`
      CREATE TRIGGER mutate_manifest_after_phase
      AFTER UPDATE ON project_meta
      WHEN NEW.key = 'current_phase'
      BEGIN
        UPDATE project_meta SET value = 'tampered' WHERE key = 'migration_manifest';
      END
    `);

    expect(() => update("UPDATE project_meta SET value = 'changed' WHERE key = 'current_phase'"))
      .toThrow(/migration_manifest_immutable/);
    expect(manifestRow(db)).toEqual(beforeManifest);
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe(beforePhase);
    expect(auditCount(db)).toBe(beforeAudits);
  });

  test('ordinary project_meta audit failure rolls back the accepted update', () => {
    const beforePhase = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value;
    db.exec(`
      CREATE TRIGGER fail_cp066_update_audit
      BEFORE INSERT ON tool_write_log
      WHEN NEW.target_table = 'project_meta' AND NEW.statement_kind = 'UPDATE'
      BEGIN
        SELECT RAISE(ABORT, 'forced project_meta update audit failure');
      END
    `);

    expect(() => update("UPDATE project_meta SET value = 'must-rollback' WHERE key = 'current_phase'"))
      .toThrow(/forced project_meta update audit failure/);
    expect(db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'current_phase'",
    ).get()!.value).toBe(beforePhase);
    expect(auditCount(db)).toBe(0);
  });

  test('ordinary project_meta DELETE remains forbidden', () => {
    expect(() => executeSamsSQL(db, db, {
      query: "DELETE FROM project_meta WHERE key = 'current_phase'",
      mode: 'write',
      write_tables: ['project_meta'],
      reason: 'must reject',
    })).toThrow(/forbidden_operation/);
  });
});
