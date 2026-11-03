/**
 * CP-stm-105 round 2 (test build; the compiled search default is unchanged): whole-entry meaning evidence in
 * per-query units.
 *
 * - Normal-tail numerics, HP (head-preferring corrected max, Delta = 0) and CM (corrected max), ported verbatim from
 *   CP-stm-101 v1.4 `src/read/entry-pieces.ts` (agent/cp-stm-101 c474dac, 3.1.2 / 3.1.2a; reviewed and tested there
 *   as T-CM1 / T-HP1-3). Round 2 owns how pieces are scored (pieces-family contract v1, CP-108 to CP-105 round 2).
 * - Per-call nulls: robust location and scale (median, 1.4826 x MAD) of the lead cosines of the call's eligible
 *   population, and of the cosines of those rows' current pieces. Round 2 departs from CP-101 here: the population is
 *   the call's own (filtered) one, not the home's default-eligible rows, so a filtered call needs no extra lead pass.
 * - Row meaning: a row without pieces is scored by its lead z; a row with a current piece set by HP (or CM) over its
 *   standardized pieces, the lead standing as the head.
 *
 * Pure: no database, no clock, no randomness.
 */

export const NULL_MIN_LEADS = 100;
export const NULL_MIN_PIECES = 100;
export const NULL_MIN_PIECE_ROWS = 30;
export const NULL_MIN_SIGMA = 1e-6;
export const Z_CLAMP = 8;

// --- normal distribution (verbatim from CP-stm-101 entry-pieces.ts) --------------------------------

const SQRT2 = Math.SQRT2;
const LOG_SQRT_PI = 0.5 * Math.log(Math.PI);

/** log erfc(x) for x >= 0, accurate to double precision without underflow (series below 2, continued fraction above). */
export function logErfc(x: number): number {
  if (!(x >= 0)) throw new RangeError(`logErfc needs x >= 0, got ${x}`);
  if (x < 2) {
    // erf(x) = 2/sqrt(pi) * exp(-x^2) * sum_{n>=0} 2^n x^(2n+1) / (2n+1)!!  (positive terms, no cancellation)
    let term = x, sum = x;
    for (let n = 1; n < 200; n++) {
      term *= (2 * x * x) / (2 * n + 1);
      sum += term;
      if (term < sum * 1e-17) break;
    }
    const erf = (2 / Math.sqrt(Math.PI)) * Math.exp(-x * x) * sum;
    return Math.log1p(-erf);
  }
  // erfc(x) = exp(-x^2)/sqrt(pi) * 1/(x + (1/2)/(x + 1/(x + (3/2)/(x + 2/(x + ...))))), modified Lentz.
  const tiny = 1e-300;
  let f = x, c = x, d = 0;
  for (let k = 1; k < 500; k++) {
    const a = k / 2;
    d = x + a * d; if (Math.abs(d) < tiny) d = tiny; d = 1 / d;
    c = x + a / c; if (Math.abs(c) < tiny) c = tiny;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return -x * x - LOG_SQRT_PI - Math.log(f);
}

/** log Phi(z), finite for every finite z. */
export function logPhi(z: number): number {
  if (z < 0) return Math.log(0.5) + logErfc(-z / SQRT2);
  return Math.log1p(-0.5 * Math.exp(logErfc(z / SQRT2)));
}

const A = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
const B = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
const C = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const D = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];

function acklam(p: number): number {
  if (p < 0.02425) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1);
  }
  if (p > 1 - 0.02425) return -acklam(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1);
}

/** Phi^-1(p) for 0 < p <= 0.5 (lower half), Acklam plus one Halley step on the lower-tail CDF. */
function invPhiLower(p: number): number {
  let x = acklam(p);
  const cdf = 0.5 * Math.exp(logErfc(-x / SQRT2));
  const e = cdf - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  x = x - u / (1 + (x * u) / 2);
  return x;
}

const clampZ = (z: number) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));

/** z_eff = Phi^-1(exp(logU)), clamped to [-8, 8]; an underflowed u gives -8, a zero upper tail +8; never NaN. */
export function zFromLogCdf(logU: number): number {
  if (Number.isNaN(logU)) throw new RangeError('zFromLogCdf: NaN');
  if (logU < -700) return -Z_CLAMP;
  if (logU > Math.log(0.5)) {
    const q = -Math.expm1(logU);
    if (!(q > 0)) return Z_CLAMP;
    return clampZ(-invPhiLower(q));
  }
  return clampZ(invPhiLower(Math.exp(logU)));
}

