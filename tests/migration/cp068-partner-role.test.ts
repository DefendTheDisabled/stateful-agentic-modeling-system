/**
 * CP-068 — session_agents partner-role normalization (§10 verification ledger).
 *
 * Covers the automated gates that bear on C-01..C-06: T-01 (old-DB upgrade), T-02 (fresh
 * DB), T-03 (idempotence and re-entry), T-04 (stale legacy rejection), T-06 (object
 * preservation), T-10 (migration-sequence invariant), T-16 (fresh vs migrated
 * equivalence), T-17 (real two-process concurrency), T-19 (vacuous quality_rating CHECK
 * preserved) and T-21 (contract fixtures).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applySchema,
  SESSION_AGENTS_TABLE_DDL,
  SESSION_AGENTS_VIEW_DDL,
  SESSION_AGENTS_INDEX_DDL,
  SESSION_AGENTS_ROLE_CONSTRAINT_NAME,
  toStoredDdl,
} from '../../src/core/schema.js';
import {
  runMigrations,
  getMigrationManifest,
  assertPostCp068RoleInvariant,
  CP068_MIGRATION_VERSION,
  CP068_MIGRATION_NAME,
  CP068_OLD_SESSION_AGENTS_DDL,
  MigrationSlotConflictError,
} from '../../src/core/migrations.js';
import { applyPreCp068Schema, substituteHistoricalSessionAgents } from '../fixtures/historical-schema.js';
import { revertServedModelSchema, withServedModelColumns } from '../fixtures/cp126.js';

const PRE_CP068_VERSION = CP068_MIGRATION_VERSION - 1;

/**
 * The highest version the shipped manifest declares.
 *
 * CP-068 was the manifest head when these arms were written, so its version doubled as "the
 * version a fully-migrated database ends on". CP-063 pass 3 added migration 12, and the two
 * meanings came apart: a database migrated to completion now ends on 12, not on CP-068's 11.
 *
 * Terminal expectations are expressed against the head so the arms track the manifest instead
 * of pinning whichever CP happened to be last — a literal would only strand them again at
 * migration 13. Assertions that are genuinely ABOUT CP-068's own stamp, slot, or effect keep
 * using CP068_MIGRATION_VERSION: that distinction is the whole point of the repair.
 */
const MANIFEST_HEAD = getMigrationManifest().at(-1)?.version ?? CP068_MIGRATION_VERSION;

/** Real stamps 1..version: CP-stm-106 refuses a lower stamp under a foreign name (state-model:1460). */
function stampThrough(db: Database, version: number): void {
  for (const m of getMigrationManifest()) {
    if (m.version <= version) db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
  }
}

