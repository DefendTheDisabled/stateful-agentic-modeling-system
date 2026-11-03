/**
 * CP-stm-114 (test build): the late-passage lane's pure contract (search-fusion.ts selectLane).
 * - Rows: not on the page or an earlier page; HP winner a later piece ('rest'); meaning admission (cos_eff >= t), never
 *   keyword- or trigger-only; ordered by the lane profile's fused score, then the caller's tie order; at most s.
 * - Conditional variant: shown only when the best word coverage among the page rule's admitted rows is below theta.
 */
import { describe, expect, test } from 'bun:test';
import { scoreFusionCall, selectLane, validateLaneConfig, type FusionProfile, type FusionRowInput, type LaneConfig } from '../../src/read/search-fusion';
import { callNulls } from '../../src/read/search-meaning';

const MAP = { low: 0.192, high: 0.75, admission: 0.38 };
const REF = { mu: 0.36, sigma: 0.0575 };
const CH: FusionProfile = { id: 'C-H', aggregation: 'hp', word: 'hinge', c0: 0.15, k: 2, lambda: 0.13, zFloor: 0, map: MAP, referenceNull: REF };
const lane = (over: Partial<LaneConfig> = {}): LaneConfig => ({ profile: CH, s: 2, theta: null, ...over });

function lcg(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
/** 160 rows: leads near the null; every fifth row has 4 pieces. Row 0..3 are planted below. */
function population(seed: number): FusionRowInput[] {
  const r = lcg(seed);
  return Array.from({ length: 160 }, (_, i) => ({
    coverage: 0.2 * r(), leadCosine: 0.32 + 0.06 * r(), product: 1, keyword: false, trigger: false,
    pieceCosines: i % 5 === 4 ? Array.from({ length: 4 }, () => 0.3 + 0.05 * r()) : null,
  }));
}
const none = new Set<number>(), byIndex = (a: number, b: number) => a - b;
const admittedOf = (rows: FusionRowInput[]) => scoreFusionCall(CH, rows).rows.map(r => r.admitted);

describe('CP114 lane selection', () => {
  const rows = population(11);
  // planted: 0 a later piece wins strongly; 1 its head wins (not a lane row); 2 a later piece wins but only a keyword
  // admits it (cos_eff below t); 3 a weaker later-piece winner
  rows[0] = { coverage: 0.1, leadCosine: 0.33, pieceCosines: [0.33, 0.31, 0.55, 0.30], product: 1, keyword: false, trigger: false };
  rows[1] = { coverage: 0.1, leadCosine: 0.56, pieceCosines: [0.56, 0.31, 0.32, 0.30], product: 1, keyword: false, trigger: false };
  rows[2] = { coverage: 0.9, leadCosine: 0.30, pieceCosines: [0.30, 0.29, 0.345, 0.28], product: 1, keyword: true, trigger: false };
  rows[3] = { coverage: 0.05, leadCosine: 0.33, pieceCosines: [0.33, 0.32, 0.47, 0.31], product: 1, keyword: false, trigger: false };

  test('the planted later-piece winners, in score order; head winners and keyword-only rows excluded', () => {
    const s = scoreFusionCall(CH, rows);
    expect(s.rows[0]!.meaning.source).toBe('rest');
    expect(s.rows[1]!.meaning.source).toBe('head');
    expect(s.rows[2]!.meaning.source).toBe('rest');
    expect(s.rows[2]!.admitted).toBe(true); // by keyword
    expect(s.rows[2]!.cosEff!).toBeLessThan(MAP.admission);
    const out = selectLane(lane(), rows, admittedOf(rows), none, byIndex);
    expect(out.shown).toBe(true);
    expect(out.rows[0]).toBe(0);
    expect(out.rows).not.toContain(1);
    expect(out.rows).not.toContain(2);
    expect(out.rows.length).toBe(2);
    for (const i of out.rows) { expect(s.rows[i]!.meaning.source).toBe('rest'); expect(s.rows[i]!.cosEff!).toBeGreaterThanOrEqual(MAP.admission); }
    expect(s.rows[out.rows[0]!]!.final).toBeGreaterThanOrEqual(s.rows[out.rows[1]!]!.final);
  });

  test('s = 1 keeps the first; rows on the page or an earlier page are excluded', () => {
    expect(selectLane(lane({ s: 1 }), rows, admittedOf(rows), none, byIndex).rows).toEqual([0]);
    const second = selectLane(lane(), rows, admittedOf(rows), none, byIndex).rows[1]!;
    const out = selectLane(lane(), rows, admittedOf(rows), new Set([0]), byIndex);
    expect(out.rows).not.toContain(0);
    expect(out.rows[0]).toBe(second);
  });

  test('ties go to the caller order', () => {
    const twin = rows.map(r => ({ ...r }));
    twin[5] = { ...rows[0]! };
    const fwd = selectLane(lane(), twin, admittedOf(twin), none, byIndex).rows;
    const rev = selectLane(lane(), twin, admittedOf(twin), none, (a, b) => b - a).rows;
    expect(fwd.slice(0, 2).sort(byIndex)).toEqual([0, 5]);
    expect(fwd[0]).toBe(0);
    expect(rev[0]).toBe(5);
  });

  test('conditional: max coverage over the page rule\'s admitted rows; shown below theta, not at it', () => {
    const adm = admittedOf(rows);
    const full = rows.map(r => ({ ...r }));
    full[2] = { ...rows[2]!, coverage: 1 }; // admitted by keyword
    const a = selectLane(lane({ theta: 1 }), full, admittedOf(full), none, byIndex);
    expect(a.maxCoverage).toBe(1);
    expect(a.shown).toBe(false);
    expect(a.rows).toEqual([]);
    expect(a.scores).toBeNull();
    // the same coverage on a row the page rule did not admit does not suppress the lane
    const notAdm = admittedOf(full).map((x, i) => (i === 2 ? false : x));
    const b = selectLane(lane({ theta: 1 }), full, notAdm, none, byIndex);
    expect(b.maxCoverage).toBeLessThan(1);
    expect(b.shown).toBe(true);
    // theta 0.5 with max coverage 0.9 (row 2): not shown; theta 0.95: shown
    expect(selectLane(lane({ theta: 0.5 }), rows, adm, none, byIndex).shown).toBe(false);
    expect(selectLane(lane({ theta: 0.95 }), rows, adm, none, byIndex).shown).toBe(true);
    // equality is not "below"
    expect(selectLane(lane({ theta: 0.9 }), rows, adm, none, byIndex).shown).toBe(false);
  });

  test('pooled nulls are used when supplied', () => {
    const pooled = callNulls(rows.map(r => ({ ...r, leadCosine: (r.leadCosine ?? 0) + 0.1 })), 'hp', REF);
    const own = selectLane(lane(), rows, admittedOf(rows), none, byIndex);
    const shifted = selectLane(lane(), rows, admittedOf(rows), none, byIndex, pooled);
    expect(shifted.scores!.nulls).toBe(pooled);
    expect(own.scores!.nulls).not.toBe(pooled);
    expect(shifted.rows.length).toBeLessThan(own.rows.length + 1);
  });

  test('no lane without a meaning scale (B2c fallback)', () => {
    const small = rows.slice(0, 40);
    const noRef: LaneConfig = lane({ profile: { ...CH, referenceNull: null } });
    const out = selectLane(noRef, small, small.map(() => true), none, byIndex);
    expect(out.shown).toBe(true);
    expect(out.scores!.fallback).toBe(true);
    expect(out.rows).toEqual([]);
  });

  test('configuration is validated', () => {
    expect(() => validateLaneConfig(lane({ s: 3 }))).toThrow();
    expect(() => validateLaneConfig(lane({ s: 0 }))).toThrow();
    expect(() => validateLaneConfig(lane({ theta: 0 }))).toThrow();
    expect(() => validateLaneConfig(lane({ theta: 1.5 }))).toThrow();
    expect(() => validateLaneConfig(lane({ profile: { ...CH, aggregation: 'lead' } }))).toThrow();
    expect(() => validateLaneConfig(lane({ profile: { ...CH, aggregation: 'lead', rule: 'b2c-map' } }))).toThrow();
    expect(validateLaneConfig(lane({ theta: 1 })).theta).toBe(1);
  });
});
