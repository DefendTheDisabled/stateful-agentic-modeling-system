/**
 * CP-063 Phase D pass 3 — per-vector execution attribution (§13.1a (I), §7.2c pass 3).
 *
 * The claim this file exists to establish is narrow and load-bearing: **migration 12 adds a
 * container for attributing FUTURE vectors, and moves nothing that is already there.** On the
 * production database that is 75,687 vectors the migration must not touch.
 *
 * Groups:
 *   A — the representation preflight, re-run in-suite so the choice stays measured rather
 *       than remembered (§7.2c requires the metadata-vs-auxiliary discrimination to be proven)
 *   B — migration mechanics: apply, idempotence, fresh/migrated parity, slot conflict, no backfill
 *   C — corpus preservation, with a comparator that is shown capable of failing
 *   D — the three-way vocabulary pin: EXECUTION_BINDINGS = PROFILE_BINDINGS = the DDL CHECKs
 *   E — the row helpers, including their non-throwing contract
 *   F — backup and exact-snapshot round trips
 *
 * Every arm that asserts an ABSENCE carries a confusable positive on the same instrument. An
 * assertion that could never have failed is not evidence, and a green suite cannot tell the
 * two apart (see `state-model:704`).
 *
 * Content-free: synthetic deterministic vectors only. No production path is opened.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applySchema,
  applyVecSchema,
  resetVec0Tables,
  recordVectorAttribution,
  deleteVectorAttribution,
  ATTRIBUTABLE_VEC_TABLES,
  VECTOR_ATTRIBUTION_DDL,
  toStoredDdl,
} from '../../src/core/schema.js';
import {
  runMigrations,
  getMigrationManifest,
  CP063_MIGRATION_VERSION,
  CP063_MIGRATION_NAME,
  MigrationSlotConflictError,
} from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { EXECUTION_BINDINGS, EMBEDDING_PATHS, isExecutionBinding } from '../../src/types.js';
import { PROFILE_BINDINGS } from '../../src/embedding/broker/execution-profile.js';
import { performBackup, getDefaultBackupConfig } from '../../src/lifecycle/backup.js';
import { inspectExistingDatabaseForExactSnapshot } from '../../src/migration/exact-snapshot.js';

const DIM = 768;
const SEEDED_ROWS = 6;
const PRE_CP063_VERSION = CP063_MIGRATION_VERSION - 1;

/**
 * Head-relative terminal expectations (the CP-068 repair, applied here when CP-stm-078 added
 * migration 13). CP-063 was the manifest head when these arms were written, so "applies exactly
 * [12]" and "lands on 12" doubled as "applies everything from 12" and "lands on the head". Those
 * meanings came apart at 13. Assertions about CP-063's OWN slot, stamp and effect keep using
 * CP063_MIGRATION_VERSION; terminal ones use the manifest.
 */
const MANIFEST_HEAD = getMigrationManifest().at(-1)?.version ?? CP063_MIGRATION_VERSION;
const versionsFrom = (v: number): number[] =>
  getMigrationManifest().map((m) => m.version).filter((x) => x >= v);

let root: string;

/**
 * Every database this file opens, closed in `afterEach` before the directory is removed.
 *
 * Windows holds a lock for as long as any SQLite handle is open, and a test that returns
 * early or fails an assertion never reaches its own `db.close()`. Without this, cleanup
 * raised EBUSY and Bun attributed the failure to tests whose BODIES had passed — a red suite
 * that pointed at the wrong thing.
 */
const openDbs: Database[] = [];

function track(db: Database): Database {
  openDbs.push(db);
  return db;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sams-cp063-attr-'));
});

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()?.close(); } catch { /* already closed by the test — fine */ }
  }
  // Removal is best-effort: the harness owns this run's tmp root and reclaims it. A cleanup
  // failure is not a result about the code under test and must not be reported as one.
  try {
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  } catch { /* Windows may still hold the directory briefly */ }
});

/** Deterministic synthetic vector — content-free by construction. */
function vec(seed: number): Float32Array {
  const v = new Float32Array(DIM);
  let x = (seed * 2654435761) % 4294967296;
  for (let i = 0; i < DIM; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    v[i] = (x / 2147483648) * 2 - 1;
  }
  let n = 0;
  for (let i = 0; i < DIM; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < DIM; i++) v[i] /= n;
  return v;
}