function ensureMigrationsTable(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT;`);
}

/** A pre-CP-068 database, stamped one version short of CP-068, with no rows seeded. */
function makeOldDb(): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  applyPreCp068Schema(db);
  ensureMigrationsTable(db);
  stampThrough(db, PRE_CP068_VERSION);
  return db;
}

interface SeedRow {
  session: string;
  agent: string;
  role: string | null;
  task: string | null;
  description: string | null;
  quality: string | null;
  notes: string | null;
}

/**
 * Deliberately varied seed: several `principal-partner` rows, at least one NULL role,
 * `associate`/`principal`/`assistant` rows, varied `quality_rating` including NULL, and
 * repeated (agent_id, task_type) pairs so `agent_task_affinity` actually produces rows.
 */
const SEED_ROWS: readonly SeedRow[] = [
  { session: 's1', agent: 'partner-opus', role: 'principal-partner', task: 'implementation', description: 'a', quality: 'excellent', notes: 'n1' },
  { session: 's1', agent: 'partner-opus', role: 'principal-partner', task: 'implementation', description: 'b', quality: 'high', notes: null },
  { session: 's2', agent: 'partner-gpt', role: 'principal-partner', task: 'review', description: null, quality: 'good', notes: 'n3' },
  { session: 's2', agent: 'partner-gpt', role: 'principal-partner', task: 'review', description: 'd', quality: 'exceptional', notes: 'n4' },
  { session: 's1', agent: 'associate-opus', role: 'associate', task: 'review', description: 'e', quality: 'high', notes: null },
  { session: 's1', agent: 'associate-opus', role: 'associate', task: 'review', description: 'f', quality: null, notes: 'n6' },
  { session: 's2', agent: 'principal-opus', role: 'principal', task: 'orchestration', description: 'g', quality: 'medium-high', notes: null },
  { session: 's2', agent: 'assistant-sonnet', role: 'assistant', task: 'formatting', description: 'h', quality: 'low', notes: 'n8' },
  { session: 's1', agent: 'state-manager', role: 'state-manager', task: 'persistence', description: 'i', quality: 'good-high', notes: null },
  { session: 's2', agent: 'acf-explorer', role: 'acf-explorer', task: 'discovery', description: null, quality: null, notes: null },
  { session: 's1', agent: 'unlabelled-agent', role: null, task: 'misc', description: 'j', quality: 'medium', notes: 'n10' },
  { session: 's2', agent: 'another-unlabelled', role: null, task: null, description: null, quality: null, notes: null },
];

function seed(db: Database): void {
  db.exec(`INSERT INTO sessions (id, started_at) VALUES ('s1','2026-07-01T00:00:00Z'),('s2','2026-07-02T00:00:00Z')`);
  const stmt = db.prepare(`INSERT INTO session_agents
    (session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  SEED_ROWS.forEach((r, i) => {
    stmt.run(r.session, r.agent, r.role, r.task, r.description, r.quality, r.notes,
      `2026-07-${String(i + 1).padStart(2, '0')}T00:00:00Z`);
  });
}

function allRows(db: Database): Record<string, unknown>[] {
  return db.query<Record<string, unknown>, []>('SELECT * FROM session_agents ORDER BY id').all();
}

function roleCount(db: Database, role: string): number {
  return db.query<{ c: number }, [string]>(
    'SELECT COUNT(*) AS c FROM session_agents WHERE agent_role = ? COLLATE BINARY'
  ).get(role)?.c ?? -1;
}

/** Full per-value role histogram, NULL included, for the §6.5 V(v) comparison. */
function roleHistogram(db: Database): Record<string, number> {
  return Object.fromEntries(
    db.query<{ role: string | null; c: number }, []>(
      'SELECT agent_role AS role, COUNT(*) AS c FROM session_agents GROUP BY agent_role'
    ).all().map(r => [r.role ?? '<null>', r.c])
  );
}

function hasStamp(db: Database, version: number): boolean {
  return (db.query<{ c: number }, [number]>(
    'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = ?'
  ).get(version)?.c ?? 0) > 0;
}

// ─────────────────────────────────────────────────────────────────────────────

describe('CP-068 T-10 — migration-slot allocation is enforced, not assumed', () => {
  test('the manifest is contiguous, strictly increasing and free of duplicates', () => {
    const manifest = getMigrationManifest();
    expect(manifest.length).toBeGreaterThan(0);
    manifest.forEach((m, i) => {
      expect(m.version).toBe(i + 1);
      expect(typeof m.name).toBe('string');
      expect(m.name.length).toBeGreaterThan(0);
    });
    expect(new Set(manifest.map(m => m.version)).size).toBe(manifest.length);
    expect(new Set(manifest.map(m => m.name)).size).toBe(manifest.length);
  });

  test('CP-068 occupies exactly one past the last preceding migration (§6.8, DD-13)', () => {
    const manifest = getMigrationManifest();
    const cp068 = manifest.filter(m => m.name === CP068_MIGRATION_NAME);
    expect(cp068.length).toBe(1);
    expect(cp068[0]!.version).toBe(CP068_MIGRATION_VERSION);

    // "Preceding" and "every migration that is not CP-068" were the same set only while
    // CP-068 was the manifest head. Migration 12 follows it, and the two senses came apart:
    // the allocation claim is about what came BEFORE CP-068 — a version comparison — while
    // the no-collision claim is about anything ELSE sitting in its slot — a name comparison.
    // Both are kept, each on its own predicate, and both read from the manifest.
    const preceding = manifest.filter(m => m.version < CP068_MIGRATION_VERSION);
    const highestPreceding = Math.max(...preceding.map(m => m.version));
    // This is the allocation guard: if another CP takes the slot first, this fails and
    // forces the §6.8 renumber + re-audit rather than shipping a silent collision.
    expect(CP068_MIGRATION_VERSION).toBe(highestPreceding + 1);
    const others = manifest.filter(m => m.name !== CP068_MIGRATION_NAME);
    expect(others.some(m => m.version === CP068_MIGRATION_VERSION)).toBe(false);
  });

  test('the manifest is detached and immutable — MIGRATIONS cannot be mutated through it', () => {
    const a = getMigrationManifest();
    const b = getMigrationManifest();
    expect(a).not.toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a[0])).toBe(true);
    expect(() => { (a as unknown as { push: (x: unknown) => void }).push({ version: 99, name: 'x' }); }).toThrow();
    expect(getMigrationManifest().length).toBe(a.length);
  });
});