/** CM: z_eff = Phi^-1(Phi(z)^n). n = 1 is the identity. */
export function cmZ(z: number, n: number): number {
  if (!Number.isFinite(z)) return z > 0 ? Z_CLAMP : -Z_CLAMP;
  if (n <= 1) return clampZ(z);
  return zFromLogCdf(n * logPhi(z));
}

/**
 * HP, Delta = 0: ell_H = log Phi(z_L), ell_R = r * log Phi(z_R); the head wins if ell_H >= ell_R (ties to the head);
 * log F = 2 * max(ell_H, ell_R); the +-8 clamp applies once, to the final score.
 */
export function hpZ(zL: number, zR: number, r: number): { z: number; winner: 'head' | 'rest' } {
  if (Number.isNaN(zL) || Number.isNaN(zR) || !(r >= 1)) throw new RangeError('hpZ: invalid input');
  const ellH = logPhi(Math.max(-1e6, Math.min(1e6, zL)));
  const ellR = r * logPhi(Math.max(-1e6, Math.min(1e6, zR)));
  const head = ellH >= ellR;
  return { z: zFromLogCdf(2 * (head ? ellH : ellR)), winner: head ? 'head' : 'rest' };
}

export interface RowZScore { z: number; winner: 'head' | 'rest' | 'pieces'; index: number; zLead: number | null; zPiece: number }

/** HP over a row's piece z values (pieces >= 1 are the rest; piece 0 is set aside); no usable head: CM over all n. */
export function hpRowZ(pieceZ: ArrayLike<number>, zLead: number | null): RowZScore {
  const n = pieceZ.length;
  if (n < 2) throw new RangeError('hpRowZ: a long row has n >= 2 pieces');
  if (zLead === null) return cmRowZ(pieceZ, null);
  let rest = 1;
  for (let k = 2; k < n; k++) if (pieceZ[k] > pieceZ[rest]) rest = k;
  const r = hpZ(zLead, pieceZ[rest], n - 1);
  return { z: r.z, winner: r.winner, index: rest, zLead, zPiece: pieceZ[rest] };
}

/** CM over a row's piece z values: the all-piece maximum corrected for n draws (ties: lowest index). */
export function cmRowZ(pieceZ: ArrayLike<number>, zLead: number | null): RowZScore {
  const n = pieceZ.length;
  if (n < 2) throw new RangeError('cmRowZ: a long row has n >= 2 pieces');
  let best = 0;
  for (let k = 1; k < n; k++) if (pieceZ[k] > pieceZ[best]) best = k;
  return { z: cmZ(pieceZ[best], n), winner: 'pieces', index: best, zLead, zPiece: pieceZ[best] };
}

// --- robust statistics -----------------------------------------------------------------------------

function median(sorted: Float64Array): number {
  const n = sorted.length, m = n >> 1;
  return n % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/** Median and 1.4826 x MAD of `values` (copied; NaN-free input). */
export function robustLocationScale(values: ArrayLike<number>): { mu: number; sigma: number; n: number } {
  const sorted = Float64Array.from(values).sort();
  if (sorted.length === 0) return { mu: NaN, sigma: NaN, n: 0 };
  const mu = median(sorted);
  const dev = new Float64Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) dev[i] = Math.abs(sorted[i] - mu);
  dev.sort();
  return { mu, sigma: 1.4826 * median(dev), n: sorted.length };
}

// --- per-call nulls and row meaning (round 2) --------------------------------------------------------

export type PieceAggregation = 'lead' | 'hp' | 'cm';

export interface CallNulls {
  /**
   * 'ok': the call's own leads meet the floors. 'blended': fewer than NULL_MIN_LEADS leads (or a degenerate scale), so
   * the scale is blended with the space's reference scale in proportion to the shortfall, and the location is the
   * call's own median (the reference location only when the call has no lead at all). 'none': too few leads and no
   * reference; the caller falls back.
   */
  lead: 'ok' | 'blended' | 'none';
  /** Pieces are scored only when 'ok'; otherwise every row reads its lead alone. */
  piece: 'ok' | 'insufficient' | 'not_used';
  mu_lead: number; sigma_lead: number; n_lead: number;
  mu_piece: number; sigma_piece: number; n_piece: number; piece_rows: number;
  /** The largest single row's share of the piece population (a model-assumption diagnostic). */
  largest_row_share: number;
}

export interface NullRow { leadCosine: number | null; pieceCosines: ArrayLike<number> | null }

