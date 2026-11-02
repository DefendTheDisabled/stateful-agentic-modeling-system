/**
 * CP-stm-105 round 2 (test build; the compiled search default stays B2c): the fused score.
 *
 *   final = sqrt(p) * ( W(coverage) + lambda * clamp(z, zFloor, 8) )
 *
 * - W: word evidence from B2c's IDF-weighted coverage of the query's terms. 'linear' is coverage itself (F-W, the
 *   rival); 'hinge' removes only the low partial region where chance overlap on common words lives,
 *   max(0, coverage - c0) / (1 - c0) (F-H); 'convex' (coverage^k) is a reference row only.
 * - z: the row's meaning in per-query units (search-meaning.ts): the lead z, or HP/CM over the row's pieces.
 * - p: the preference product (type boost x effective confidence x status multiplier), as B2c.
 * - Admission: the meaning cosine in lead units (cos_eff) at or above the space's admission constant, or a keyword or
 *   trigger hit, as B2c.
 * - Small populations: below 100 eligible leads the meaning scale blends toward the space's reference scale
 *   (search-meaning.ts callNulls). Only without a reference is the call scored by B2c's map with the profile's map
 *   constants (with nomic's 0.4 / 0.8 / 0.57 that is production B2c), disclosed as fallback.
 *
 * Pure. The offline harness imports this module so the registered test and the build share one scorer.
 */
import { callNulls, rowMeaning, Z_CLAMP, type CallNulls, type PieceAggregation, type RowMeaning } from './search-meaning.js';

export interface FusionProfile {
  readonly id: string;
  /**
   * 'fused' (default): the fused score. 'b2c-map': every call scored by B2c's map with this profile's map constants on
   * the lead cosine, admission on the lead (R0 in another space, e.g. R0-8B, and C9's baseline on the same evidence).
   */
  readonly rule?: 'fused' | 'b2c-map';
  readonly aggregation: PieceAggregation;
  readonly word: 'linear' | 'hinge' | 'convex';
  /** Hinge knee (hinge only). */
  readonly c0: number;
  /** Convex exponent (reference row only). */
  readonly k: number;
  /** Fused score per unit of meaning z. */
  readonly lambda: number;
  /** Lowest z credited (0: meaning below the call's median earns nothing). */
  readonly zFloor: number;
  /** The space's reference map and admission constant (B2c's for nomic; G-CAL's for another space). */
  readonly map: { readonly low: number; readonly high: number; readonly admission: number };
  /** The space's reference location and scale; a call below the lead floor blends toward it (null: fall back to B2c). */
  readonly referenceNull: { readonly mu: number; readonly sigma: number } | null;
}

/** B2c's production map and admission for nomic (search-experiment.ts scoreExperiment; RELEVANCE_GATEKEEPER_THRESHOLD). */
export const NOMIC_B2C_MAP = Object.freeze({ low: 0.4, high: 0.8, admission: 0.57 });

export function validateFusionProfile(p: FusionProfile): FusionProfile {
  const fin = (x: number) => Number.isFinite(x);
  if (p.rule !== undefined && p.rule !== 'fused' && p.rule !== 'b2c-map') throw new Error(`CP105r2: unknown rule ${String(p.rule)}`);
  if (p.rule === 'b2c-map' && p.aggregation !== 'lead') throw new Error('CP105r2: the b2c-map rule reads the lead only');
  if (p.aggregation !== 'lead' && p.aggregation !== 'hp' && p.aggregation !== 'cm') throw new Error(`CP105r2: unknown aggregation ${String(p.aggregation)}`);
  if (p.word !== 'linear' && p.word !== 'hinge' && p.word !== 'convex') throw new Error(`CP105r2: unknown word form ${String(p.word)}`);
  if (p.word === 'hinge' && !(fin(p.c0) && p.c0 >= 0 && p.c0 < 1)) throw new Error('CP105r2: hinge c0 must be in [0, 1)');
  if (p.word === 'convex' && !(fin(p.k) && p.k > 0)) throw new Error('CP105r2: convex k must be positive');
  if (!(fin(p.lambda) && p.lambda >= 0)) throw new Error('CP105r2: lambda must be finite and non-negative');
  if (!(fin(p.zFloor) && p.zFloor >= -Z_CLAMP && p.zFloor <= Z_CLAMP)) throw new Error('CP105r2: zFloor out of range');
  if (!(fin(p.map.low) && fin(p.map.high) && p.map.high > p.map.low && fin(p.map.admission))) throw new Error('CP105r2: invalid map');
  if (p.referenceNull && !(fin(p.referenceNull.mu) && fin(p.referenceNull.sigma) && p.referenceNull.sigma > 0)) throw new Error('CP105r2: invalid reference null');
  return p;
}

