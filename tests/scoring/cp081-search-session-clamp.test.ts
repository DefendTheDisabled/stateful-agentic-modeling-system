/** CP-stm-081 Stage 2 F: the search CTE clamps its full session-index distance at zero, so retrieval strength cannot exceed 1.
 * Author: Assistant-Sonnet 2026-10-13T16:51-05:00
 * Edited by: Partner-GPT 2026-10-13T18:06-05:00 — clarify that an above-counter index can, rather than must, make the full distance negative.
 * A session index above the current counter can make the full distance negative and EXP(-distance / stability) larger than 1. Rows are written
 * directly (the phase-fixture standard), so no history is invented; the indexes model data written under a larger counter.
 * The unclamped control is the generated search SQL with the two clamp insertions removed (exact-once); it is not a build-wide preservation claim.
 */
import { describe, expect, test } from 'bun:test';
import { buildInjectionCTE, buildScoringCTE, buildSearchCTE } from '../../src/scoring/cte.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import type { CTEParams } from '../../src/types.js';

const COUNTER = 25;
const binds = {
  $current_session_index: COUNTER, $current_phase: null as string | null,
  $utility_decay_rate: 0.04, $stability_decay_rate: 0.02,
  $utility_prior_strength: 2.0, $utility_prior_mean: 0.30,
};
/** twem = 0, so stability = MAX(3.0, MIN(100.0, LN(0 + 1) * 8 * ...)) = 3.0 for every fixture row. */
const STABILITY = 3.0;
/** Raw base score of a fixture row at retrieval strength 1: 0.40 * RS + 0.20 (saturated storage) + 0.25 * 0.30 (prior mean, no evidence) + 0.15 (derivation). */
const scoreAtStrength = (rs: number) => 0.40 * rs + 0.20 + 0.25 * 0.30 + 0.15;

const CLAMP_OPEN = '-(MAX(0.0, CASE', PLAIN_OPEN = '-(CASE';
const CLAMP_CLOSE = 'END))\n      / sb.stability', PLAIN_CLOSE = 'END)\n      / sb.stability';
const count = (text: string, needle: string) => text.split(needle).length - 1;

type Variant = 'patched' | 'control';
type Row = { variant: Variant; entry_id: string; current_retrieval_strength: number | null; importance_score: number | null } & Record<string, unknown>;
/** One hour ago as a valid UTC timestamp: strictly in the past, so the calendar term of every fixture is positive and never exactly zero. */
const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
/** created / useful are session indexes (null = absent); createdAt / usefulAt are SQLite timestamps (default: one hour ago / absent). */
type Fixture = { id: string; created: number | null; useful: number | null; createdAt?: string; usefulAt?: string };

/** The generated search SQL without the two clamp insertions. Fails loudly if either anchor is missing or repeated. */
function withoutClamp(sql: string): string {
  expect(count(sql, CLAMP_OPEN)).toBe(1);
  expect(count(sql, CLAMP_CLOSE)).toBe(1);
  return sql.replace(CLAMP_OPEN, PLAIN_OPEN).replace(CLAMP_CLOSE, PLAIN_CLOSE);
}

/**
 * Both variants must see the same instant. SQLite fixes 'now' per sqlite3_step call, not per statement, so two subqueries of one UNION ALL can
 * be evaluated a millisecond apart (a flaky ~2e-10 difference was observed). Every julianday('now') of the SQL under test is therefore replaced by the
 * bound parameter $now_jd, identically in both variants; nothing else of the SQL changes.
 */
const NOW = "julianday('now')";
function pinClock(sql: string): string {
  expect(count(sql, NOW)).toBeGreaterThan(0);
  const pinned = sql.split(NOW).join('$now_jd');
  expect(pinned).not.toContain("'now'"); // no unpinned clock read remains
  return pinned;
}

/** Runs the patched search SQL and its unclamped control in ONE statement with ONE bound clock; returns that clock (a Julian day) too. */
function runBoth(fixtures: Fixture[]): { patched: Map<string, Row>; control: Map<string, Row>; jd: number } {
  const { db } = createTestDb();
  try {
    for (const f of fixtures) {
      db.query(`INSERT INTO state_entries
        (entry_id,type,content,actor_type,storage_strength,times_derived,twu,twem,
         created_session_index,last_useful_accessed_session_index,created_at,last_useful_accessed_at)
        VALUES (?,'observation','clamp fixture','agent',5.0,5,0.0,0.0,?,?,?,?)`)
        .run(f.id, f.created, f.useful, f.createdAt ?? HOUR_AGO, f.usefulAt ?? null);
    }
    const jd = db.query<{ jd: number }, []>("SELECT julianday('now') AS jd").get()!.jd;
    const patchedSql = buildSearchCTE({} as CTEParams);
    const sql = `SELECT 'patched' AS variant, * FROM (\n${pinClock(patchedSql)}\n)\nUNION ALL\nSELECT 'control' AS variant, * FROM (\n${pinClock(withoutClamp(patchedSql))}\n)`;
    const rows = db.query<Row, [typeof binds & { $now_jd: number }]>(sql).all({ ...binds, $now_jd: jd });
    expect(rows.length).toBe(2 * fixtures.length);
    const patched = new Map<string, Row>(), control = new Map<string, Row>();
    for (const r of rows) (r.variant === 'patched' ? patched : control).set(r.entry_id, r);
    // A malformed timestamp would make the strength NULL in both variants and turn every later comparison vacuous.
    for (const r of rows) expect(typeof r.current_retrieval_strength).toBe('number');
    return { patched, control, jd };
  } finally { cleanupDb(db); }
}