describe('CP-068 T-02 / T-19 — fresh database', () => {
  test('a fresh schema is already canonical and the migration is a clean no-op', () => {
    const db = new Database(':memory:');
    applySchema(db);
    const result = runMigrations(db);

    expect(result.success).toBe(true);
    // Terminal version — a fresh schema is stamped through the whole manifest, so it ends on
    // the head. The CP-068-specific claim is the stamp on the next line, which stays pinned.
    expect(result.current_version).toBe(MANIFEST_HEAD);
    expect(hasStamp(db, CP068_MIGRATION_VERSION)).toBe(true);

    const sql = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
    ).get()!.sql;
    // CP-stm-126: migration 22 adds its four columns after CP-068; the base definition is unchanged (state-model:2143).
    expect(sql).toBe(withServedModelColumns(toStoredDdl(SESSION_AGENTS_TABLE_DDL)));
    expect(sql).toContain(`CONSTRAINT ${SESSION_AGENTS_ROLE_CONSTRAINT_NAME}`);
    db.close();
  });

  test('T-19 — the vacuous quality_rating CHECK is preserved verbatim (DD-09)', () => {
    const fresh = new Database(':memory:');
    applySchema(fresh);
    runMigrations(fresh);
    fresh.exec(`INSERT INTO sessions (id, started_at) VALUES ('s','2026-07-01T00:00:00Z')`);
    // The trailing NULL in the IN-list makes the expression NULL for any non-matching
    // value, and CHECK passes on NULL — so a non-vocabulary rating inserts today (F-12).
    expect(() => fresh.exec(
      `INSERT INTO session_agents (session_id, agent_id, quality_rating) VALUES ('s','a','not-a-rating')`
    )).not.toThrow();
    expect(fresh.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
    ).get()!.sql).toContain("'good','medium-high','medium','low',NULL))");
    fresh.close();
  });
});

describe('CP-068 T-01 / T-06 — old-database upgrade', () => {
  test('every §6.5 equation holds, and every non-role column survives exactly', () => {
    const db = makeOldDb();
    seed(db);

    const before = allRows(db);
    const beforeLegacy = roleCount(db, 'principal-partner');
    const beforeNulls = db.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM session_agents WHERE agent_role IS NULL'
    ).get()!.c;
    const beforeView = db.query<Record<string, unknown>, []>(
      'SELECT * FROM agent_task_affinity ORDER BY agent_id, task_type'
    ).all();
    const beforeRoles = roleHistogram(db);
    expect(beforeLegacy).toBe(4);
    expect(beforeNulls).toBe(2);
    expect(beforeView.length).toBeGreaterThan(0); // T-06 needs real view rows to compare

    const result = runMigrations(db);
    expect(result.success).toBe(true);
    // Terminal version — the old database is carried all the way to the manifest head, not
    // merely to CP-068. Every §6.5 equation below is unchanged and still CP-068's own effect.
    expect(result.current_version).toBe(MANIFEST_HEAD);

    // T' = T
    const after = allRows(db);
    expect(after.length).toBe(before.length);
    // S' = 0, S'_ci = 0, P' = S
    expect(roleCount(db, 'principal-partner')).toBe(0);
    expect(db.query<{ c: number }, []>(
      "SELECT COUNT(*) AS c FROM session_agents WHERE agent_role = 'principal-partner' COLLATE NOCASE"
    ).get()!.c).toBe(0);
    expect(roleCount(db, 'partner')).toBe(beforeLegacy);
    // N' = N
    expect(db.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM session_agents WHERE agent_role IS NULL'
    ).get()!.c).toBe(beforeNulls);
    // V'(v) = V(v) for every other value, and NOTHING else moved: the post histogram is
    // the pre histogram with the legacy key renamed to the target key, nothing more.
    const afterRoles = roleHistogram(db);
    const expectedRoles = { ...beforeRoles };
    delete expectedRoles['principal-partner'];
    expectedRoles['partner'] = beforeLegacy;
    expect(afterRoles).toEqual(expectedRoles);

    // id stable, M' = M, and all eight non-role columns IS-identical per id.
    expect(after.map(r => r.id)).toEqual(before.map(r => r.id));
    expect(after.map(r => r.agent_id).sort()).toEqual(before.map(r => r.agent_id).sort());
    for (const [i, row] of after.entries()) {
      const original = before[i]!;
      for (const col of ['id', 'session_id', 'agent_id', 'task_type', 'task_description',
        'quality_rating', 'notes', 'created_at']) {
        expect(row[col]).toBe(original[col]);
      }
      // The role is the ONLY column allowed to change, and only for the mapped value.
      expect(row.agent_role).toBe(
        original.agent_role === 'principal-partner' ? 'partner' : original.agent_role
      );
    }

    // T-06 — canonical objects restored, and the view still produces identical rows.
    expect(db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='view' AND name='agent_task_affinity'"
    ).get()!.sql).toBe(toStoredDdl(SESSION_AGENTS_VIEW_DDL));
    SESSION_AGENTS_INDEX_DDL.forEach((ddl, i) => {
      const name = ['idx_session_agents_session', 'idx_session_agents_agent', 'idx_session_agents_task'][i]!;
      expect(db.query<{ sql: string }, [string]>(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name = ?"
      ).get(name)!.sql).toBe(toStoredDdl(ddl));
    });
    expect(db.query<Record<string, unknown>, []>(
      'SELECT * FROM agent_task_affinity ORDER BY agent_id, task_type'
    ).all()).toEqual(beforeView);

    // No residue from the rebuild.
    expect(db.query<{ c: number }, []>(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE '%cp068_old%'"
    ).get()!.c).toBe(0);
    db.close();
  });

  test('T-04 — the named CHECK actually closes recurrence (§8.5 ground 3)', () => {
    const db = makeOldDb();
    seed(db);
    expect(runMigrations(db).success).toBe(true);
    db.exec(`INSERT INTO sessions (id, started_at) VALUES ('s9','2026-07-09T00:00:00Z')`);
    expect(() => db.exec(
      `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('s9','x','principal-partner')`
    )).toThrow();
    expect(() => db.exec(
      `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('s9','x','partner')`
    )).not.toThrow();
    // NULL and omission stay valid — the taxonomy is optional (§14, T-08).
    expect(() => db.exec(
      `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('s9','y',NULL)`
    )).not.toThrow();
    expect(() => db.exec(
      `INSERT INTO session_agents (session_id, agent_id) VALUES ('s9','z')`
    )).not.toThrow();
    db.close();
  });
});