/** Word evidence W in [0, 1] from coverage. */
export function wordEvidence(profile: FusionProfile, coverage: number | null): number {
  const c = coverage !== null && Number.isFinite(coverage) ? Math.max(0, Math.min(1, coverage)) : 0;
  switch (profile.word) {
    case 'linear': return c;
    case 'hinge': return Math.max(0, c - profile.c0) / (1 - profile.c0);
    case 'convex': return Math.pow(c, profile.k);
  }
}

export interface FusionRowInput {
  coverage: number | null;
  leadCosine: number | null;
  /** The row's current piece cosines in index order (null: no current set; lead alone). */
  pieceCosines: ArrayLike<number> | null;
  /** typeBoost x effectiveConfidence x statusMultiplier. */
  product: number;
  keyword: boolean;
  trigger: boolean;
}

export interface FusionRowScore {
  admitted: boolean;
  final: number;
  word: number;
  /** The z the fused score credited before the floor and clamp (null under fallback or without meaning). */
  meaningZ: number | null;
  cosEff: number | null;
  meaning: RowMeaning;
}

export interface FusionCallScore {
  nulls: CallNulls;
  /** True when the call was scored by the B2c map: no lead null and no reference (disclosed), or the b2c-map rule. */
  fallback: boolean;
  rows: FusionRowScore[];
}

/**
 * CP-stm-105 round 2 test seam only (never production): unit vectors injected from a delivered manifest, standing in for
 * CP-108's active-family read and pieces bulk read (pieces-family contract v1, section 5). The query vector is bound
 * when the adapter is built for one call.
 */
export interface FusionTestVectors {
  /** A label for traces (space ID and manifest hash). */
  readonly space: string;
  /** Lead cosines of the listed rows; rows without an injected lead vector are absent. */
  leadCosines(rows: readonly { id: number }[]): Map<number, number>;
  /** Current piece cosines of the listed rows, in piece-index order; rows without a current set are absent. */
  pieceCosines(rows: readonly { id: number }[]): Map<number, ArrayLike<number>>;
}

/** B2c's mapped score with the profile's map constants (equal to scoreExperiment's coverage profile at nomic's map). */
export function b2cMapped(map: FusionProfile['map'], cosine: number | null, coverage: number | null, product: number): number {
  const s = cosine === null || !Number.isFinite(cosine) ? 0 : Math.min(1, Math.max(0, (cosine - map.low) / (map.high - map.low)));
  const l = coverage !== null && Number.isFinite(coverage) ? coverage : 0;
  return (0.5 * l + 0.5 * s) * Math.pow(product, 0.5);
}

/**
 * Scores one call. `rows` is the call's eligible population (every row the gather scored); the nulls come from it,
 * unless `pooled` supplies a request-level record (a cross-project request's nulls over the union of its projects'
 * eligible rows, computed by `callNulls` over that union). Rows not admitted get final = -Infinity. The caller orders
 * admitted rows by final, then B2c's evidence tie.
 */
