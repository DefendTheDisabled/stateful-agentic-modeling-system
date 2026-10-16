/** CP-stm-081 Phase 4 — the search-only phase boost matches literal request-filter semantics.
 * Author: Partner-GPT 2026-10-12T17:38-05:00
 * Edited by: Partner-GPT 2026-10-12T19:12-05:00 — approved SQL/helper disclosure parity and null/blank phase fixtures.
 * Edited by: Assistant-Sonnet 2026-10-13T04:29-05:00 — two behavioral negatives (section infix, case-sensitive section equality), each checked in the CTE factor and the search breakdown.
 * Raw tag values deliberately model corrupt/legacy rows; no history is invented.
 */
import { describe, expect, test } from 'bun:test';
import { buildSearchCTE } from '../../src/scoring/cte.js';
import { hybridSearch } from '../../src/read/search.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import type { CTEParams } from '../../src/types.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

type Fixture = { id: string; section: string | null; tags: string | null; boost: number };
type Score = { entry_id: string; importance_score: number; current_retrieval_strength: number };
const binds = {
  $current_session_index: 25, $current_phase: null as string | null,
  $utility_decay_rate: 0.04, $stability_decay_rate: 0.02,
  $utility_prior_strength: 2.0, $utility_prior_mean: 0.30,
};

/** One execution supplies both the score and its RS input, avoiding clock-drift comparisons. */
function check(phase: string | null, fixtures: Fixture[]): void {
  const { db } = createTestDb();
  try {
    for (const f of fixtures) db.query(`INSERT INTO state_entries
      (entry_id,type,content,section,tags,actor_type,storage_strength,times_derived,
       twu,twem,created_session_index,last_useful_accessed_session_index)
      VALUES (?,'observation','phase fixture',?,?,'agent',5.0,5,0.0,0.0,25,25)`)
      .run(f.id, f.section, f.tags);
    const rows = db.query<Score, [typeof binds]>(buildSearchCTE({} as CTEParams))
      .all({ ...binds, $current_phase: phase });
    expect(rows.length).toBe(fixtures.length);
    for (const f of fixtures) {
      const row = rows.find(r => r.entry_id === f.id)!;
      // These rows have no utility evidence, saturated storage and derivation values.
      // This is the CTE's actual raw base, before its phase multiplier.
      const neutral = 0.40 * row.current_retrieval_strength + 0.20 + 0.25 * 0.30 + 0.15;
      // Division can add one ULP (observed 1.3000000000000003); this check distinguishes
      // the two factors 1.0/1.3, not a ranking-score preservation comparison.
      expect(row.importance_score / neutral).toBeCloseTo(f.boost, 13);
    }
  } finally { cleanupDb(db); }
}

/**
 * The production search's own `phase_boost` (the TypeScript mirror of the SQL factor) for one entry per fixture.
 * Every fixture has `tags: []`, so no tag can earn a boost: the section alone decides. Reports the boost the
 * search itself computes for each, not a restatement of the rule.
 */
async function checkTs(phase: string, fixtures: Array<{ id: string; section: string; boost: number }>): Promise<void> {
  const { db } = createTestDb(); seedProjectMeta(db);
  try {
    for (const f of fixtures) db.query(`INSERT INTO state_entries(entry_id,type,content,section,tags,actor_type)
      VALUES (?,'observation','nebula guard',?,'[]','agent')`).run(f.id, f.section);
    const out = await hybridSearch(db, { query: 'nebula', include_scoring: true }, null,
      { session_index: 25, current_phase: phase, project_id: 'test-project', project_uuid: 'test-project' }, false);
    expect(out.results.length).toBe(fixtures.length);
    for (const f of fixtures) {
      const row = out.results.find(r => r.entry_id === f.id);
      expect({ id: f.id, boost: row?.scoring_breakdown?.phase_boost }).toEqual({ id: f.id, boost: f.boost });
    }
  } finally { cleanupDb(db); }
}