const rowOf = (m: Map<string, Row>, id: string): Row => { const r = m.get(id); if (!r) throw new Error(`missing fixture row ${id}`); return r; };
const rs = (m: Map<string, Row>, id: string): number => rowOf(m, id).current_retrieval_strength as number;
const score = (m: Map<string, Row>, id: string): number => rowOf(m, id).importance_score as number;

describe('CP081 search session-distance clamp (F)', () => {
  test('the clamp appears once in the search SQL (also in its replay form) and never in the Mode 1 builders', () => {
    const sql = buildSearchCTE({} as CTEParams);
    expect(count(sql, 'MAX(0.0, CASE')).toBe(1);
    expect(withoutClamp(sql)).not.toBe(sql); // positive control: the control differs from the patched SQL
    const replay = buildSearchCTE({} as CTEParams, 'se.created_at <= $search_as_of AND (se.invalid_at IS NULL OR se.invalid_at > $search_as_of)', '(SELECT * FROM state_entries)');
    expect(count(replay, 'MAX(0.0, CASE')).toBe(1);
    expect(count(buildScoringCTE({} as CTEParams), 'MAX(0.0, CASE')).toBe(0);
    expect(count(buildInjectionCTE({} as CTEParams), 'MAX(0.0, CASE')).toBe(0);
  });

  test('a created index above the counter (no useful index) scores as distance zero: strength exactly 1, while the unclamped control exceeds 1', () => {
    const { patched, control } = runBoth([
      { id: 'future-created:1', created: COUNTER + 3, useful: null },
      { id: 'future-created:2', created: COUNTER + 75, useful: null }, // far above the counter
    ]);
    for (const id of ['future-created:1', 'future-created:2']) {
      expect(rs(patched, id)).toBe(1);
      expect(score(patched, id)).toBeCloseTo(scoreAtStrength(1), 12);
      expect(rs(control, id)).toBeGreaterThan(1); // the defect is visible to this instrument
      expect(score(control, id)).toBeGreaterThan(score(patched, id));
    }
  });

  test('a useful index above the counter scores as distance zero too (the useful branch is chosen first)', () => {
    const { patched, control } = runBoth([{ id: 'future-useful:1', created: 10, useful: COUNTER + 4 }]);
    expect(rs(patched, 'future-useful:1')).toBe(1);
    expect(score(patched, 'future-useful:1')).toBeCloseTo(scoreAtStrength(1), 12);
    expect(rs(control, 'future-useful:1')).toBeGreaterThan(1);
  });

  test('non-negative distances are bit-identical to the unclamped control across the index, useful and calendar branches', () => {
    // calendar fallback: no session index at all, created 3 days 10 hours ago (a valid UTC timestamp built independently in JavaScript)
    const calendarAt = new Date(Date.now() - (3 * 24 + 10) * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
    const normal: Fixture[] = [
      { id: 'normal:created-5', created: COUNTER - 5, useful: null },
      { id: 'normal:created-0', created: COUNTER, useful: null },
      { id: 'normal:useful-3', created: 10, useful: COUNTER - 3 },
      { id: 'normal:useful-0', created: COUNTER, useful: COUNTER },
      { id: 'normal:calendar', created: null, useful: null, createdAt: calendarAt },
    ];
    const withNegative: Fixture[] = [...normal, { id: 'future-created:x', created: COUNTER + 2, useful: null }];

    const { patched, control } = runBoth(withNegative);
    for (const f of normal) expect(rowOf(patched, f.id)).toEqual({ ...rowOf(control, f.id), variant: 'patched' });
    const differing = withNegative.filter(f => JSON.stringify({ ...rowOf(patched, f.id), variant: '' }) !== JSON.stringify({ ...rowOf(control, f.id), variant: '' })).map(f => f.id);
    expect(differing).toEqual(['future-created:x']); // the clamp changes only the negative-distance row
    for (const f of normal) expect(rs(patched, f.id)).toBeLessThan(1); // fixture self-check: these rows really decay
  });

  test('a created index above the counter beside a normal useful index changes nothing: the useful branch is the chosen one', () => {
    const { patched, control } = runBoth([{ id: 'mixed:1', created: COUNTER + 5, useful: COUNTER - 4 }]);
    expect(rowOf(patched, 'mixed:1')).toEqual({ ...rowOf(control, 'mixed:1'), variant: 'patched' });
    expect(rs(patched, 'mixed:1')).toBeLessThan(1);
  });

  test('the clamp acts on the FULL distance: an index above the counter offset by calendar age stays unclamped', () => {
    const { patched, control, jd } = runBoth([
      { id: 'offset-created:1', created: COUNTER + 1, useful: null, createdAt: '2001-01-01 00:00:00' },
      { id: 'offset-useful:1', created: 10, useful: COUNTER + 1, usefulAt: '2001-01-01 00:00:00' },
    ]);
    const days = jd - 2451910.5; // Julian day number of 2001-01-01 00:00:00 UTC (J2000.0 = 2451545.0 at 2000-01-01 12:00, plus 366.5 days)
    const full = -1 + 0.3 * Math.log(1 + days); // positive: the calendar term outweighs the one-session index excess
    const indexOnly = 0 + 0.3 * Math.log(1 + days); // what clamping the index term alone would give
    expect(full).toBeGreaterThan(0);
    for (const id of ['offset-created:1', 'offset-useful:1']) {
      expect(rs(patched, id)).toBe(rs(control, id)); // the clamp is inactive
      expect(rs(patched, id)).toBeCloseTo(Math.exp(-full / STABILITY), 9);
      expect(Math.abs(rs(patched, id) - Math.exp(-indexOnly / STABILITY))).toBeGreaterThan(0.1); // an index-only clamp would differ visibly
      expect(rs(patched, id)).toBeLessThan(1);
    }
  });
});
