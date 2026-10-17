// CP-stm-081 Phase 3 — the held-out seal: a gate every grade read passes BEFORE any IO (CP §4.2 a "held-out metrics are not
// computed until acceptance"; §5 "sealed held-out"; Principal's Phase-3 directive).
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1, machine clock in raw/fix1/receipt.json) — F1: the authority the methods consult is
//   private closure state (primitive mode kind, frozen selected configuration, private ranker/key sets); every exposed descriptor
//   is a deep-frozen copy, so mutating `seal.mode`, `seal.allowedRankers` or `seal.inclusion` neither succeeds nor changes any
//   decision. This is an ordinary-object-mutation guarantee, not an OS sandbox or protection against replacing the module.
//
// Calibration mode reads calibration keys only; acceptance mode must name a valid selected configuration and locks metrics to
// R0 and that configuration. Unknown keys, ungraded reserves, a missing mode or an invalid configuration throw before a byte
// is read. Amendment sources are gated on director-declared keys: a held-only source is deferred in calibration mode without
// being opened; a source mixing splits must be partitioned per call (never "load then filter").
import { STAGE1_RANKERS, type Split, type Stage1RankerId, type AmendmentSource } from './types.js';
import type { Inclusion } from './inclusion.js';

export class SealError extends Error {
  constructor(message: string) { super(message); this.name = 'SealError'; }
}

export const CC_ALPHA_GRID: readonly number[] = [0.3, 0.5, 0.7];
export const CC_LAMBDA_GRID: readonly number[] = [0.5, 1];

export type SelectedConfig =
  | { readonly kind: 'stage1'; readonly ranker: Exclude<Stage1RankerId, 'R0'> }
  | { readonly kind: 'CC'; readonly base: Stage1RankerId; readonly alpha: number; readonly lambda: number; readonly kappa: number }
  | { readonly kind: 'B'; readonly base: Stage1RankerId };

export type Mode = { readonly kind: 'calibration' } | { readonly kind: 'acceptance'; readonly selected: SelectedConfig };

export type KeyClass = 'calibration' | 'held-out' | 'reserve' | 'unknown';

export interface Seal {
  /** Deep-frozen copy of the validated mode. Not consulted by any method. */
  readonly mode: Mode;
  /** Deep-frozen copy of the inclusion. Not consulted by any method. */
  readonly inclusion: Inclusion;
  /** Frozen copy: 'all' in calibration mode; ['R0', <selected label>] in acceptance mode. Not consulted by any method. */
  readonly allowedRankers: readonly string[] | 'all';
  /** The pool list name of the selected configuration's delivered order ('I', …, 'CC', 'B'); null in calibration. */
  readonly selectedLabel: string | null;
  classify(key: string): KeyClass;
  /** Throws SealError before any IO unless `key` may be read now; returns its split. */
  assertReadable(key: string): Split;
  /** Throws SealError unless metrics for `ranker` may be computed in this mode. */
  assertRankerAllowed(ranker: string): void;
  /**
   * Decide on an amendment source from its declared keys, before it is opened: 'readable', or 'deferred-by-seal' (every key
   * is held-out and the mode is calibration — the file is not opened, not hashed). Throws for unknown or reserve keys, and
   * in calibration mode for a source that mixes calibration and held-out keys (it must be partitioned per call).
   */
  amendmentSourceDecision(source: AmendmentSource): 'readable' | 'deferred-by-seal';
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const deepFreeze = <T>(v: T): T => {
  if (typeof v === 'object' && v !== null) { for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k]); Object.freeze(v); }
  return v;
};

/** Validates the configuration an acceptance run names (§4.6 outcome): a Stage-1 ranker other than R0, CC on a grid point, or B. Returns a frozen copy. */
export function validateSelectedConfig(v: unknown): SelectedConfig {
  if (!isObj(v)) throw new SealError('acceptance mode requires a selected configuration object');
  if (v.kind === 'stage1') {
    if (!STAGE1_RANKERS.includes(v.ranker as Stage1RankerId) || v.ranker === 'R0') throw new SealError(`selected Stage-1 ranker must be one of ${STAGE1_RANKERS.filter((r) => r !== 'R0').join(', ')} (got ${String(v.ranker)})`);
    return deepFreeze({ kind: 'stage1', ranker: v.ranker as Exclude<Stage1RankerId, 'R0'> });
  }
  if (v.kind === 'CC') {
    if (!STAGE1_RANKERS.includes(v.base as Stage1RankerId)) throw new SealError(`CC base must be a Stage-1 ranker (got ${String(v.base)})`);
    if (!CC_ALPHA_GRID.includes(v.alpha as number)) throw new SealError(`CC alpha must be one of ${CC_ALPHA_GRID.join(', ')} (got ${String(v.alpha)})`);
    if (!CC_LAMBDA_GRID.includes(v.lambda as number)) throw new SealError(`CC lambda must be one of ${CC_LAMBDA_GRID.join(', ')} (got ${String(v.lambda)})`);
    if (!isFiniteNum(v.kappa) || v.kappa <= 0) throw new SealError(`CC kappa must be a positive finite number (got ${String(v.kappa)})`);
    return deepFreeze({ kind: 'CC', base: v.base as Stage1RankerId, alpha: v.alpha as number, lambda: v.lambda as number, kappa: v.kappa });
  }
  if (v.kind === 'B') {
    if (!STAGE1_RANKERS.includes(v.base as Stage1RankerId)) throw new SealError(`B base must be a Stage-1 ranker (got ${String(v.base)})`);
    return deepFreeze({ kind: 'B', base: v.base as Stage1RankerId });
  }
  throw new SealError(`selected configuration kind must be 'stage1', 'CC' or 'B' (got ${String(v.kind)})`);
}