describe('CP081 search phase guard', () => {
  test('malformed tags never throw, including when the section itself earns the boost', () => {
    check('phase', [
      { id: 'bad:1', section: 'other', tags: '[broken', boost: 1 },
      { id: 'bad:2', section: 'phase', tags: '{broken', boost: 1.3 },
      { id: 'bad:3', section: 'phase/child', tags: '', boost: 1.3 },
      { id: 'bad:4', section: null, tags: null, boost: 1 },
    ]);
  });

  test('percent in current_phase is a literal character, not a LIKE wildcard', () => {
    check('phase%1', [
      { id: 'percent:1', section: 'phase%1/child', tags: '[]', boost: 1.3 },
      { id: 'percent:2', section: 'phaseX1/child', tags: '[]', boost: 1 },
      { id: 'percent:3', section: 'phase%1', tags: '[]', boost: 1.3 },
    ]);
  });

  test('underscore in current_phase is literal; equality and slash descendants still match', () => {
    check('phase_1', [
      { id: 'underscore:1', section: 'phase_1/child', tags: '[]', boost: 1.3 },
      { id: 'underscore:2', section: 'phaseX1/child', tags: '[]', boost: 1 },
      { id: 'underscore:3', section: 'phase_1', tags: '[]', boost: 1.3 },
      { id: 'underscore:4', section: 'phase_10/child', tags: '[]', boost: 1 },
    ]);
  });

  test('tag equality and section-prefix comparisons are case-sensitive, like request filters', () => {
    check('Phase', [
      { id: 'case:1', section: 'Phase/child', tags: '[]', boost: 1.3 },
      { id: 'case:2', section: 'phase/child', tags: '[]', boost: 1 },
      { id: 'case:3', section: 'other', tags: '["Phase"]', boost: 1.3 },
      { id: 'case:4', section: 'other', tags: '["phase"]', boost: 1 },
      { id: 'case:5', section: 'other', tags: '["Phase/child"]', boost: 1 },
    ]);
  });

  test('a phase name inside a section path, not at its start, earns no boost: "x/phase/y" for phase "phase", in the CTE factor and in the search breakdown', async () => {
    const fixtures = [
      { id: 'infix:1', section: 'x/phase/y', boost: 1 },   // the negative under test: the phase and a slash occur, but not at the start
      { id: 'infix:2', section: 'xphase/y', boost: 1 },     // the same, without a separating slash before it
      { id: 'infix:3', section: 'phase', boost: 1.3 },      // controls: exact section equality earns it ...
      { id: 'infix:4', section: 'phase/y', boost: 1.3 },    // ... and so does a slash descendant
    ];
    check('phase', fixtures.map(f => ({ id: f.id, section: f.section, tags: '[]', boost: f.boost })));
    await checkTs('phase', fixtures);
  });

  test('section equality is case-sensitive: sections "Phase" and "PHASE" earn no boost for phase "phase", in the CTE factor and in the search breakdown', async () => {
    const fixtures = [
      { id: 'caseeq:1', section: 'Phase', boost: 1 },      // the negative under test
      { id: 'caseeq:2', section: 'PHASE', boost: 1 },
      { id: 'caseeq:3', section: 'phase', boost: 1.3 },     // control: the same letters in the same case earn it
    ];
    check('phase', fixtures.map(f => ({ id: f.id, section: f.section, tags: '[]', boost: f.boost })));
    await checkTs('phase', fixtures);
  });

  test('only strict JSON arrays of text tags participate, matching the request tag filter', () => {
    check('phase', [
      { id: 'json:1', section: 'other', tags: '["phase"]', boost: 1.3 },
      { id: 'json:2', section: 'other', tags: '"phase"', boost: 1 },
      { id: 'json:3', section: 'other', tags: '{"key":"phase"}', boost: 1 },
      { id: 'json:4', section: 'other', tags: "['phase']", boost: 1 },
      { id: 'json:5', section: 'other', tags: '[null,true,{"phase":1}]', boost: 1 },
    ]);
    check('7', [{ id: 'numeric:1', section: 'other', tags: '[7]', boost: 1 }]);
  });

  test('null, empty and whitespace-only phases apply no multiplier; nonblank phases stay literal', () => {
    check(null, [
      { id: 'null:1', section: 'phase', tags: '["phase"]', boost: 1 },
      { id: 'null:2', section: 'phase/child', tags: '[broken', boost: 1 },
      { id: 'null:3', section: null, tags: null, boost: 1 },
    ]);
    // The Unicode set is ECMAScript String.trim's set; SQLite's default trim removes
    // only U+0020, so a default trim guard would fail the tab/Unicode cases here.
    for (const phase of ['', ' ', '\t\n\v\f\r ', '\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff']) {
      expect(phase.trim()).toBe('');
      check(phase, [
        { id: 'blank:1', section: phase, tags: JSON.stringify([phase]), boost: 1 },
        { id: 'blank:2', section: phase + '/child', tags: '[broken', boost: 1 },
      ]);
    }
    for (const phase of [' phase ', '\u200b']) {
      expect(phase.trim()).not.toBe(''); // zero-width space is not ECMAScript whitespace
      check(phase, [
        { id: 'literal:1', section: phase + '/child', tags: '[broken', boost: 1.3 },
        { id: 'literal:2', section: 'other', tags: JSON.stringify([phase]), boost: 1.3 },
        { id: 'literal:3', section: 'phase/child', tags: '["phase"]', boost: 1 },
      ]);
    }
  });

  test('the production hybridSearch path reports the SQL multiplier with malformed tags and null or blank phases', async () => {
    const { db } = createTestDb(); seedProjectMeta(db);
    try {
      db.query(`INSERT INTO state_entries(entry_id,type,content,section,tags,actor_type)
        VALUES ('local:1','observation','nebula guard','phase/child','[broken','agent')`).run();
      const out = await hybridSearch(db, { query: 'nebula', include_scoring: true }, null,
        { session_index: 25, current_phase: 'phase', project_id: 'test-project', project_uuid: 'test-project' }, false);
      expect(out.results.map(r => r.entry_id)).toEqual(['local:1']);
      expect(out.results[0].scoring_breakdown?.phase_boost).toBe(1.3);
      for (const phase of [null, '', '\t\r\n ', '\u00a0\ufeff']) {
        // Make the section an exact would-be match (and a slash descendant when nonnull),
        // so these are discriminating no-phase fixtures rather than unrelated rows.
        db.query('UPDATE state_entries SET section = ? WHERE entry_id = ?')
          .run(phase === null ? 'phase/child' : phase + '/child', 'local:1');
        const blank = await hybridSearch(db, { query: 'nebula', include_scoring: true }, null,
          { session_index: 25, current_phase: phase, project_id: 'test-project', project_uuid: 'test-project' }, false);
        expect(blank.results.map(r => r.entry_id)).toEqual(['local:1']);
        expect(blank.results[0].scoring_breakdown?.phase_boost).toBe(1);
      }
    } finally { cleanupDb(db); }
  });
});