describe('CP-068 T-03 — idempotence and re-entry', () => {
  test('a second run is a no-op', () => {
    const db = makeOldDb();
    seed(db);
    expect(runMigrations(db).success).toBe(true);
    const snapshot = allRows(db);

    const second = runMigrations(db);
    expect(second.success).toBe(true);
    expect(second.applied).toEqual([]);
    // Terminal version — the first run carried the database to the manifest head; a no-op
    // second run must report that same head. "Applied nothing" is the line above.
    expect(second.current_version).toBe(MANIFEST_HEAD);
    expect(allRows(db)).toEqual(snapshot);
    db.close();
  });

  test('re-entry after the CP-068 stamp is deleted re-applies cleanly against the new schema', () => {
    const db = makeOldDb();
    seed(db);
    expect(runMigrations(db).success).toBe(true);
    const snapshot = allRows(db);

    // Delete the CP-068 stamp and every later stamp so getCurrentVersion's MAX regresses. CP-stm-126: migration 22's
    // columns go with its stamp, so CP-068 re-enters against its own nine-column table (state-model:2143).
    revertServedModelSchema(db);
    db.exec(`DELETE FROM schema_migrations WHERE version >= ${CP068_MIGRATION_VERSION}`);
    const again = runMigrations(db);

    expect(again.success).toBe(true);
    // The DELETE above removes CP-068's stamp AND every later one, so re-entry re-applies
    // exactly that set, in order — [11] when CP-068 was last, [11, 12] now. Built from the
    // manifest so the arm still asserts the FULL ordered list rather than being relaxed to
    // "contains CP-068"; the next line keeps CP-068's own re-application explicit.
    const reapplied = getMigrationManifest()
      .map(m => m.version)
      .filter(v => v >= CP068_MIGRATION_VERSION);
    expect(again.applied).toEqual(reapplied);
    expect(again.applied[0]).toBe(CP068_MIGRATION_VERSION);
    expect(allRows(db)).toEqual(snapshot); // the fresh path rebuilt nothing
    expect(hasStamp(db, CP068_MIGRATION_VERSION)).toBe(true);
    db.close();
  });
});

describe('CP-068 T-16 — fresh and migrated databases are equivalent', () => {
  test('identical canonical structure and identical CHECK semantics', () => {
    const fresh = new Database(':memory:');
    applySchema(fresh);
    runMigrations(fresh);

    const migrated = makeOldDb();
    seed(migrated);
    runMigrations(migrated);

    const objectsOf = (db: Database) => db.query<{ type: string; name: string; sql: string | null }, []>(
      `SELECT type, name, sql FROM sqlite_master
       WHERE tbl_name = 'session_agents' OR name = 'agent_task_affinity' ORDER BY type, name`
    ).all();
    expect(objectsOf(migrated)).toEqual(objectsOf(fresh));

    const xinfoOf = (db: Database) => db.query<Record<string, unknown>, []>(
      "SELECT * FROM pragma_table_xinfo('session_agents')"
    ).all();
    expect(xinfoOf(migrated)).toEqual(xinfoOf(fresh));
    expect(
      migrated.query("SELECT * FROM pragma_table_list WHERE name='session_agents'").all()
    ).toEqual(fresh.query("SELECT * FROM pragma_table_list WHERE name='session_agents'").all());

    // Negative fixtures differing only in CHECK semantics — a structural match must not
    // hide a behavioral difference.
    for (const db of [fresh, migrated]) {
      db.exec(`INSERT INTO sessions (id, started_at) VALUES ('sx','2026-07-01T00:00:00Z')`);
      expect(() => db.exec(
        `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('sx','a','principal-partner')`
      )).toThrow();
      expect(() => db.exec(
        `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('sx','a','partner')`
      )).not.toThrow();
      expect(() => db.exec(
        `INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('sx','a','nonsense')`
      )).toThrow();
    }
    fresh.close();
    migrated.close();
  });
});