const VEC_COLUMN: Record<string, string> = {
  vec_state_entries: 'content_embedding',
  vec_project_files: 'chunk_embedding',
  vec_session_messages: 'content_embedding',
};

/** SHA-256 over (rowid, vector bytes) in rowid order — the corpus-preservation comparator. */
function corpusHash(db: Database, table: string): string {
  const col = VEC_COLUMN[table];
  const rows = db
    .query<{ rid: number; b: Uint8Array }, []>(`SELECT rowid AS rid, ${col} AS b FROM ${table} ORDER BY rowid`)
    .all();
  const h = createHash('sha256');
  for (const r of rows) {
    h.update(String(r.rid));
    h.update(':');
    h.update(Buffer.from(r.b));
    h.update('|');
  }
  return `${rows.length}:${h.digest('hex')}`;
}

/** Top-k rowids AND distances — retrieval behaviour, not just row survival. */
function knn(db: Database, table: string, seed: number, k = 3): string {
  const col = VEC_COLUMN[table];
  return db
    .query<{ rowid: number; distance: number }, [Uint8Array, number]>(
      `SELECT rowid, distance FROM ${table} WHERE ${col} MATCH ? AND k = ? ORDER BY distance`,
    )
    .all(new Uint8Array(vec(seed).buffer), k)
    .map((r) => `${r.rowid}@${r.distance.toFixed(9)}`)
    .join(',');
}

function stampThrough(db: Database, version: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT;`);
  // Real stamps 1..version: CP-stm-106 refuses a lower stamp under a foreign name (state-model:1460).
  for (const m of getMigrationManifest()) {
    if (m.version <= version) db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
  }
}

/**
 * A pre-CP-063 database: the full current schema with `vector_attribution` REMOVED and the
 * stamp one short of 12, holding a populated vector corpus.
 *
 * Dropping the table after `applySchema` is what makes this a faithful legacy prestate —
 * CORE_DDL now contains it, and a fixture that kept it would test the migration against a
 * database that never needed it.
 */
function makeLegacyDb(path: string): { db: Database; vecLoaded: boolean } {
  const db = track(new Database(path, { create: true }));
  applySchema(db);
  const { vecLoaded } = loadExtensions(db);
  if (vecLoaded) applyVecSchema(db);
  db.exec('DROP TABLE IF EXISTS vector_attribution');
  stampThrough(db, PRE_CP063_VERSION);

  if (vecLoaded) {
    for (const table of ATTRIBUTABLE_VEC_TABLES) {
      const col = VEC_COLUMN[table];
      const ins = db.prepare(`INSERT INTO ${table}(rowid, ${col}) VALUES (?, ?)`);
      for (let i = 1; i <= SEEDED_ROWS; i++) ins.run(i, vec(i * 7 + table.length));
    }
  }
  return { db, vecLoaded };
}

function tableSql(db: Database, name: string): string | null {
  return (
    db
      .query<{ sql: string }, [string]>(`SELECT sql FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(name)?.sql ?? null
  );
}

function attributionOf(db: Database, table: string, rowid: number): { b: string | null; p: string | null } {
  const col = VEC_COLUMN[table];
  const r = db
    .query<{ b: string | null; p: string | null }, [number]>(
      `SELECT a.execution_binding AS b, a.embedding_path AS p
       FROM ${table} v
       LEFT JOIN vector_attribution a ON a.vec_table = '${table}' AND a.vec_rowid = v.rowid
       WHERE v.rowid = ? AND v.${col} IS NOT NULL`,
    )
    .get(rowid);
  return { b: r?.b ?? null, p: r?.p ?? null };
}