export function scoreFusionCall(profile: FusionProfile, rows: readonly FusionRowInput[], pooled?: CallNulls): FusionCallScore {
  const nulls = pooled ?? callNulls(rows, profile.aggregation, profile.referenceNull);
  if (nulls.lead === 'none' || profile.rule === 'b2c-map') {
    return {
      nulls, fallback: true,
      rows: rows.map(r => {
        const meaning = rowMeaning('lead', nulls, r.leadCosine, null);
        const admitted = (r.leadCosine !== null && r.leadCosine >= profile.map.admission) || r.keyword || r.trigger;
        return { admitted, final: admitted ? b2cMapped(profile.map, r.leadCosine, r.coverage, r.product) : -Infinity,
          word: r.coverage ?? 0, meaningZ: null, cosEff: r.leadCosine, meaning };
      }),
    };
  }
  return {
    nulls, fallback: false,
    rows: rows.map(r => {
      const meaning = rowMeaning(profile.aggregation, nulls, r.leadCosine, r.pieceCosines);
      const admitted = (meaning.cosEff !== null && meaning.cosEff >= profile.map.admission) || r.keyword || r.trigger;
      const W = wordEvidence(profile, r.coverage);
      const zc = meaning.z === null ? 0 : Math.min(Z_CLAMP, Math.max(profile.zFloor, meaning.z));
      return { admitted, final: admitted ? Math.sqrt(r.product) * (W + profile.lambda * zc) : -Infinity,
        word: W, meaningZ: meaning.z, cosEff: meaning.cosEff, meaning };
    }),
  };
}

/**
 * CP-stm-114 test seam (never production until adopted): the late-passage lane, design section 3.2.
 * Up to `s` rows, after the page, that are not on this or an earlier page, whose HP meaning winner is a later piece
 * ('rest'), and whose meaning in lead units (cos_eff) reaches the space's admission constant. A row admitted only by a
 * keyword or trigger hit is not a lane row: the lane's label says the entry matched in a later passage. Ordered by the
 * lane profile's fused score (C-H: HP pieces with the hinge, at the page rule's lambda or a fixed lambda), then the
 * caller's tie order. Conditional variant: shown only when the best word coverage among the page rule's admitted rows
 * is below `theta` (theta 1: no admitted row reaches full coverage). Coverage of 1 is computed as a sum divided by
 * itself, so it is exactly 1; the comparison keeps a 1e-9 margin all the same.
 */
export interface LaneConfig {
  readonly profile: FusionProfile;
  readonly s: number;
  /** null: always-on. */
  readonly theta: number | null;
}

export interface LaneSelection {
  shown: boolean;
  /** Best raw word coverage among the page rule's admitted rows (0 when none). */
  maxCoverage: number;
  /** Indices into the call's rows, in lane order. */
  rows: number[];
  /** The lane profile's scores over the call's rows (null when not shown). */
  scores: FusionCallScore | null;
}

export function validateLaneConfig(c: LaneConfig): LaneConfig {
  validateFusionProfile(c.profile);
  if (c.profile.rule === 'b2c-map' || c.profile.aggregation !== 'hp') throw new Error('CP114: the lane orders by an HP fused profile');
  if (c.s !== 1 && c.s !== 2) throw new Error('CP114: lane s must be 1 or 2');
  if (c.theta !== null && !(Number.isFinite(c.theta) && c.theta > 0 && c.theta <= 1)) throw new Error('CP114: lane theta must be null or in (0, 1]');
  return c;
}

export function selectLane(config: LaneConfig, rows: readonly FusionRowInput[], pageAdmitted: ArrayLike<boolean>,
  excluded: ReadonlySet<number>, tie: (a: number, b: number) => number, pooled?: CallNulls): LaneSelection {
  validateLaneConfig(config);
  let maxCoverage = 0;
  for (let i = 0; i < rows.length; i++) {
    const c = rows[i]!.coverage;
    if (pageAdmitted[i] && c !== null && Number.isFinite(c) && c > maxCoverage) maxCoverage = c;
  }
  const shown = config.theta === null || maxCoverage < config.theta - 1e-9;
  if (!shown) return { shown, maxCoverage, rows: [], scores: null };
  const scores = scoreFusionCall(config.profile, rows, pooled);
  if (scores.fallback) return { shown, maxCoverage, rows: [], scores };
  const eligible: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (excluded.has(i)) continue;
    const r = scores.rows[i]!;
    if (r.meaning.source === 'rest' && r.cosEff !== null && r.cosEff >= config.profile.map.admission) eligible.push(i);
  }
  eligible.sort((a, b) => scores.rows[b]!.final - scores.rows[a]!.final || tie(a, b));
  return { shown, maxCoverage, rows: eligible.slice(0, config.s), scores };
}