describe('CP-068 T-21 — contract fixtures all reach CONFLICT before any stamp', () => {
  /** Build a v(N-1)-stamped database, mutate it, and run migrations. */
  function conflictCase(mutate: (db: Database) => void): { error: string; stamped: boolean; db: Database } {
    const db = makeOldDb();
    seed(db);
    mutate(db);
    const result = runMigrations(db);
    expect(result.success).toBe(false);
    return { error: result.error ?? '', stamped: hasStamp(db, CP068_MIGRATION_VERSION), db };
  }

  test('session_agents absent (DD-08)', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec('DROP VIEW agent_task_affinity');
      d.exec('DROP TABLE session_agents');
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(error).toContain('absent');
    expect(stamped).toBe(false);
    db.close();
  });

  test('malformed columns', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec('ALTER TABLE session_agents ADD COLUMN unexpected_column TEXT');
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(stamped).toBe(false);
    db.close();
  });

  test('a transitional CHECK admitting BOTH values', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec('DROP VIEW agent_task_affinity');
      d.exec('DROP TABLE session_agents');
      d.exec(`CREATE TABLE session_agents (
    id              INTEGER PRIMARY KEY,
    session_id      TEXT    NOT NULL REFERENCES sessions(id),
    agent_id        TEXT    NOT NULL,
    agent_role      TEXT    CHECK (agent_role IN (
                        'principal','principal-partner','partner','associate',
                        'assistant','state-manager','acf-explorer')),
    task_type       TEXT,
    task_description TEXT,
    quality_rating  TEXT    CHECK (quality_rating IN (
                        'exceptional','excellent','high','good-high',
                        'good','medium-high','medium','low',NULL)),
    notes           TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT`);
      d.exec(SESSION_AGENTS_VIEW_DDL);
      for (const ddl of SESSION_AGENTS_INDEX_DDL) d.exec(ddl);
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(stamped).toBe(false);
    db.close();
  });

  test('an extra index on session_agents', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec('CREATE INDEX idx_extra_session_agents ON session_agents(created_at)');
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(error).toContain('indexes on session_agents');
    expect(stamped).toBe(false);
    db.close();
  });

  test('an extra trigger on session_agents', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec(`CREATE TRIGGER trg_extra AFTER INSERT ON session_agents BEGIN
                SELECT 1; END`);
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(error).toContain('trigger');
    expect(stamped).toBe(false);
    db.close();
  });

  test('an extra view referencing session_agents', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec('CREATE VIEW v_extra AS SELECT agent_id FROM session_agents');
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(error).toContain('views referencing session_agents');
    expect(stamped).toBe(false);
    db.close();
  });

  test('an inbound foreign key into session_agents', () => {
    const { error, stamped, db } = conflictCase(d => {
      d.exec('CREATE TABLE dependent_thing (id INTEGER PRIMARY KEY, sa INTEGER REFERENCES session_agents(id))');
    });
    expect(error).toContain('CP-068 CONFLICT');
    expect(error).toContain('inbound foreign key');
    expect(stamped).toBe(false);
    db.close();
  });

  test('an unexpected NOCASE case variant trips G1 (§6.4)', () => {
    const db = makeOldDb();
    seed(db);
    // The exact OLD CHECK would refuse a case variant, so the only way one exists in a
    // real database is that it arrived while enforcement was off. `ignore_check_constraints`
    // reproduces exactly that — which is the case G1's NOCASE completeness gate exists for:
    // the BINARY mapping predicate would miss it and leave a row the new CHECK rejects.
    db.exec(`INSERT INTO sessions (id, started_at) VALUES ('sv','2026-07-20T00:00:00Z')`);
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.exec(`INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES ('sv','v','Principal-Partner')`);
    db.exec('PRAGMA ignore_check_constraints = OFF');

    const result = runMigrations(db);
    expect(result.success).toBe(false);
    expect(result.error).toContain('CP-068 CONFLICT');
    expect(result.error).toContain('G1');
    expect(hasStamp(db, CP068_MIGRATION_VERSION)).toBe(false);
    // Fail-closed: the variant and the legacy rows are all still exactly as they were.
    expect(roleCount(db, 'principal-partner')).toBe(4);
    expect(db.query<{ c: number }, []>(
      "SELECT COUNT(*) AS c FROM session_agents WHERE agent_role = 'Principal-Partner' COLLATE BINARY"
    ).get()!.c).toBe(1);
    db.close();
  });

  test('a CONFLICT leaves no logical change — the legacy rows are untouched', () => {
    const db = makeOldDb();
    seed(db);
    db.exec('CREATE INDEX idx_extra_session_agents ON session_agents(created_at)');
    const before = allRows(db);
    expect(runMigrations(db).success).toBe(false);
    expect(allRows(db)).toEqual(before);
    expect(roleCount(db, 'principal-partner')).toBe(4);
    db.close();
  });
});

