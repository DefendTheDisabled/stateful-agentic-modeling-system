/**
 * CP-stm-105 round 2: the corrected-score numerics ported from CP-stm-101 v1.4.1 keep CP-101's tests verbatim
 * (T-CM1, T-HP1, T-HP2, T-HP3; source agent/cp-stm-101 c474dac tests/read/cp101-entry-pieces-numerics.test.ts).
 *
 * The oracle here is independent of `src/read/entry-pieces.ts`: Phi from Marsaglia's series near the centre and a
 * fixed-depth backward continued fraction for the tails, and Phi^-1 by bisection on log Phi. Synthetic normals come
 * from a 53-bit generator (two mulberry32 outputs per uniform) through Box-Muller (IC5a's stated generator).
 */
import { describe, expect, test } from 'bun:test';
import { cmRowZ, cmZ, hpRowZ, hpZ, zFromLogCdf } from '../../src/read/search-meaning';

// --- independent oracle -------------------------------------------------------------------------
const LOG_SQRT_2PI = 0.5 * Math.log(2 * Math.PI);

/** log Q(x) = log(1 - Phi(x)) for x >= 3 by a backward continued fraction (Laplace), 300 terms. */
function logQTail(x: number): number {
  let f = x;
  for (let k = 300; k >= 1; k--) f = x + k / f;
  return -0.5 * x * x - LOG_SQRT_2PI - Math.log(f);
}
/** Phi(x) for |x| < 3 by Marsaglia's series. */
function phiSeries(x: number): number {
  let s = x, t = x;
  for (let i = 3; i < 400; i += 2) { t = (t * x * x) / i; s += t; if (Math.abs(t) < 1e-18 * Math.abs(s)) break; }
  return 0.5 + s * Math.exp(-0.5 * x * x - LOG_SQRT_2PI);
}
function oracleLogPhi(x: number): number {
  if (x >= 3) return Math.log1p(-Math.exp(logQTail(x)));
  if (x <= -3) return logQTail(-x);
  return Math.log(phiSeries(x));
}
/** Phi^-1(exp(logU)) by bisection on log Phi, clamped to [-8, 8]. */
function oracleInvLog(logU: number): number {
  let lo = -40, hi = 40;
  for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (oracleLogPhi(m) < logU) lo = m; else hi = m; }
  return Math.max(-8, Math.min(8, (lo + hi) / 2));
}
const oracleCm = (z: number, n: number) => oracleInvLog(n * oracleLogPhi(z));
const oracleHp = (zL: number, zR: number, n: number) =>
  oracleInvLog(2 * Math.max(oracleLogPhi(zL), (n - 1) * oracleLogPhi(zR)));

// --- generator ----------------------------------------------------------------------------------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normals(seed: number) {
  const r = mulberry32(seed);
  const u53 = () => { let u = 0; while (u === 0) u = (Math.floor(r() * 2 ** 26) * 2 ** 27 + Math.floor(r() * 2 ** 27)) / 2 ** 53; return u; };
  let spare: number | null = null;
  return () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    const u = u53(), v = u53(), m = Math.sqrt(-2 * Math.log(u));
    spare = m * Math.sin(2 * Math.PI * v);
    return m * Math.cos(2 * Math.PI * v);
  };
}

describe('CP-stm-101 T-CM1: CM numerics', () => {
  test('cmZ matches the independent oracle over the frozen grid', () => {
    for (const n of [2, 3, 5, 17, 64]) for (const z of [-3, 0, 1, 2, 4, 8]) {
      expect(Math.abs(cmZ(z, n) - oracleCm(z, n))).toBeLessThan(1e-7);
    }
  });
  test('far-tail identity z_eff^2 ~ z^2 - 2 ln n at z = 8', () => {
    for (const n of [2, 5, 17, 64]) {
      const z = cmZ(8, n);
      expect(Math.abs(z * z - (64 - 2 * Math.log(n))) / (64 - 2 * Math.log(n))).toBeLessThan(0.02);
    }
  });
  test('endpoints: never NaN; underflow gives -8, a zero upper tail +8; n = 1 is the identity', () => {
    expect(cmZ(40, 5)).toBe(8);
    expect(cmZ(-40, 5)).toBe(-8);
    expect(zFromLogCdf(-800)).toBe(-8);
    expect(zFromLogCdf(0)).toBe(8);
    expect(cmZ(1.234, 1)).toBe(1.234);
  });
});

