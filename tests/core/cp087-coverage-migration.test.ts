/**
 * CP-stm-087 BD2 / gate (f): migrations 14 and 15 on a pre-CP-087 database. A v15 install that cannot complete rolls back
 * as a whole (no stamp, no hooks, no partial stores, source data and v14 untouched) and re-entry after the conflict is
 * removed applies it, marking every row pending; a stamped-but-damaged store is never reinstalled by startup migration.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T19:25-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { coverageStoreCondition, uninstallSearchCoverage } from '../../src/core/search-coverage-schema.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* supervisor cleanup */ } }
});

/** A database exactly as the 4873 build leaves it: migrations through 13, rows written. */
function preCp087(): Database {
  const dir = createIsolatedTestDir('cp087-mig');
  dirs.push(dir);
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  const ins = db.prepare(`INSERT INTO state_entries (entry_id, type, title, content, section, actor_type, confidence, epistemic_status, injection_priority,
    storage_strength, retrieval_strength, access_count, access_utility_sum, negative_feedback_count, created_at, modified_at)
    VALUES (?, 'observation', 't', ?, 's', 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 1, 1, 0, 0, 0, datetime('now'), datetime('now'))`);
  db.exec('BEGIN');
  uninstallSearchCoverage(db);
  db.exec('DROP TABLE search_cov_state; DROP VIEW search_fetch_routes; DROP TABLE search_observations; DROP TABLE search_observation_meta');
  db.exec('DELETE FROM schema_migrations WHERE version >= 14');
  db.exec('COMMIT');
  for (let i = 1; i <= 4; i++) ins.run(`c0870000-0000-4000-8000-0000000000d1:${i}`, `row ${i} words`);
  return db;
}
const stamps = (db: Database) => db.query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version').all().map(r => r.version);
const covObjects = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'search_cov%' ORDER BY name").all().map(r => r.name);

describe('CP-087 migrations 14/15 on a pre-CP-087 database', () => {
  test('a v15 install that cannot complete rolls back whole; re-entry after the conflict applies it with every row pending', () => {
    const db = preCp087();
    db.exec('CREATE VIEW search_cov_posting AS SELECT 1 AS term_id, 1 AS entry_rowid'); // a foreign object in the way
    const before = db.query<{ c: string }, []>("SELECT group_concat(entry_id || content, '|') AS c FROM state_entries").get()!.c;
    const failed = runMigrations(db);
    expect(failed.success).toBe(false);
    expect(stamps(db).at(-1)).toBe(14); // v14 (observations) committed in its own transaction; v15 did not
    expect(covObjects(db)).toEqual(['search_cov_posting']); // only the foreign view: no partial store, no hook
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'search_cov%'").get()!.n).toBe(0);
    expect(db.query<{ c: string }, []>("SELECT group_concat(entry_id || content, '|') AS c FROM state_entries").get()!.c).toBe(before);
    db.exec('DROP VIEW search_cov_posting');
    const again = runMigrations(db);
    expect(again.success).toBe(true);
    expect(stamps(db).filter(v => v >= 14)).toEqual([14, 15, 16, 17, 18, 19, 20, 21, 22, 23]); // CP113's additive file observations follow genuine CP111 19; CP108's 21 follows 20; CP-stm-126's 22 follows 21; CP-stm-128's 23 follows 22.
    expect(coverageStoreCondition(db, true)).toEqual({ state: 'usable', pending: 4 });
  });

  test('startup migration never reinstalls a stamped store that was damaged; the guard reports needs-build', () => {
    const db = preCp087();
    expect(runMigrations(db).success).toBe(true);
    db.exec('DROP TABLE search_cov_term');
    expect(runMigrations(db).success).toBe(true); // nothing pending: no silent repair
    expect(covObjects(db)).not.toContain('search_cov_term');
    expect(coverageStoreCondition(db)).toEqual({ state: 'needs_build', reason: 'table search_cov_term missing' });
  });
});
