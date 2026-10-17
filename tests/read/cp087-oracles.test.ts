/**
 * CP-stm-087 independent oracles (gate (g) S1). Adapted from the gate-(g) audit oracles written by Associate-GPT
 * (ses_eb8a43593ffeGP9WoT2QXcvQ3y, `cp087-audit-oracles.original.ts`). They do NOT compare two paths that share the same
 * scorer or population selector: each states the expected value independently, so a common wrong formula, a wrong IDF
 * population or a missing marker field fails here even when indexed and uncached coverage still agree.
 *   - numeric: alpha 0.5, cosine transform clip((c-0.4)/0.4), preference product to the power 0.5;
 *   - every lexical field (title, content, section, tags, triggers), each from a CLEAN row, including NULL transitions;
 *   - IDF population P: current rows, independent of request filters; dirty P-only and retired R-only exact;
 *   - the main search path counts P before request filters;
 *   - migration 15 belongs to the b2c family only.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T20:45-05:00
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { initializeProjectDatabase, getMigrationManifest } from '../../src/core/migrations.js';
import { coverageStoreCondition } from '../../src/core/search-coverage-schema.js';
import { drainCoverageBatch } from '../../src/write/search-coverage-maintenance.js';
import { indexedCoverage, uncachedCoverage } from '../../src/read/search-coverage-postings.js';
import { B2C_PROFILE, scoreExperiment } from '../../src/read/search-experiment.js';
import { hybridSearch, type SearchCallObservation, type SearchTrace } from '../../src/read/search.js';
import { SEARCH_RANKING_FAMILY } from '../../src/constants.js';

const P = 'c0870000-0000-4000-8000-000000000001';
function world(): Database {
  const db = new Database(':memory:');
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  const ins = db.prepare(`INSERT INTO state_entries(entry_id, type, title, content, section, tags, triggers, actor_type)
    VALUES (?, 'observation', ?, ?, ?, ?, ?, 'agent')`);
  ins.run(`${P}:1`, 'alpha', 'alpha beta', 'gamma', '["delta"]', '["epsilon"]');
  ins.run(`${P}:2`, 'theta', 'beta', 'section', null, null);
  ins.run(`${P}:3`, 'retired', 'alpha zeta', 'old', null, null);
  db.exec("UPDATE state_entries SET invalid_at = '2026-01-01' WHERE id = 3");
  drainCoverageBatch(db, 100);
  return db;
}

describe('CP-087 independent oracles', () => {
  test('numeric: final = (0.5*clip((cos-0.4)/0.4) + 0.5*coverage) * sqrt(type boost * confidence * status), for boundary cosines', () => {
    for (const cosine of [-0.2, 0.4, 0.6, 0.8, 1.1, null]) {
      const actual = scoreExperiment(B2C_PROFILE, { wordRank: 1, vecRank: 2, rawBm25: -2, cosine, coverage: 0.25 },
        { typeBoost: 1.2, negativeFeedbackCount: 0, effectiveConfidence: 0.8, statusMultiplier: 0.6 });
      const similarity = cosine === null ? 0 : Math.min(1, Math.max(0, (cosine - 0.4) / 0.4));
      expect(actual.final).toBe((0.5 * similarity + 0.5 * 0.25) * Math.sqrt(1.2 * 0.8 * 0.6));
    }
  });

  test('every lexical field, each changed from a clean row (and to NULL), is marked, and hybrid equals fresh coverage', () => {
    const db = world();
    try {
      for (const field of ['title', 'content', 'section', 'tags', 'triggers']) {
        for (const value of ['novel zeta', null]) {
          if (field === 'content' && value === null) continue; // content is NOT NULL
          expect(coverageStoreCondition(db, true)).toEqual({ state: 'usable', pending: 0 });
          db.query(`UPDATE state_entries SET ${field} = ? WHERE id = 1`).run(value);
          expect({ field, value, marked: db.query('SELECT entry_rowid FROM search_cov_dirty WHERE entry_rowid = 1').get() !== null })
            .toEqual({ field, value, marked: true });
          const fresh = uncachedCoverage(db, 'alpha zeta novel beta', [1, 2], [1, 2, 3]);
          const hybrid = indexedCoverage(db, 'alpha zeta novel beta', [1, 2], [1, 2, 3]);
          expect([...hybrid.coverage]).toEqual([...fresh.coverage]);
          drainCoverageBatch(db, 100);
        }
      }
      // From NULL back to a value is a change too (NULL-safe comparison).
      db.query("UPDATE state_entries SET tags = '[\"omega\"]' WHERE id = 1").run();
      expect(db.query('SELECT entry_rowid FROM search_cov_dirty WHERE entry_rowid = 1').get()).not.toBeNull();
    } finally { db.close(); }
  });

  test('IDF population: current rows only, independent of the request; dirty P-only and retired R-only rows are exact', () => {
    const db = world();
    try {
      // Only row 1 is in both; row 2 is P-only (changes DF, not results); row 3 is retired, R-only.
      db.exec("UPDATE state_entries SET content = 'alpha beta' WHERE id = 2; UPDATE state_entries SET content = 'beta' WHERE id = 3");
      const result = indexedCoverage(db, 'alpha beta', [1, 2], [1, 3]);
      const w = Math.log(1 + (2 - 2 + 0.5) / (2 + 0.5)); // N = 2, df = 2 for both terms
      expect(result.idfPopulation).toBe(2);
      expect(result.coverage.get(1)).toBe(1);
      expect(result.coverage.get(3)).toBe(w / (w + w));
      expect(result.tokenizedRows).toBe(2);
    } finally { db.close(); }
  });

  test('the main search path counts the IDF population before request filters (type=decision still sees both current rows)', async () => {
    const db = world();
    try {
      db.exec("UPDATE state_entries SET type = 'decision' WHERE id = 1");
      let population: number | null = null;
      const observation = {} as SearchCallObservation;
      const out = await hybridSearch(db, { query: 'alpha beta', type: 'decision' }, null,
        { session_index: 1, current_phase: null, project_id: 'oracle' }, false, null, undefined, undefined,
        { trace: (t: SearchTrace) => { population = t.gathering?.idf_population ?? null; } }, observation);
      expect(observation.targets[0]!.observation).toMatchObject({ family: 'b2c', fallback: null });
      expect(out.results.length).toBe(1);
      expect(Number(population)).toBe(2);
    } finally { db.close(); }
  });

  test('IDF population without request filters, with and without archive inclusion: the current rows only (2, never the retired 3rd)', async () => {
    const db = world();
    try {
      for (const input of [{ query: 'alpha beta' }, { query: 'alpha beta', include_archived: true }]) {
        let population = null as number | null;
        await hybridSearch(db, input, null, { session_index: 1, current_phase: null, project_id: 'oracle' }, false, null, undefined, undefined,
          { trace: (t: SearchTrace) => { population = t.gathering?.idf_population ?? null; } }, {} as SearchCallObservation);
        expect({ input, population }).toEqual({ input, population: 2 });
      }
    } finally { db.close(); }
  });

  test('an ordinary search (no trace) returns exactly what the traced search returns (trace-only work is skipped, not changed)', async () => {
    const db = world();
    try {
      db.exec("UPDATE state_entries SET content = 'alpha beta gamma' WHERE id = 2; UPDATE state_entries SET type = 'decision' WHERE id = 1");
      const ctx = { session_index: 1, current_phase: null, project_id: 'oracle' };
      for (const input of [{ query: 'alpha beta' }, { query: 'beta', type: 'decision' as const }, { query: 'alpha zeta', include_archived: true },
        { query: 'gamma epsilon', max_results: 1 }, { query: 'nothing matches here' }]) {
        const plain = await hybridSearch(db, structuredClone(input), null, ctx, false, null);
        const traced = await hybridSearch(db, structuredClone(input), null, ctx, false, null, undefined, undefined, { trace: () => {} });
        expect(JSON.stringify(plain)).toBe(JSON.stringify(traced));
      }
    } finally { db.close(); }
  });

  test('migration 15 is in the manifest exactly when the compiled family is b2c', () => {
    expect(getMigrationManifest().some(m => m.version === 15)).toBe(SEARCH_RANKING_FAMILY === 'b2c');
  });
});