describe('CP-068 C-05 — runner concurrency, stamp and FK contract', () => {
  // NOTE ON REACHABILITY. `getCurrentVersion` is MAX(version), so a version that is
  // already stamped is never > MAX and therefore never enters the pending list. The
  // stamp-check branches (C-05 rules 3 and 4) are consequently reachable ONLY when the
  // stamp appears BETWEEN the pre-lock pending computation and the lock acquisition —
  // which is exactly the F-11 race C-05 exists to close. They cannot be reached by
  // manipulating stamps in-process. Rule 3 is covered by T-17 below (one process applies,
  // the other takes the exact-skip path); rule 4 is covered by the interleaving test here.

  test('a stamped-but-unapplied CP-068 is caught by the C-04 detector, not silently accepted', () => {
    const db = makeOldDb();
    seed(db);
    // MAX becomes CP-068's version, so CP-068 itself is no longer pending — but the schema
    // was never migrated. §6.7: the post-version invariant DETECTS this; it cannot undo it.
    db.exec(`INSERT INTO schema_migrations (version, name) VALUES (${CP068_MIGRATION_VERSION}, '${CP068_MIGRATION_NAME}')`);

    const result = runMigrations(db);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Post-CP-068 session_agents role invariant failed');
    // CP-068 is skipped because it is stamped. Migrations ABOVE it were never stamped here,
    // so they are genuinely pending and do run — "nothing is pending" was true only while
    // CP-068 was the head. The arm's claim is that CP-068 was not applied; it is expressed
    // as the exact ordered set of everything above CP-068, read from the manifest, so a
    // thirteenth migration does not strand it and a silently-applied CP-068 still fails.
    const above = getMigrationManifest()
      .map(m => m.version)
      .filter(v => v > CP068_MIGRATION_VERSION);
    expect(result.applied).toEqual(above);
    expect(result.applied).not.toContain(CP068_MIGRATION_VERSION);
    // Nothing was rebuilt — the OLD definition and the legacy rows are intact.
    expect(roleCount(db, 'principal-partner')).toBe(4);
    expect(db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
    ).get()!.sql).toBe(withServedModelColumns(CP068_OLD_SESSION_AGENTS_DDL)); // CP-stm-126: 22 runs above the skipped 11, like 12-21
    expect(db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
    db.close();
  });

  test('MigrationSlotConflictError carries the version and both names', () => {
    const err = new MigrationSlotConflictError(CP068_MIGRATION_VERSION, CP068_MIGRATION_NAME, 'other');
    expect(err.name).toBe('MigrationSlotConflictError');
    expect(err.version).toBe(CP068_MIGRATION_VERSION);
    expect(err.expected_name).toBe(CP068_MIGRATION_NAME);
    expect(err.stamped_name).toBe('other');
    expect(err.message).toContain('MIGRATION_SLOT_CONFLICT');
  });

  test('rule 4 — a slot taken under another name mid-race is a typed conflict, applying nothing', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cp068-slot-'));
    try {
      const dbPath = join(tempRoot, 'sams.db');
      const markerPath = join(tempRoot, 'held.marker');

      const setup = new Database(dbPath, { create: true });
      setup.exec('PRAGMA journal_mode = WAL');
      setup.exec('PRAGMA foreign_keys = ON');
      applyPreCp068Schema(setup);
      ensureMigrationsTable(setup);
      stampThrough(setup, PRE_CP068_VERSION);
      setup.exec(`INSERT INTO sessions (id, started_at) VALUES ('s1','2026-07-01T00:00:00Z')`);
      setup.exec(`INSERT INTO session_agents (session_id, agent_id, agent_role)
                  VALUES ('s1','partner-opus','principal-partner')`);
      setup.close();

      // A competing build takes slot N under its OWN name and holds the write lock, so our
      // runner computes its pending list from the pre-commit snapshot and then blocks.
      const holderPath = join(tempRoot, 'holder.ts');
      writeFileSync(holderPath, `
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
const db = new Database(process.argv[2], { create: false, readwrite: true });
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 15000');
db.exec('BEGIN IMMEDIATE');
db.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)')
  .run(${CP068_MIGRATION_VERSION}, 'cp062_something_else');
writeFileSync(process.argv[3], 'held');
await Bun.sleep(1500);
db.exec('COMMIT');
db.close();
`);
      const holder = Bun.spawn({
        cmd: [process.execPath, '--no-env-file', holderPath, dbPath, markerPath],
        stdout: 'pipe', stderr: 'pipe',
      });

      const deadline = Date.now() + 15_000;
      while (!existsSync(markerPath) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(markerPath)).toBe(true);

      const db = new Database(dbPath, { create: false, readwrite: true });
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA busy_timeout = 15000');
      db.exec('PRAGMA foreign_keys = ON');
      const result = runMigrations(db); // blocks on BEGIN IMMEDIATE until the holder commits

      expect(result.success).toBe(false);
      expect(result.error).toContain('MIGRATION_SLOT_CONFLICT');
      expect(result.error).toContain('cp062_something_else');
      expect(result.applied).toEqual([]);
      // No application: the legacy row and the OLD definition are untouched.
      expect(roleCount(db, 'principal-partner')).toBe(1);
      expect(db.query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
      ).get()!.sql).toBe(CP068_OLD_SESSION_AGENTS_DDL);
      expect(db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
      expect(() => { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); }).not.toThrow();
      db.close();

      await holder.exited;
    } finally {
      try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 30_000);

  test('FK enforcement is restored and read back on the success AND failure paths', () => {
    const ok = makeOldDb();
    seed(ok);
    expect(runMigrations(ok).success).toBe(true);
    expect(ok.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
    ok.close();

    const bad = makeOldDb();
    seed(bad);
    bad.exec('CREATE INDEX idx_extra_session_agents ON session_agents(created_at)');
    expect(runMigrations(bad).success).toBe(false);
    expect(bad.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1);
    // and no transaction was leaked
    expect(() => { bad.exec('BEGIN IMMEDIATE'); bad.exec('ROLLBACK'); }).not.toThrow();
    bad.close();
  });

  test('the reported version is derived from the database, not from arithmetic', () => {
    const db = makeOldDb();
    seed(db);
    db.exec('CREATE INDEX idx_extra_session_agents ON session_agents(created_at)');
    const result = runMigrations(db);
    expect(result.success).toBe(false);
    // Nothing applied, so the DB-derived version is still the pre-CP-068 stamp.
    expect(result.current_version).toBe(PRE_CP068_VERSION);
    expect(result.applied).toEqual([]);
    db.close();
  });
});

describe('CP-068 C-04 — the persistent invariant is forward-tolerant', () => {
  test('it passes on a canonical post-CP-068 schema and is inert below the version', () => {
    const db = new Database(':memory:');
    applySchema(db);
    runMigrations(db);
    expect(() => assertPostCp068RoleInvariant(db, CP068_MIGRATION_VERSION)).not.toThrow();
    expect(() => assertPostCp068RoleInvariant(db, CP068_MIGRATION_VERSION - 1)).not.toThrow();
    db.close();
  });

  test('it rejects a stamped-but-wrong schema that lost the invariant', () => {
    const db = new Database(':memory:');
    applySchema(db);
    substituteHistoricalSessionAgents(db); // legacy table under a post-CP-068 version
    expect(() => assertPostCp068RoleInvariant(db, CP068_MIGRATION_VERSION))
      .toThrow(/named role constraint .* is absent/);
    db.close();
  });

  test('it tolerates a LARGER vocabulary — it pins only the role invariant, not the list', () => {
    const db = new Database(':memory:');
    applySchema(db);
    db.exec('DROP VIEW agent_task_affinity');
    db.exec('DROP TABLE session_agents');
    // A hypothetical later CP adds a role. The forward-tolerant detector must not care.
    db.exec(`CREATE TABLE session_agents (
    id              INTEGER PRIMARY KEY,
    session_id      TEXT    NOT NULL REFERENCES sessions(id),
    agent_id        TEXT    NOT NULL,
    agent_role      TEXT    CONSTRAINT ${SESSION_AGENTS_ROLE_CONSTRAINT_NAME} CHECK (agent_role IN (
                        'principal','partner','associate','conductor',
                        'assistant','state-manager','acf-explorer')),
    task_type       TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT`);
    expect(() => assertPostCp068RoleInvariant(db, CP068_MIGRATION_VERSION)).not.toThrow();
    db.close();
  });

  test('it rejects a schema that re-admits the retired value', () => {
    const db = new Database(':memory:');
    applySchema(db);
    db.exec('DROP VIEW agent_task_affinity');
    db.exec('DROP TABLE session_agents');
    db.exec(`CREATE TABLE session_agents (
    id              INTEGER PRIMARY KEY,
    session_id      TEXT    NOT NULL REFERENCES sessions(id),
    agent_id        TEXT    NOT NULL,
    agent_role      TEXT    CONSTRAINT ${SESSION_AGENTS_ROLE_CONSTRAINT_NAME} CHECK (agent_role IN (
                        'principal','partner','principal-partner','associate',
                        'assistant','state-manager','acf-explorer')),
    task_type       TEXT,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT`);
    expect(() => assertPostCp068RoleInvariant(db, CP068_MIGRATION_VERSION))
      .toThrow(/STILL admitted/);
    db.close();
  });
});

describe('CP-068 T-17 — real two-process concurrency', () => {
  let tempRoot: string;

  beforeEach(() => { tempRoot = mkdtempSync(join(tmpdir(), 'cp068-concurrency-')); });
  afterEach(() => { try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ } });

  test('two overlapping processes apply CP-068 exactly once, with no leaked transaction', async () => {
    const srcRoot = join(import.meta.dir, '..', '..').replaceAll('\\', '/');
    const dbPath = join(tempRoot, 'sams.db');

    // Build a pre-CP-068 file database with production-equivalent pragmas.
    const setup = new Database(dbPath, { create: true });
    setup.exec('PRAGMA journal_mode = WAL');
    setup.exec('PRAGMA busy_timeout = 15000');
    setup.exec('PRAGMA foreign_keys = ON');
    applyPreCp068Schema(setup);
    ensureMigrationsTable(setup);
    stampThrough(setup, PRE_CP068_VERSION);
    setup.exec(`INSERT INTO sessions (id, started_at) VALUES ('s1','2026-07-01T00:00:00Z')`);
    const stmt = setup.prepare(
      `INSERT INTO session_agents (session_id, agent_id, agent_role, task_type, quality_rating)
       VALUES ('s1', ?, 'principal-partner', 'implementation', 'high')`);
    for (let i = 0; i < 4000; i++) stmt.run(`agent-${i % 50}`); // enough work to overlap
    setup.close();

    const workerPath = join(tempRoot, 'worker.ts');
    writeFileSync(workerPath, `
import { Database } from 'bun:sqlite';
import { runMigrations } from 'file:///${srcRoot}/src/core/migrations.ts';
const db = new Database(process.argv[2], { create: false, readwrite: true });
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 15000');
db.exec('PRAGMA foreign_keys = ON');
const result = runMigrations(db);
const fk = db.query('PRAGMA foreign_keys').get();
let leaked = false;
try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); } catch { leaked = true; }
console.log(JSON.stringify({ result, fk, leaked }));
db.close();
`);

    const spawnWorker = () => Bun.spawn({
      cmd: [process.execPath, '--no-env-file', workerPath, dbPath],
      stdout: 'pipe', stderr: 'pipe',
    });
    const [a, b] = [spawnWorker(), spawnWorker()];
    const [outA, outB, errA, errB] = await Promise.all([
      new Response(a.stdout).text(), new Response(b.stdout).text(),
      new Response(a.stderr).text(), new Response(b.stderr).text(),
    ]);
    await Promise.all([a.exited, b.exited]);

    const parse = (out: string, err: string) => {
      const line = out.trim().split('\n').filter(Boolean).pop();
      if (!line) throw new Error(`worker produced no output. stderr: ${err}`);
      return JSON.parse(line) as {
        result: { applied: number[]; current_version: number; success: boolean; error?: string };
        fk: Record<string, number>; leaked: boolean;
      };
    };
    const resultA = parse(outA, errA);
    const resultB = parse(outB, errB);

    // Neither process may fail, leak a transaction, or leave FK enforcement off.
    for (const r of [resultA, resultB]) {
      expect(r.result.success).toBe(true);
      // Terminal version — both processes end on the manifest head. The CP-068-specific
      // claim is `appliedCount` below: exactly one process applied CP-068's own version.
      expect(r.result.current_version).toBe(MANIFEST_HEAD);
      expect(Object.values(r.fk)[0]).toBe(1);
      expect(r.leaked).toBe(false);
    }
    // Exactly one process actually applied it — the other took the exact-skip path.
    const appliedCount = [resultA, resultB]
      .filter(r => r.result.applied.includes(CP068_MIGRATION_VERSION)).length;
    expect(appliedCount).toBe(1);

    // One stamp, and the data mapped exactly once.
    const verify = new Database(dbPath, { readonly: true });
    expect(verify.query<{ c: number }, [number]>(
      'SELECT COUNT(*) AS c FROM schema_migrations WHERE version = ?'
    ).get(CP068_MIGRATION_VERSION)!.c).toBe(1);
    expect(verify.query<{ c: number }, []>(
      "SELECT COUNT(*) AS c FROM session_agents WHERE agent_role = 'partner'"
    ).get()!.c).toBe(4000);
    expect(verify.query<{ c: number }, []>(
      "SELECT COUNT(*) AS c FROM session_agents WHERE agent_role = 'principal-partner'"
    ).get()!.c).toBe(0);
    verify.close();
  }, 60_000);
});