// ─────────────────────────────────────────────────────────────────────────────
describe('CP-063 pass 3 — A: the representation preflight, re-measured in-suite', () => {
  test('vec0 METADATA columns cannot store NULL — the measurement that eliminated them', () => {
    const db = track(new Database(':memory:'));
    const { vecLoaded } = loadExtensions(db);
    if (!vecLoaded) return;

    db.exec(`CREATE VIRTUAL TABLE meta_probe USING vec0(
        e float[8], execution_binding TEXT, embedding_path TEXT)`);

    // Omitting the metadata column is refused …
    expect(() =>
      db.prepare('INSERT INTO meta_probe(rowid, e) VALUES (?, ?)').run(1, new Float32Array(8)),
    ).toThrow();
    // … and so is an explicit NULL.
    expect(() =>
      db
        .prepare('INSERT INTO meta_probe(rowid, e, execution_binding, embedding_path) VALUES (?,?,?,?)')
        .run(2, new Float32Array(8), null, null),
    ).toThrow();

    // CONFUSABLE POSITIVE — the same statement with NON-null values is accepted, so the two
    // refusals above are about NULL specifically and not a broken INSERT.
    db.prepare('INSERT INTO meta_probe(rowid, e, execution_binding, embedding_path) VALUES (?,?,?,?)').run(
      3,
      new Float32Array(8),
      'cpu/q8',
      'scalar',
    );
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM meta_probe').get()?.c).toBe(1);
    db.close();
  });

  test('native ALTER TABLE ADD COLUMN is refused on vec0 but accepted on an ordinary table', () => {
    const db = track(new Database(':memory:'));
    const { vecLoaded } = loadExtensions(db);
    if (!vecLoaded) return;

    db.exec('CREATE VIRTUAL TABLE alter_probe USING vec0(e float[8])');
    expect(() => db.exec('ALTER TABLE alter_probe ADD COLUMN execution_binding TEXT')).toThrow();

    // CONFUSABLE POSITIVE — same statement form, same connection, ordinary table.
    db.exec('CREATE TABLE alter_control(a INTEGER)');
    db.exec('ALTER TABLE alter_control ADD COLUMN execution_binding TEXT');
    const cols = db.query<{ name: string }, []>('PRAGMA table_info(alter_control)').all().map((c) => c.name);
    expect(cols).toContain('execution_binding');
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CP-063 pass 3 — B: migration mechanics', () => {
  test('a legacy v11 database gains exactly migration 12, with the exact shipped DDL', () => {
    const { db } = makeLegacyDb(join(root, 'legacy.db'));
    expect(tableSql(db, 'vector_attribution')).toBeNull();

    const result = runMigrations(db);
    expect(result.success).toBe(true);
    expect(result.applied).toEqual(versionsFrom(CP063_MIGRATION_VERSION));
    expect(result.applied[0]).toBe(CP063_MIGRATION_VERSION);
    expect(result.current_version).toBe(MANIFEST_HEAD);

    const stored = tableSql(db, 'vector_attribution');
    expect(stored).not.toBeNull();
    expect(stored).toBe(toStoredDdl(VECTOR_ATTRIBUTION_DDL));

    const stamp = db
      .query<{ name: string }, [number]>('SELECT name FROM schema_migrations WHERE version = ?')
      .get(CP063_MIGRATION_VERSION);
    expect(stamp?.name).toBe(CP063_MIGRATION_NAME);
    db.close();
  });

  test('the migration writes NO attribution rows — history stays unknown, no backfill', () => {
    const { db, vecLoaded } = makeLegacyDb(join(root, 'nobackfill.db'));
    runMigrations(db);

    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(0);

    if (vecLoaded) {
      // Every pre-existing vector reads unknown through the reader join.
      for (const table of ATTRIBUTABLE_VEC_TABLES) {
        for (let i = 1; i <= SEEDED_ROWS; i++) {
          expect(attributionOf(db, table, i)).toEqual({ b: null, p: null });
        }
      }
    }
    db.close();
  });

  test('re-running migrations is a no-op that preserves attribution rows', () => {
    const { db } = makeLegacyDb(join(root, 'idem.db'));
    runMigrations(db);
    recordVectorAttribution(db, 'vec_state_entries', 1, 'webgpu/fp16', 'scalar');

    const second = runMigrations(db);
    expect(second.success).toBe(true);
    expect(second.applied).toEqual([]); // nothing re-applied
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(1);
    db.close();
  });

  test('fresh and migrated databases end with byte-identical DDL (bootstrap parity)', () => {
    const { db: migrated } = makeLegacyDb(join(root, 'migrated.db'));
    runMigrations(migrated);
    const migratedSql = tableSql(migrated, 'vector_attribution');
    migrated.close();

    const fresh = track(new Database(join(root, 'fresh.db'), { create: true }));
    applySchema(fresh); // CORE_DDL already contains the table
    const freshBefore = tableSql(fresh, 'vector_attribution');
    expect(freshBefore).not.toBeNull(); // fresh DBs do NOT wait for migration 12
    const freshResult = runMigrations(fresh);
    expect(freshResult.success).toBe(true);
    const freshSql = tableSql(fresh, 'vector_attribution');

    expect(freshSql).toBe(migratedSql);
    expect(freshSql).toBe(freshBefore); // migration 12 changed nothing on a fresh DB
    fresh.close();
  });

  /**
   * A foreign stamp in slot 12 MUTATES NOTHING — but it does not raise, either, and the
   * distinction is worth stating precisely because the first version of this test asserted the
   * refusal and failed.
   *
   * `runMigrations` selects work with `MIGRATIONS.filter(m => m.version > MAX(version))`. A
   * stamp at 12 makes `MAX = 12`, so `12 > 12` is false and this migration never enters the
   * loop.
   *
   * The precise consequence, corrected after a first attempt asserted it wrongly: CP-068's
   * `MigrationSlotConflictError` name check fires INSIDE the loop, and a migration reaches the
   * loop only when its version EXCEEDS the watermark — which guarantees no stamp exists at
   * that version. **So a pre-existing foreign stamp can never reach that branch, for any
   * migration, not merely the highest one.** The branch is a *concurrency* guard: it catches
   * another process stamping this slot, under a different manifest, between the filter and the
   * write lock (CP-068 F-11). It is not a guard against a stamp that was already there.
   *
   * Widening the filter to "stamped under a different name ⇒ pending" was considered and
   * rejected: the existing fixtures stamp historical versions under deliberately fake names
   * (`fixture-vN`), so that change would turn every fixture database into a cascade of
   * conflicts. The watermark is deliberate.
   *
   * What this leaves is a SAFE degradation rather than a refusal, and the CP's "refuses before
   * mutation" clause is satisfied in the sense that matters — there is no mutation to refuse.
   * The table is simply never created; `recordVectorAttribution` then catches the missing table
   * and leaves vectors honestly unattributed rather than crashing or inventing provenance. The
   * field test detects it immediately (§7.2c observable 1: every NEW vector must carry valid
   * attribution). Reported to the CP as a Rev-49 finding.
   */
  //
  // CP-stm-106 (§2.4.2 step 1; state-model:1460) supersedes the "skipped" half of the note above:
  // the runner now binds every required lower stamp, migration 12 included, to its number AND name
  // before the first migration transaction, so a foreign slot-12 stamp is REFUSED with a named
  // reason and nothing at all is applied — later migrations included. The load-bearing claim (no
  // mutation under slot drift) is unchanged and now holds by refusal rather than by the watermark.
  test('a foreign stamp in slot 12 mutates nothing — refused before any migration (CP-stm-106 predecessor guard)', () => {
    const { db } = makeLegacyDb(join(root, 'conflict.db'));
    db.exec(
      `INSERT INTO schema_migrations (version, name) VALUES (${CP063_MIGRATION_VERSION}, 'someone_elses_migration')`,
    );

    const result = runMigrations(db);

    // The load-bearing claim: NO mutation under slot drift. CP-106 refuses the foreign predecessor
    // by name before any migration runs, so neither slot 12 nor anything above it is applied.
    expect(result.success).toBe(false);
    expect(result.error).toContain(`CP106_PREDECESSOR_MISSING_OR_FOREIGN: expected ${CP063_MIGRATION_VERSION} '${CP063_MIGRATION_NAME}'`);
    expect(tableSql(db, 'vector_attribution')).toBeNull();
    expect(result.applied).toEqual([]);
    // …and the foreign stamp is left exactly as found, not overwritten with our name.
    expect(
      db
        .query<{ name: string }, [number]>('SELECT name FROM schema_migrations WHERE version = ?')
        .get(CP063_MIGRATION_VERSION)?.name,
    ).toBe('someone_elses_migration');

    // The degradation is safe: with the table absent, the write path records nothing and
    // does not throw, so a vector is still written and simply reads as unknown.
    expect(() => recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'scalar')).not.toThrow();

    // CONFUSABLE POSITIVE — the identical fixture WITHOUT the foreign stamp does create the
    // table. Without this, "no table" above would be equally consistent with a fixture that
    // simply never migrates anything, and the arm would prove nothing about slot drift.
    const { db: free } = makeLegacyDb(join(root, 'slot-free.db'));
    const freeResult = runMigrations(free);
    expect(freeResult.success).toBe(true);
    expect(freeResult.applied).toEqual(versionsFrom(CP063_MIGRATION_VERSION));
    expect(tableSql(free, 'vector_attribution')).not.toBeNull();

    // The typed error the concurrency path raises is exported and constructible — the guard
    // exists even though a pre-existing stamp cannot reach it (see the note above).
    expect(MigrationSlotConflictError).toBeDefined();
    expect(new MigrationSlotConflictError(CP063_MIGRATION_VERSION, CP063_MIGRATION_NAME, 'other')).toBeInstanceOf(
      Error,
    );
  });

  test('slot 12 is genuinely the next free slot and is claimed exactly once', () => {
    const manifest = getMigrationManifest();
    const versions = manifest.map((m) => m.version);

    // strictly increasing, no duplicates
    for (let i = 1; i < versions.length; i++) expect(versions[i]).toBeGreaterThan(versions[i - 1]);
    expect(new Set(versions).size).toBe(versions.length);

    const mine = manifest.filter((m) => m.version === CP063_MIGRATION_VERSION);
    expect(mine).toHaveLength(1);
    expect(mine[0].name).toBe(CP063_MIGRATION_NAME);

    // exactly one past the previous migration — the "next free slot" claim, not a guess
    const previous = versions.filter((v) => v < CP063_MIGRATION_VERSION).at(-1);
    expect(previous).toBe(CP063_MIGRATION_VERSION - 1);
    // Formerly "and it is the head". Since CP-stm-078 the next slot is 13; what remains true is
    // that whatever follows 12 starts exactly one past it.
    const next = versions.filter((v) => v > CP063_MIGRATION_VERSION).at(0);
    if (next !== undefined) expect(next).toBe(CP063_MIGRATION_VERSION + 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CP-063 pass 3 — C: the corpus is not touched', () => {
  test('vector bytes, rowids, counts and KNN are identical across the migration', () => {
    const { db, vecLoaded } = makeLegacyDb(join(root, 'corpus.db'));
    if (!vecLoaded) return db.close();

    const before = new Map<string, { hash: string; knn: string; count: number }>();
    for (const t of ATTRIBUTABLE_VEC_TABLES) {
      before.set(t, {
        hash: corpusHash(db, t),
        knn: knn(db, t, 3),
        count: db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${t}`).get()?.c ?? -1,
      });
    }

    expect(runMigrations(db).success).toBe(true);

    for (const t of ATTRIBUTABLE_VEC_TABLES) {
      const b = before.get(t)!;
      expect(db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${t}`).get()?.c).toBe(b.count);
      expect(corpusHash(db, t)).toBe(b.hash);
      expect(knn(db, t, 3)).toBe(b.knn);
    }
    db.close();
  });

  test('CONTROL — the corpus comparators can actually fail', () => {
    const { db, vecLoaded } = makeLegacyDb(join(root, 'control.db'));
    if (!vecLoaded) return db.close();
    runMigrations(db);

    const hashBefore = corpusHash(db, 'vec_state_entries');
    const knnBefore = knn(db, 'vec_state_entries', 3);

    // Mutate exactly one vector. DELETE+INSERT, not INSERT OR REPLACE: the conflict clause is
    // inert on vec0 0.1.9 and an occupied rowid aborts the statement (preflight arm V.1).
    db.prepare('DELETE FROM vec_state_entries WHERE rowid = ?').run(2);
    db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(2, vec(9999));

    expect(corpusHash(db, 'vec_state_entries')).not.toBe(hashBefore);
    expect(knn(db, 'vec_state_entries', 3)).not.toBe(knnBefore);
    db.close();
  });

  test('resetVec0Tables clears attribution — a reindex must not inherit old provenance', () => {
    const { db, vecLoaded } = makeLegacyDb(join(root, 'reset.db'));
    if (!vecLoaded) return db.close();
    runMigrations(db);

    recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'batch');
    recordVectorAttribution(db, 'vec_project_files', 1, 'webgpu/fp16', 'batch');
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(2);

    resetVec0Tables(db);

    // The vectors are gone and so is every claim about them.
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(0);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vec_state_entries').get()?.c).toBe(0);
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CP-063 pass 3 — D: the legacy ONNX vocabulary stays pinned (CP-108 adds a separate engine)', () => {
  const legacyBindings = ['cpu/q8', 'webgpu/fp16'];
  test('v2 PROFILE_BINDINGS stays the legacy subset of EXECUTION_BINDINGS', () => {
    const fromProfiles = PROFILE_BINDINGS.map((p) => `${p.executionProvider}/${p.dtype}`).sort();
    expect(fromProfiles).toEqual(legacyBindings);
    // CP-stm-122 adds the Windows Vulkan producer for non-NVIDIA cards (N+2 composer repin; the member's own runs omitted this file).
    expect([...(EXECUTION_BINDINGS as readonly string[])].sort()).toEqual([...legacyBindings, 'llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-vulkan/q8_0'].sort());
    // and it is genuinely the TABLED subset, not the whole product
    expect(isExecutionBinding('dml/fp16')).toBe(false);
    expect(isExecutionBinding('webgpu/q8')).toBe(false);
    expect(isExecutionBinding('cpu/q8')).toBe(true);
  });

  test("the historical DDL's CHECK values stay frozen to ONNX; new vectors use vector_provenance", () => {
    for (const b of legacyBindings) expect(VECTOR_ATTRIBUTION_DDL).toContain(`'${b}'`);
    expect(VECTOR_ATTRIBUTION_DDL).not.toContain('llamacpp-cuda/q8_0');
    expect(VECTOR_ATTRIBUTION_DDL).not.toContain('llamacpp-cuda-linux/q8_0');
    for (const p of EMBEDDING_PATHS) expect(VECTOR_ATTRIBUTION_DDL).toContain(`'${p}'`);
    for (const t of ATTRIBUTABLE_VEC_TABLES) expect(VECTOR_ATTRIBUTION_DDL).toContain(`'${t}'`);
    // vec_state_nodes has no producer and must be structurally excluded
    expect(VECTOR_ATTRIBUTION_DDL).not.toContain('vec_state_nodes');
  });

  test('the CHECKs refuse untabled values and accept a legal row', () => {
    const { db } = makeLegacyDb(join(root, 'checks.db'));
    runMigrations(db);
    const ins = db.prepare('INSERT INTO vector_attribution VALUES (?,?,?,?)');

    expect(() => ins.run('vec_state_entries', 1, 'webgpu/q8', 'scalar')).toThrow(); // untabled binding
    expect(() => ins.run('vec_state_entries', 2, 'cpu/q8', 'streamed')).toThrow(); // unknown path
    expect(() => ins.run('vec_state_nodes', 3, 'cpu/q8', 'scalar')).toThrow(); // excluded table

    // CONFUSABLE POSITIVE — a legal row on the same statement is accepted.
    ins.run('vec_state_entries', 4, 'webgpu/fp16', 'batch');
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(1);
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CP-063 pass 3 — E: the row helpers', () => {
  test('a null binding records NOTHING — unknown is absence, never a placeholder', () => {
    const { db } = makeLegacyDb(join(root, 'nullbind.db'));
    runMigrations(db);

    recordVectorAttribution(db, 'vec_state_entries', 1, null, 'scalar');
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(0);

    // CONFUSABLE POSITIVE — the same call WITH a binding does write.
    recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'scalar');
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(1);
    db.close();
  });

  test('a re-used rowid is RE-STAMPED, never left inheriting the previous claim', () => {
    const { db } = makeLegacyDb(join(root, 'restamp.db'));
    runMigrations(db);

    recordVectorAttribution(db, 'vec_state_entries', 5, 'cpu/q8', 'batch');
    recordVectorAttribution(db, 'vec_state_entries', 5, 'webgpu/fp16', 'scalar');

    const row = db
      .query<{ b: string; p: string }, [number]>(
        `SELECT execution_binding AS b, embedding_path AS p FROM vector_attribution
         WHERE vec_table='vec_state_entries' AND vec_rowid = ?`,
      )
      .get(5);
    expect(row).toEqual({ b: 'webgpu/fp16', p: 'scalar' });
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(1);
    db.close();
  });

  test('delete removes the claim; the reader join hides an orphan either way', () => {
    const { db, vecLoaded } = makeLegacyDb(join(root, 'del.db'));
    if (!vecLoaded) return db.close();
    runMigrations(db);

    recordVectorAttribution(db, 'vec_state_entries', 3, 'cpu/q8', 'scalar');
    expect(attributionOf(db, 'vec_state_entries', 3).b).toBe('cpu/q8');

    deleteVectorAttribution(db, 'vec_state_entries', 3);
    expect(attributionOf(db, 'vec_state_entries', 3)).toEqual({ b: null, p: null });

    // An orphan (vector gone, row left) is unreadable through the join — the property that
    // makes the sidecar's one structural weakness safe.
    recordVectorAttribution(db, 'vec_state_entries', 4, 'cpu/q8', 'scalar');
    db.prepare('DELETE FROM vec_state_entries WHERE rowid = ?').run(4);
    const viaJoin = db
      .query<{ c: number }, []>(
        `SELECT COUNT(*) AS c FROM vec_state_entries v
         JOIN vector_attribution a ON a.vec_table='vec_state_entries' AND a.vec_rowid = v.rowid
         WHERE a.vec_rowid = 4`,
      )
      .get()?.c;
    const raw = db
      .query<{ c: number }, []>(
        `SELECT COUNT(*) AS c FROM vector_attribution WHERE vec_table='vec_state_entries' AND vec_rowid = 4`,
      )
      .get()?.c;
    expect(viaJoin).toBe(0);
    expect(raw).toBe(1);
    db.close();
  });

  test('neither helper throws when the table is absent — the vector always outranks its label', () => {
    const { db } = makeLegacyDb(join(root, 'nothrow.db')); // deliberately NOT migrated
    expect(tableSql(db, 'vector_attribution')).toBeNull();

    expect(() => recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'scalar')).not.toThrow();
    expect(() => deleteVectorAttribution(db, 'vec_state_entries', 1)).not.toThrow();

    // CONFUSABLE POSITIVE — the same calls DO write once the table exists, so the silence
    // above is the non-throwing contract and not a no-op helper.
    runMigrations(db);
    recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'scalar');
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c).toBe(1);
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('CP-063 pass 3 — F: backup and exact-snapshot round trips', () => {
  test('the exact-snapshot inventory carries the new table with NO source change', () => {
    const path = join(root, 'snapshot.db');
    const { db } = makeLegacyDb(path);
    runMigrations(db);
    recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'scalar');
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-cp063')");
    db.close();

    const inspection = inspectExistingDatabaseForExactSnapshot({ path, kind: 'project' });
    const names = inspection.schemaInventory.map((e) => e.name);
    expect(names).toContain('vector_attribution');
    expect(inspection.rowCounts.vector_attribution).toBe(1);
    expect(inspection.integrityCheck).toEqual(['ok']);
  });

  test('the backup copy carries NO attribution — a restore re-embeds and would inherit lies', async () => {
    const path = join(root, 'backup-src.db');
    const { db, vecLoaded } = makeLegacyDb(path);
    runMigrations(db);
    recordVectorAttribution(db, 'vec_state_entries', 1, 'cpu/q8', 'scalar');
    recordVectorAttribution(db, 'vec_project_files', 2, 'webgpu/fp16', 'batch');
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('backup_change_counter', '5')");

    const sourceCount = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution').get()?.c;
    expect(sourceCount).toBe(2); // confusable positive: the rows really are there to begin with

    const config = { ...getDefaultBackupConfig(), enabled: true };
    const result = await performBackup(db, 1, config, root, vecLoaded, true);
    db.close();

    expect(result).not.toBeNull();
    const backupPath = result!.path.endsWith('.br') ? null : result!.path;
    if (backupPath === null) return; // compressed backup — decompression is CP-027's own suite

    const backupDb = track(new Database(backupPath, { readonly: true }));
    const backupCount = backupDb
      .query<{ c: number }, []>('SELECT COUNT(*) AS c FROM vector_attribution')
      .get()?.c;
    expect(backupCount).toBe(0);
    backupDb.close();
  });
});