/**
 * The call's nulls from its eligible population. Below NULL_MIN_LEADS leads the scale is
 *   sigma = (n * sigma_call + (NULL_MIN_LEADS - n) * sigma_ref) / NULL_MIN_LEADS
 * (sigma_call taken as 0 when undefined or degenerate): continuous at the floor, nearing the reference as the call
 * shrinks and equal to it for a call without leads; `reference` is the space-level scale calibration supplies. Without a reference the lead
 * null is 'none' and the caller falls back.
 */
export function callNulls(rows: readonly NullRow[], aggregation: PieceAggregation, reference: { mu: number; sigma: number } | null): CallNulls {
  const leads: number[] = [], pieces: number[] = [];
  let pieceRows = 0, largest = 0;
  for (const row of rows) {
    if (row.leadCosine !== null && Number.isFinite(row.leadCosine)) leads.push(row.leadCosine);
    if (aggregation !== 'lead' && row.pieceCosines && row.pieceCosines.length >= 2) {
      pieceRows++;
      largest = Math.max(largest, row.pieceCosines.length);
      for (let k = 0; k < row.pieceCosines.length; k++) pieces.push(row.pieceCosines[k]);
    }
  }
  const L = robustLocationScale(leads), P = robustLocationScale(pieces);
  const leadOk = L.n >= NULL_MIN_LEADS && L.sigma >= NULL_MIN_SIGMA;
  const lead: CallNulls['lead'] = leadOk ? 'ok' : reference ? 'blended' : 'none';
  const piece: CallNulls['piece'] = aggregation === 'lead' ? 'not_used'
    : P.n >= NULL_MIN_PIECES && pieceRows >= NULL_MIN_PIECE_ROWS && P.sigma >= NULL_MIN_SIGMA ? 'ok' : 'insufficient';
  let muL = NaN, sigmaL = NaN;
  if (leadOk) { muL = L.mu; sigmaL = L.sigma; }
  else if (reference) {
    const n = Math.min(L.n, NULL_MIN_LEADS), own = Number.isFinite(L.sigma) ? L.sigma : 0;
    muL = L.n > 0 ? L.mu : reference.mu;
    sigmaL = (n * own + (NULL_MIN_LEADS - n) * reference.sigma) / NULL_MIN_LEADS;
    if (!(sigmaL >= NULL_MIN_SIGMA)) sigmaL = reference.sigma;
  }
  return {
    lead, piece, mu_lead: muL, sigma_lead: sigmaL, n_lead: L.n,
    mu_piece: P.mu, sigma_piece: P.sigma, n_piece: P.n, piece_rows: pieceRows,
    largest_row_share: P.n ? largest / P.n : 0,
  };
}

export interface RowMeaning {
  /** Per-query meaning z (null: the row has no usable lead and no scored pieces, or the call has no lead null). */
  z: number | null;
  /** z mapped back to lead cosine units (mu_L + sigma_L * z): the value admission compares; the raw lead when lead-only. */
  cosEff: number | null;
  source: 'lead' | 'head' | 'rest' | 'pieces' | 'none';
  pieceIndex: number | null;
  pieceCount: number;
}

/** One row's meaning under the call's nulls. Rows with fewer than two pieces, or calls without a piece null, read the lead. */
export function rowMeaning(aggregation: PieceAggregation, nulls: CallNulls, leadCosine: number | null, pieceCosines: ArrayLike<number> | null): RowMeaning {
  const lead = leadCosine !== null && Number.isFinite(leadCosine) ? leadCosine : null;
  const n = pieceCosines?.length ?? 0;
  if (nulls.lead === 'none') return { z: null, cosEff: lead, source: lead === null ? 'none' : 'lead', pieceIndex: null, pieceCount: n };
  const zLead = lead === null ? null : (lead - nulls.mu_lead) / nulls.sigma_lead;
  if (aggregation === 'lead' || nulls.piece !== 'ok' || !pieceCosines || n < 2) {
    return { z: zLead === null ? null : clampZ(zLead), cosEff: lead, source: lead === null ? 'none' : 'lead', pieceIndex: null, pieceCount: n };
  }
  const pz = new Float64Array(n);
  for (let k = 0; k < n; k++) pz[k] = (pieceCosines[k] - nulls.mu_piece) / nulls.sigma_piece;
  const s = aggregation === 'hp' ? hpRowZ(pz, zLead) : cmRowZ(pz, zLead);
  const cosEff = Math.max(-1, Math.min(1, nulls.mu_lead + nulls.sigma_lead * s.z));
  return { z: s.z, cosEff, source: s.winner, pieceIndex: s.index, pieceCount: n };
}