describe('CP-stm-101 T-HP1: HP numerics (Delta = 0)', () => {
  test('frozen tuples match the independent max-power oracle', () => {
    for (const [zL, zR, n] of [[2.16, 0, 4], [0, 3.5, 4], [-3, -3, 2], [8, 8, 64], [4, 4, 2]] as const) {
      expect(Math.abs(hpZ(zL, zR, n - 1).z - oracleHp(zL, zR, n))).toBeLessThan(1e-7);
    }
    expect(Math.abs(hpZ(0, 3.5, 3).z - 2.9899834134)).toBeLessThan(1e-7);
    expect(hpZ(0, 3.5, 3).winner).toBe('rest');
    expect(hpZ(2.16, 0, 3).winner).toBe('head');
    expect(hpZ(-3, -3, 1).winner).toBe('head'); // ties go to the head
  });
  test('a rest win equals the single power form at 2(n - 1) draws; r = 1 leaves the rest uncorrected', () => {
    for (const [zR, n] of [[3.5, 4], [2.5, 6], [3, 2]] as const) {
      expect(Math.abs(hpZ(0, zR, n - 1).z - cmZ(zR, 2 * (n - 1)))).toBeLessThan(1e-9);
    }
    expect(Math.abs(hpZ(-1, 1.7, 1).z - cmZ(1.7, 2))).toBeLessThan(1e-12);
  });
  test('GPT v1.4 M1: the clamp applies to the final score only', () => {
    // A clamped intermediate (z_R* = 8, then two draws) would give 7.9142047855.
    expect(hpZ(0, 40, 4).z).toBe(8);
    expect(Math.abs(cmZ(8, 2) - 7.9142047855)).toBeLessThan(1e-7);
    for (const [zL, zR] of [[40, 40], [-40, -40], [40, -40], [-40, 40]]) expect(Number.isNaN(hpZ(zL, zR, 4).z)).toBe(false);
    expect(hpZ(-40, -40, 4).z).toBe(-8);
  });
  test('GPT v1.4 M3 and Opus S5: piece 0 is set aside; equal exponents are not equal arms', () => {
    // n = 2, lead z 0, piece 0 at z 4, rest at z 3.
    expect(Math.abs(hpRowZ([4, 3], 0).z - 2.7823940717)).toBeLessThan(1e-7);
    expect(Math.abs(cmRowZ([4, 3], 0).z - 3.8328193942)).toBeLessThan(1e-7);
    // Equality fixture: the all-piece maximum is the rest maximum, n = 2.
    expect(Math.abs(hpRowZ([1, 3], 0).z - cmRowZ([1, 3], 0).z)).toBeLessThan(1e-12);
    // n = 5, lead z 2, piece 0 at z 4, other pieces at z 0: the head wins (1.70); counting piece 0 in the rest gives 3.48.
    const hp = hpRowZ([4, 0, 0, 0, 0], 2);
    expect(hp.winner).toBe('head');
    expect(Math.abs(hp.z - oracleInvLog(2 * oracleLogPhi(2)))).toBeLessThan(1e-7);
    expect(Math.abs(hp.z - 1.70)).toBeLessThan(0.01);
    expect(Math.abs(hpZ(2, 4, 4).z - 3.48)).toBeLessThan(0.01);
  });
  test('no usable head: CM over all n pieces, winner "pieces", argmax possibly 0', () => {
    const a = hpRowZ([3, 1, 2], null);
    expect(a.winner).toBe('pieces');
    expect(a.index).toBe(0);
    expect(a.zLead).toBeNull();
    expect(Math.abs(a.z - cmZ(3, 3))).toBeLessThan(1e-12);
    expect(hpRowZ([1, 3, 2], null).index).toBe(1);
  });
});

describe('CP-stm-101 T-HP2: head protection', () => {
  test('a planted head match keeps the two-draw price, above CM for the same row', () => {
    const pieces = [2.16, 0, 0, 0, 0]; // piece 0 frozen at the lead's value (Opus v1.4 S5)
    const hp = hpRowZ(pieces, 2.16), cm = cmRowZ(pieces, 2.16);
    expect(hp.winner).toBe('head');
    expect(Math.abs(hp.z - 1.87)).toBeLessThan(0.01);
    expect(Math.abs(cm.z - 1.44)).toBeLessThan(0.01);
    expect(hp.z).toBeGreaterThan(cm.z);
  });
  test('negative: a row whose only signal is a rest piece at the same z scores below the head row', () => {
    const rest = hpRowZ([0, 2.16, 0, 0, 0], 0);
    expect(rest.winner).toBe('rest');
    expect(rest.z).toBeLessThan(hpRowZ([2.16, 0, 0, 0, 0], 2.16).z);
  });
});

describe('CP-stm-101 T-HP3: synthetic neutrality', () => {
  const P2 = 1 - Math.exp(oracleLogPhi(2)); // 0.02275
  const ROWS = 20_000;
  test('independent null head and pieces: P(z_eff > 2) within 2.3% +- 0.5 points for n in {2, 5, 17}', () => {
    for (const n of [2, 5, 17]) {
      const g = normals(1012106 + n);
      let hits = 0;
      for (let i = 0; i < ROWS; i++) {
        const zL = g(); const pz = Array.from({ length: n }, g);
        if (hpRowZ(pz, zL).z > 2) hits++;
      }
      expect(Math.abs(hits / ROWS - P2)).toBeLessThan(0.005);
    }
  });
  test('correlated head and corrected rest (GPT M2 generator, rho 0.5): at most 2.3% + 0.5 points', () => {
    for (const n of [2, 5, 17]) {
      const g = normals(1012206 + n);
      let hits = 0;
      for (let i = 0; i < ROWS; i++) {
        const pz = Array.from({ length: n }, g);
        let m = pz[1]; for (let k = 2; k < n; k++) m = Math.max(m, pz[k]);
        const w = cmZ(m, n - 1);
        pz[0] = g(); // piece 0 is set aside by HP; any value
        const zL = 0.5 * w + Math.sqrt(0.75) * g();
        if (hpRowZ(pz, zL).z > 2) hits++;
      }
      expect(hits / ROWS).toBeLessThan(P2 + 0.005);
    }
  });
  test('negative: max(raw lead, corrected rest) without the two-draw charge exceeds 2.3% by more than 1.5 points at n = 5', () => {
    const g = normals(1012306);
    let hits = 0;
    for (let i = 0; i < ROWS; i++) {
      const zL = g(); const pz = Array.from({ length: 5 }, g);
      let m = pz[1]; for (let k = 2; k < 5; k++) m = Math.max(m, pz[k]);
      if (Math.max(zL, cmZ(m, 4)) > 2) hits++;
    }
    expect(hits / ROWS).toBeGreaterThan(P2 + 0.015);
  });
});