export const selectedLabelOf = (s: SelectedConfig): string => (s.kind === 'stage1' ? s.ranker : s.kind);

function validateInclusion(inc: unknown): Inclusion {
  if (!isObj(inc)) throw new SealError('inclusion must be an object { calibration, heldOut, reserves }');
  const lists: Array<[string, unknown]> = [['calibration', inc.calibration], ['heldOut', inc.heldOut], ['reserves', inc.reserves]];
  const seen = new Map<string, string>();
  for (const [name, arr] of lists) {
    if (!Array.isArray(arr)) throw new SealError(`inclusion.${name} must be an array of call keys`);
    for (const k of arr) {
      if (typeof k !== 'string' || !k) throw new SealError(`inclusion.${name} holds a non-string key`);
      const prev = seen.get(k);
      if (prev) throw new SealError(`inclusion key ${k} appears in both ${prev} and ${name}`);
      seen.set(k, name);
    }
  }
  if ((inc.calibration as string[]).length === 0 || (inc.heldOut as string[]).length === 0) throw new SealError('inclusion must name at least one calibration and one held-out key');
  return { calibration: [...(inc.calibration as string[])], heldOut: [...(inc.heldOut as string[])], reserves: [...(inc.reserves as string[])] };
}

/** Create the seal. Throws SealError for a missing or malformed mode, an invalid selected configuration, or a malformed inclusion. */
export function createSeal(mode: unknown, inclusion: unknown): Seal {
  if (!isObj(mode)) throw new SealError("mode is required: { kind: 'calibration' } or { kind: 'acceptance', selected }");
  // Private authority: primitives and private sets captured here; nothing exposed is consulted later.
  let kind: 'calibration' | 'acceptance';
  let selected: SelectedConfig | null = null;
  if (mode.kind === 'calibration') kind = 'calibration';
  else if (mode.kind === 'acceptance') { kind = 'acceptance'; selected = validateSelectedConfig(mode.selected); }
  else throw new SealError(`mode.kind must be 'calibration' or 'acceptance' (got ${String(mode.kind)})`);
  const inc = validateInclusion(inclusion);
  const cal = new Set(inc.calibration), held = new Set(inc.heldOut), res = new Set(inc.reserves);
  const selectedLabel = selected ? selectedLabelOf(selected) : null;
  const allowedSet: ReadonlySet<string> | null = selected ? new Set(['R0', selectedLabel as string]) : null;

  const classify = (key: string): KeyClass => (cal.has(key) ? 'calibration' : held.has(key) ? 'held-out' : res.has(key) ? 'reserve' : 'unknown');
  const refuse = (key: string, cls: KeyClass): never => {
    if (cls === 'unknown') throw new SealError(`${key}: not an included call (unknown key) — refused before IO`);
    if (cls === 'reserve') throw new SealError(`${key}: ungraded reserve — refused before IO`);
    throw new SealError(`${key}: held-out — sealed in calibration mode (deferred-by-seal); refused before IO`);
  };
  const exposedMode: Mode = deepFreeze(kind === 'calibration' ? { kind: 'calibration' } : { kind: 'acceptance', selected: selected as SelectedConfig });
  const exposedInclusion = deepFreeze({ calibration: [...inc.calibration], heldOut: [...inc.heldOut], reserves: [...inc.reserves] });
  const exposedAllowed: readonly string[] | 'all' = allowedSet ? Object.freeze([...allowedSet]) : 'all';

  return Object.freeze({
    mode: exposedMode, inclusion: exposedInclusion, allowedRankers: exposedAllowed, selectedLabel, classify,
    assertReadable(key: string): Split {
      if (typeof key !== 'string') throw new SealError('call key must be a string');
      const cls = classify(key);
      if (cls === 'calibration') return 'calibration';
      if (cls === 'held-out' && kind === 'acceptance') return 'held-out';
      return refuse(key, cls);
    },
    assertRankerAllowed(ranker: string): void {
      if (allowedSet === null) return;
      if (!allowedSet.has(ranker)) throw new SealError(`ranker ${ranker}: metrics are locked to [${[...allowedSet].join(', ')}] in acceptance mode (held-out tuning is sealed)`);
    },
    amendmentSourceDecision(source: AmendmentSource): 'readable' | 'deferred-by-seal' {
      if (!isObj(source) || typeof source.file !== 'string' || !Array.isArray(source.call_keys) || source.call_keys.length === 0) throw new SealError('amendment source must declare { file, call_keys[] } (director-known keys) before it can be opened');
      const classes = source.call_keys.map((k) => [k, classify(k)] as const);
      for (const [k, cls] of classes) if (cls === 'unknown' || cls === 'reserve') refuse(k, cls);
      if (kind === 'acceptance') return 'readable';
      const heldKeys = classes.filter(([, c]) => c === 'held-out').map(([k]) => k);
      if (heldKeys.length === 0) return 'readable';
      if (heldKeys.length === classes.length) return 'deferred-by-seal';
      throw new SealError(`amendment source ${source.file} mixes calibration and held-out keys (${heldKeys.join(', ')} held-out): partition it per call before calibration mode can read any of it`);
    },
  });
}
