/**
 * CP-stm-105 round 2 (test build): the fused scorer's pure contract.
 * - The B2c fallback equals production scoreExperiment at nomic's map (the reproduction anchor).
 * - Word forms, nulls and floors, row meaning (lead z; HP over standardized pieces), admission and fallback.
 */
import { describe, expect, test } from 'bun:test';
import { B2C_PROFILE, scoreExperiment } from '../../src/read/search-experiment';
import { RELEVANCE_GATEKEEPER_THRESHOLD } from '../../src/constants';
import { NOMIC_B2C_MAP, b2cMapped, scoreFusionCall, validateFusionProfile, wordEvidence, type FusionProfile, type FusionRowInput } from '../../src/read/search-fusion';
import { callNulls, hpRowZ, robustLocationScale, rowMeaning, NULL_MIN_LEADS } from '../../src/read/search-meaning';

const base: FusionProfile = { id: 't', aggregation: 'hp', word: 'hinge', c0: 0.15, k: 2, lambda: 0.1, zFloor: 0, map: NOMIC_B2C_MAP, referenceNull: null };

function lcg(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function population(n: number, seed: number, pieces = (_i: number) => 0): FusionRowInput[] {
  const r = lcg(seed);
  return Array.from({ length: n }, (_, i) => {
    const k = pieces(i);
    return { coverage: r(), leadCosine: 0.3 + 0.3 * r(), pieceCosines: k >= 2 ? Array.from({ length: k }, () => 0.25 + 0.3 * r()) : null,
      product: [0.9, 1, 1.05, 1.15, 1.2][i % 5], keyword: r() < 0.3, trigger: false };
  });
}

describe('CP105r2 fallback anchor', () => {
  test('nomic map and admission are production B2c', () => {
    expect(NOMIC_B2C_MAP.admission).toBe(RELEVANCE_GATEKEEPER_THRESHOLD);
    const r = lcg(7);
    for (let i = 0; i < 2000; i++) {
      const cos = r() < 0.05 ? null : -0.2 + 1.2 * r(), cov = r() < 0.05 ? null : r(), p = 0.5 + r();
      const prod = scoreExperiment(B2C_PROFILE, { wordRank: null, vecRank: null, rawBm25: null, cosine: cos, coverage: cov },
        { typeBoost: p, effectiveConfidence: 1, statusMultiplier: 1 }).final;
      expect(b2cMapped(NOMIC_B2C_MAP, cos, cov, p)).toBe(prod);
    }
  });
  test('a call below the lead floor without a reference null is scored by B2c, admission at 0.57', () => {
    const rows = population(NULL_MIN_LEADS - 1, 3);
    const out = scoreFusionCall(base, rows);
    expect(out.fallback).toBe(true);
    expect(out.nulls.lead).toBe('none');
    out.rows.forEach((s, i) => {
      const r = rows[i], admitted = (r.leadCosine! >= 0.57) || r.keyword;
      expect(s.admitted).toBe(admitted);
      expect(s.final).toBe(admitted ? b2cMapped(NOMIC_B2C_MAP, r.leadCosine, r.coverage, r.product) : -Infinity);
    });
  });
  test('with a reference the same call stays on the fused rule, its scale blended in proportion to the shortfall', () => {
    const rows = population(50, 3), ref = { mu: 0.45, sigma: 0.04 };
    const out = scoreFusionCall({ ...base, referenceNull: ref }, rows);
    const own = robustLocationScale(rows.map(r => r.leadCosine!));
    expect(out.fallback).toBe(false);
    expect(out.nulls.lead).toBe('blended');
    expect(out.nulls.mu_lead).toBe(own.mu);
    expect(Math.abs(out.nulls.sigma_lead - (50 * own.sigma + 50 * 0.04) / 100)).toBeLessThan(1e-15);
  });
  test('a one-row call keeps its row (z = 0, scale near the reference); a call without leads takes the reference', () => {
    const one = scoreFusionCall({ ...base, referenceNull: { mu: 0.45, sigma: 0.04 } },
      [{ coverage: 0.2, leadCosine: 0.61, pieceCosines: null, product: 1, keyword: false, trigger: false }]);
    expect(one.rows[0].admitted).toBe(true);
    expect(one.rows[0].meaningZ).toBe(0);
    expect(Math.abs(one.nulls.sigma_lead - 0.99 * 0.04)).toBeLessThan(1e-15);
    expect(Number.isFinite(one.rows[0].final)).toBe(true);
    const none = callNulls([{ leadCosine: null, pieceCosines: null }], 'hp', { mu: 0.45, sigma: 0.04 });
    expect(none.lead).toBe('blended'); expect(none.mu_lead).toBe(0.45); expect(none.sigma_lead).toBe(0.04);
  });
  test('the fallback without a reference keeps a one-row call\'s row (the dev scorer\'s NaN defect cannot recur)', () => {
    const one = scoreFusionCall(base, [{ coverage: 0.2, leadCosine: 0.61, pieceCosines: null, product: 1, keyword: false, trigger: false }]);
    expect(one.fallback).toBe(true);
    expect(one.rows[0].admitted).toBe(true);
    expect(Number.isFinite(one.rows[0].final)).toBe(true);
  });
});

describe('CP105r2 word evidence', () => {
  test('linear, hinge and convex forms', () => {
    expect(wordEvidence({ ...base, word: 'linear' }, 0.3)).toBe(0.3);
    expect(wordEvidence(base, 0.15)).toBe(0);
    expect(wordEvidence(base, 0.1)).toBe(0);
    expect(wordEvidence(base, 1)).toBe(1);
    expect(Math.abs(wordEvidence(base, 0.575) - 0.5)).toBeLessThan(1e-12);
    expect(wordEvidence({ ...base, word: 'convex' }, 0.5)).toBe(0.25);
    expect(wordEvidence(base, null)).toBe(0);
    expect(wordEvidence({ ...base, word: 'linear' }, 1.4)).toBe(1);
  });
  test('validation rejects malformed profiles', () => {
    expect(() => validateFusionProfile({ ...base, c0: 1 })).toThrow();
    expect(() => validateFusionProfile({ ...base, lambda: -0.1 })).toThrow();
    expect(() => validateFusionProfile({ ...base, aggregation: 'max' as never })).toThrow();
    expect(() => validateFusionProfile({ ...base, map: { low: 0.8, high: 0.4, admission: 0.5 } })).toThrow();
    expect(validateFusionProfile(base)).toBe(base);
  });
});

describe('CP105r2 nulls and row meaning', () => {
  test('lead null is the population median and 1.4826 x MAD; pieces need 100 values over 30 rows', () => {
    const rows = population(400, 11, i => (i % 4 === 0 ? 3 : 0));
    const n = callNulls(rows, 'hp', null);
    const L = robustLocationScale(rows.map(r => r.leadCosine!));
    expect(n.lead).toBe('ok'); expect(n.mu_lead).toBe(L.mu); expect(n.sigma_lead).toBe(L.sigma);
    expect(n.piece).toBe('ok'); expect(n.piece_rows).toBe(100); expect(n.n_piece).toBe(300);
    const few = callNulls(population(400, 11, i => (i < 20 ? 6 : 0)), 'hp', null);
    expect(few.piece).toBe('insufficient');
    expect(callNulls(rows, 'lead', null).piece).toBe('not_used');
  });
  test('a short row scores its lead z; a long row HP over standardized pieces with the lead as head', () => {
    const rows = population(400, 13, i => (i % 4 === 0 ? 4 : 0));
    const n = callNulls(rows, 'hp', null);
    const short = rowMeaning('hp', n, 0.5, null);
    expect(short.source).toBe('lead');
    expect(Math.abs(short.z! - (0.5 - n.mu_lead) / n.sigma_lead)).toBeLessThan(1e-12);
    expect(short.cosEff).toBe(0.5);
    const pc = [0.5, 0.62, 0.4, 0.45];
    const long = rowMeaning('hp', n, 0.48, pc);
    const ref = hpRowZ(pc.map(c => (c - n.mu_piece) / n.sigma_piece), (0.48 - n.mu_lead) / n.sigma_lead);
    expect(long.z).toBe(ref.z);
    expect(long.source).toBe(ref.winner);
    expect(long.pieceIndex).toBe(ref.index);
    expect(Math.abs(long.cosEff! - (n.mu_lead + n.sigma_lead * ref.z))).toBeLessThan(1e-12);
  });
  test('pieces are ignored when the piece null is insufficient (lead alone, the contract fallback)', () => {
    const rows = population(400, 17, i => (i < 10 ? 3 : 0));
    const n = callNulls(rows, 'hp', null);
    expect(n.piece).toBe('insufficient');
    const m = rowMeaning('hp', n, 0.5, [0.9, 0.9, 0.9]);
    expect(m.source).toBe('lead');
    expect(m.cosEff).toBe(0.5);
  });
});

describe('CP105r2 fused score', () => {
  test('final = sqrt(p) * (W + lambda * clamp(z, 0, 8)) for admitted rows; others -Infinity', () => {
    const rows = population(300, 19, i => (i % 5 === 0 ? 3 : 0));
    const out = scoreFusionCall(base, rows);
    expect(out.fallback).toBe(false);
    out.rows.forEach((s, i) => {
      const r = rows[i];
      const admitted = (s.cosEff !== null && s.cosEff >= 0.57) || r.keyword;
      expect(s.admitted).toBe(admitted);
      if (!admitted) { expect(s.final).toBe(-Infinity); return; }
      const z = Math.min(8, Math.max(0, s.meaningZ ?? 0));
      expect(Math.abs(s.final - Math.sqrt(r.product) * (wordEvidence(base, r.coverage) + 0.1 * z))).toBeLessThan(1e-12);
    });
  });
  test('below-median meaning earns nothing at zFloor 0; a row without a vector earns word evidence only', () => {
    const rows = population(300, 23);
    rows.push({ coverage: 0.6, leadCosine: null, pieceCosines: null, product: 1, keyword: true, trigger: false });
    rows.push({ coverage: 0.6, leadCosine: 0.31, pieceCosines: null, product: 1, keyword: true, trigger: false });
    const out = scoreFusionCall(base, rows);
    const [a, b] = out.rows.slice(-2);
    expect(a.final).toBe(wordEvidence(base, 0.6));
    expect(b.meaningZ!).toBeLessThan(0);
    expect(b.final).toBe(wordEvidence(base, 0.6));
  });
  test('pooled nulls: the call\'s own record supplied explicitly changes nothing; a union record re-standardizes', () => {
    const a = population(300, 29, i => (i % 4 === 0 ? 3 : 0)), b = population(200, 31, i => (i % 5 === 0 ? 2 : 0)).map(r => ({ ...r, leadCosine: r.leadCosine! + 0.1 }));
    const own = scoreFusionCall(base, a), same = scoreFusionCall(base, a, callNulls(a, 'hp', null));
    same.rows.forEach((s, i) => expect(s.final).toBe(own.rows[i].final));
    const pooled = callNulls([...a, ...b], 'hp', null), viaPool = scoreFusionCall(base, a, pooled);
    expect(viaPool.nulls).toBe(pooled);
    expect(viaPool.nulls.mu_lead).toBeGreaterThan(own.nulls.mu_lead); // b's higher cosines raise the pooled location
    expect(viaPool.rows.some((s, i) => s.final !== own.rows[i].final)).toBe(true);
  });
});
