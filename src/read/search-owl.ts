/**
 * CP-stm-114 v0.4 section 3 (test build only; the compiled search default is unchanged): OWL, the single-stage
 * window-based page rule with its holder lane and exact route.
 *
 * - Windows (3.1): header H(e) = tokens of title, summary, subject identifier, section, tags, triggers, plus the entry's
 *   own `id#<project>#<n>` / `id#<n>`. Spans: a short entry's content; a long entry's head span (tq1: content cut to
 *   2,048 UTF-16 units, lone surrogates removed) and CP-101's balanced pieces (CHUNKER_VERSION 2). Windows: head,
 *   single pieces 1..n-1 and pair windows (pieces k, k+1; k = 0..n-2). W = h(max window coverage), h(c) = max(0, c - c0)
 *   / (1 - c0). Window order for ties: head, then by starting piece k, single before pair at the same k (pair 0, single 1,
 *   pair 1, single 2, ...); a later window replaces the best only when strictly greater.
 * - Identifier tokens (3.1 table): recognised on the raw text before any punctuation stripping, lower-cased, opaque,
 *   never stemmed, added beside today's tokens. Only OWL uses them; `queryTerms`/`textTokens` are unchanged.
 * - IDF: today's idfOf, with document frequency counted over entries' whole OWL token sets (header and every span).
 * - Page score (3.2): S = W + lambda * (z0 + wP * P); z0 = clamp((cos - muL) / sigmaL, 0, 8) under the call's robust
 *   lead null (search-meaning.ts callNulls: blended toward sigma_ref below 100 leads), optional sigmaL floor;
 *   P = clamp(ln pi / z*_N, -0.3, +0.1), z*_N = Phi^-1(1 - 1 / max(N, 20)). Ties: evidenceTie.
 * - Admission (3.3): lead cos >= t, an FTS keyword hit, a trigger, or a query term among summary/subject tokens.
 * - Holder lane (3.4): long eligible rows with a current pieces set, not on this or an earlier page; z_R = max piece
 *   z (pieces 1..n-1, call's piece null); z~_R = cmZ(z_R, n - 1); holder iff z~_R > z_L (raw head z); admission
 *   mu_L + sigma_L * z~_R >= t; order Lambda = W + lambda * (clamp(z~_R, 0, 8) + wP * P), then evidenceTie; s = ceil(Ps / 5).
 * - Exact route (3.5): a whole-query CP identifier or double-quoted literal; boundary-respecting case-insensitive
 *   matches; title/subject/summary matches first, then body; within each by W, then entry ID ascending; no lane.
 *
 * Pure (no database, clock or randomness). The offline harness imports this module, so built and offline share it.
 * Author: Associate-Opus (CP-114 build stream A, ses_e7a4f5caeffenVWT5xlssrDCTD) 2026-10-28
 */
import { idfOf, queryTerms, textTokens, type Idf } from './search-coverage.js';
import { callNulls, cmZ, zFromLogCdf, Z_CLAMP, type CallNulls, type NullRow } from './search-meaning.js';
import { splitBalancedSpans as sharedBalancedSpans } from '../embedding/text-spans.js';

const OWL_CHUNK_MAX_UNITS = 2048;
// CP-108 and OWL must use one chunker; keep the frozen 2,048-unit invocation explicit.
const splitBalancedSpans = (content: string) => sharedBalancedSpans(content, OWL_CHUNK_MAX_UNITS);

// ---------- parameters and ablation switches ----------

export interface OwlSwitches {
  /** Holder lane (ablation 1 'no-lane'). */
  readonly lane: boolean;
  /** Windows; false = whole-entry coverage (ablation 2 'whole-entry'). */
  readonly windows: boolean;
  /** Pair windows (ablation 3 'single-windows'). */
  readonly pairWindows: boolean;
  /** Header (summary/subject) admission (ablation 5 'no-header-admission'). */
  readonly headerAdmission: boolean;
  /** Joined identifier tokens in the query (ablation 6 'no-id-tokens'). */
  readonly idTokens: boolean;
  /** Exact route (ablation 7 'no-exact-route'). */
  readonly exactRoute: boolean;
}
export const OWL_ABLATIONS = ['no-lane', 'whole-entry', 'single-windows', 'wp0', 'no-header-admission', 'no-id-tokens', 'no-exact-route'] as const;
export type OwlAblation = typeof OWL_ABLATIONS[number];
export const OWL_ALL_ON: OwlSwitches = Object.freeze({ lane: true, windows: true, pairWindows: true, headerAdmission: true, idTokens: true, exactRoute: true });

export interface OwlParams {
  readonly lambda: number;
  readonly c0: number;
  readonly wP: number;
  /** null: no floor; otherwise sigma_L >= sigmaFloor * reference.sigma (CP 3.13: 0.5), page and lane. */
  readonly sigmaFloor: number | null;
  /** The space's admission constant t (3.9). */
  readonly t: number;
  /** The space's reference location and scale (3.9: mu_ref, sigma_ref). */
  readonly reference: { readonly mu: number; readonly sigma: number };
  readonly switches: OwlSwitches;
  /** IDF population: 'population' (today's B2c P: active rows before request filters; default) or 'eligible' (the call's rows). */
  readonly idfScope?: 'population' | 'eligible';
}

/** Parameters for one ablation of a base point (4.6): one part changes; 'wp0' sets wP = 0. */
export function owlAblate(p: OwlParams, ablation: OwlAblation | null): OwlParams {
  if (ablation === null) return p;
  const s = { ...p.switches };
  switch (ablation) {
    case 'no-lane': s.lane = false; break;
    case 'whole-entry': s.windows = false; break;
    case 'single-windows': s.pairWindows = false; break;
    case 'wp0': return { ...p, wP: 0 };
    case 'no-header-admission': s.headerAdmission = false; break;
    case 'no-id-tokens': s.idTokens = false; break;
    case 'no-exact-route': s.exactRoute = false; break;
    default: throw new Error(`CP114 OWL: unknown ablation ${String(ablation)}`);
  }
  return { ...p, switches: Object.freeze(s) };
}

export function validateOwlParams(p: OwlParams): OwlParams {
  const fin = (x: number) => Number.isFinite(x);
  if (!(fin(p.lambda) && p.lambda >= 0)) throw new Error('CP114 OWL: lambda must be finite and non-negative');
  if (!(fin(p.c0) && p.c0 >= 0 && p.c0 < 1)) throw new Error('CP114 OWL: c0 must be in [0, 1)');
  if (!(fin(p.wP) && p.wP >= 0)) throw new Error('CP114 OWL: wP must be finite and non-negative');
  if (p.sigmaFloor !== null && !(fin(p.sigmaFloor) && p.sigmaFloor > 0)) throw new Error('CP114 OWL: sigmaFloor must be null or positive');
  if (!fin(p.t)) throw new Error('CP114 OWL: t must be finite');
  if (!(fin(p.reference.mu) && fin(p.reference.sigma) && p.reference.sigma > 0)) throw new Error('CP114 OWL: invalid reference');
  if (p.idfScope !== undefined && p.idfScope !== 'population' && p.idfScope !== 'eligible') throw new Error('CP114 OWL: idfScope');
  for (const k of Object.keys(OWL_ALL_ON)) if (typeof (p.switches as unknown as Record<string, unknown>)[k] !== 'boolean') throw new Error(`CP114 OWL: switch ${k}`);
  return p;
}

// ---------- identifier tokens (3.1) ----------

const ID_PATTERNS: readonly { re: RegExp; emit: (m: RegExpExecArray) => string[] }[] = [
  // CP identifier: CP-?(?:[a-z]{2,5}-?)?\d{2,4} -> cp#<n> (leading zeros stripped), plus cp#<code>#<n> with a code
  { re: /(?<![a-z0-9])cp-?(?:([a-z]{2,5})-?)?(\d{2,4})(?![a-z0-9])/g,
    emit: m => { const n = stripZeros(m[2]!); return m[1] ? [`cp#${n}`, `cp#${m[1]}#${n}`] : [`cp#${n}`]; } },
  // qualified entry ID [a-z][a-z0-9-]*:\d+, and a bare :\d+ -> id#<project>#<n> and id#<n>
  { re: /(?<![a-z0-9-])([a-z][a-z0-9-]*)?:(\d+)(?![a-z0-9])/g,
    emit: m => { const n = stripZeros(m[2]!); return m[1] ? [`id#${m[1]}#${n}`, `id#${n}`] : [`id#${n}`]; } },
  // versioned name v?\d+(?:\.\d+)+ -> ver#<digits and dots>
  { re: /(?<![a-z0-9.])v?(\d+(?:\.\d+)+)(?![a-z0-9]|\.\d)/g, emit: m => [`ver#${m[1]}`] },
  // the table's own example b11811 -> ver#b11811 (a build number; not covered by the written pattern; reading R-7).
  // Owner's R-7 decision (2026-10-29, before any OWL result): build numbers only, b + at least four digits, so that
  // short labels such as B2 or B3 (sets, stages) are not read as versions.
  { re: /(?<![a-z0-9])b(\d{4,})(?![a-z0-9])/g, emit: m => [`ver#b${m[1]}`] },
  // code identifier [a-z][a-z0-9]*(?:_[a-z0-9]+)+ -> the whole snake_case string
  { re: /(?<![a-z0-9_])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![a-z0-9_])/g, emit: m => [m[0]] },
];
function stripZeros(d: string): string { return d.replace(/^0+(?=\d)/, ''); }

/** The joined identifier tokens of a text, in order of first appearance (opaque, lower-cased, unstemmed). */
export function owlJoinedTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  const s = text.toLowerCase();
  const found: { at: number; order: number; toks: string[] }[] = [];
  ID_PATTERNS.forEach((p, order) => {
    const re = new RegExp(p.re.source, p.re.flags);
    for (let m = re.exec(s); m; m = re.exec(s)) { found.push({ at: m.index, order, toks: p.emit(m) }); if (m[0].length === 0) re.lastIndex++; }
  });
  found.sort((a, b) => a.at - b.at || a.order - b.order);
  const out: string[] = [], seen = new Set<string>();
  for (const f of found) for (const t of f.toks) if (!seen.has(t)) { seen.add(t); out.push(t); }
  return out;
}

/** OWL's tokens of a text: today's tokens plus the joined identifier tokens. */
export function owlTokens(text: string | null | undefined): Set<string> {
  const out = textTokens(text ?? '');
  for (const t of owlJoinedTokens(text)) out.add(t);
  return out;
}

/** The query's terms: today's queryTerms (parts: split, stop list, stemming), then the joined tokens when enabled. */
export function owlQueryTerms(query: string, idTokens: boolean): string[] {
  const terms = queryTerms(query);
  if (!idTokens) return terms;
  const seen = new Set(terms);
  for (const t of owlJoinedTokens(query)) if (!seen.has(t)) { seen.add(t); terms.push(t); }
  return terms;
}

/** An entry's own identity tokens: n is the entry_id suffix (never the row id); project is its home's name. */
export function owlOwnIdTokens(project: string, entryId: string): string[] {
  const n = stripZeros(entryId.slice(entryId.lastIndexOf(':') + 1));
  if (!/^\d+$/.test(n)) return [];
  return [`id#${project.toLowerCase()}#${n}`, `id#${n}`];
}

// ---------- entry windows (3.1, 3.10) ----------

export interface OwlEntryText {
  entry_id: string;
  title: string | null;
  /** compact_summary */
  summary: string | null;
  /** subject_id */
  subject: string | null;
  section: string | null;
  tags: string | null;
  triggers: string | null;
  content: string;
}

/** The scorer needs membership and iteration, not mutable JavaScript Sets. */
export interface OwlTerms extends Iterable<string> { readonly size: number; has(term: string): boolean }
export interface OwlEntryModel {
  long: boolean;
  header: OwlTerms;
  /** Header-admission tokens: summary and subject. */
  summarySubject: OwlTerms;
  /** The head span's tokens: content (short) or tq1 (long). */
  head: OwlTerms;
  /** Long only: balanced pieces 0..n-1. */
  pieces: OwlTerms[];
  spans: { start: number; end: number }[];
  /** header and every span (IDF; whole-entry coverage). */
  whole: OwlTerms;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** CP-108 2.1 tq1: content cut to its first 2,048 UTF-16 units, then lone surrogates removed. */
export function owlLeadText(content: string): string { return content.substring(0, OWL_CHUNK_MAX_UNITS).replace(LONE_SURROGATE, ''); }

export function owlEntryModel(e: OwlEntryText, project: string): OwlEntryModel {
  const header = new Set<string>();
  for (const f of [e.title, e.summary, e.subject, e.section, e.tags, e.triggers]) for (const t of owlTokens(f)) header.add(t);
  for (const t of owlOwnIdTokens(project, e.entry_id)) header.add(t);
  const summarySubject = owlTokens(e.summary);
  for (const t of owlTokens(e.subject)) summarySubject.add(t);
  const content = e.content ?? '';
  const long = content.length > OWL_CHUNK_MAX_UNITS;
  const head = owlTokens(long ? owlLeadText(content) : content);
  const spans = long ? splitBalancedSpans(content).map(s => ({ start: s.start, end: s.end })) : [];
  const pieces = spans.map(s => owlTokens(content.slice(s.start, s.end)));
  const whole = new Set<string>(header);
  for (const t of head) whole.add(t);
  for (const p of pieces) for (const t of p) whole.add(t);
  return { long, header, summarySubject, head, pieces, spans, whole };
}

/** In-process window cache, keyed by (database identity, entry_id, version, header hash) (3.10). */
export class OwlWindowCache {
  private readonly map = new Map<string, OwlEntryModel>();
  hits = 0; misses = 0; clears = 0;
  /** Bounded: at `limit` entries the cache is cleared (test build; stale keys from edited entries never accumulate). */
  constructor(readonly limit = 40000) {}
  static key(db: string, e: Omit<OwlEntryText, 'content'>, version: number): string {
    return `${db}|${e.entry_id}|${version}|${JSON.stringify([e.title, e.summary, e.subject, e.section, e.tags, e.triggers])}`;
  }
  get(key: string): OwlEntryModel | undefined { const m = this.map.get(key); if (m) this.hits++; return m; }
  set(key: string, model: OwlEntryModel): void { this.misses++; if (this.map.size >= this.limit) { this.map.clear(); this.clears++; } this.map.set(key, model); }
  get size(): number { return this.map.size; }
}

/** IDF over a population's whole OWL token sets (entries, never windows), for the given terms. */
export function owlIdf(terms: readonly string[], population: readonly OwlEntryModel[]): Idf {
  const df = new Map<string, number>();
  for (const m of population) for (const t of terms) if (m.whole.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  return { n: population.length, df };
}

export type OwlWindowKind = 'head' | 'single' | 'pair' | 'whole';
export interface OwlCoverage { cov: number; kind: OwlWindowKind; /** starting piece (single/pair); -1 for head/whole */ piece: number }

// R2b computation-only revision (Partner-Opus ses_e7a594437ffeiC1kFZoLCdRpBF 2026-10-29): owlCoverage visits only the query
// terms present in the entry's whole set. Header, head and every piece are subsets of `whole`, so an absent term adds nothing
// to any window; the present terms are summed in the same ascending index order, so every sum, comparison and result is the
// one the full loop gives. Reused scratch (JX: present-term indices; PM: piece masks) replaces per-row allocation.
let JX = new Int32Array(64), PM = new Int32Array(64);
/** Present-term count left by the last owlCoverage call (-1: not computed); read by owlScoreRow for header admission. */
let JN = -1;
const J_MAX = 30;

/** The last coverInto result (no per-row result object). */
let CV = 0, CK: OwlWindowKind = 'head', CP = -1;
/** Sum of the weights of the present terms whose bits are set, in ascending original index order. */
function sumMask(mask: number, nJ: number, w: Float64Array): number {
  let s = 0;
  for (let j = 0; j < nJ; j++) if ((mask >>> j) & 1) s += w[JX[j]!]!;
  return s;
}
function coverInto(m: OwlEntryModel, terms: readonly string[], w: Float64Array, den: number, sw: OwlSwitches): void {
  JN = -1;
  if (den <= 0) { CV = 0; CK = sw.windows ? 'head' : 'whole'; CP = -1; return; }
  const nT = terms.length;
  if (!sw.windows) { const c = owlCoverageFull(m, terms, w, den, sw); CV = c.cov; CK = c.kind; CP = c.piece; return; }
  if (JX.length < nT) JX = new Int32Array(nT);
  let nJ = 0;
  for (let i = 0; i < nT; i++) if (m.whole.has(terms[i]!)) JX[nJ++] = i;
  if (nJ > J_MAX) { const c = owlCoverageFull(m, terms, w, den, sw); CV = c.cov; CK = c.kind; CP = c.piece; return; }
  JN = nJ;
  if (nJ === 0) { CV = 0 / den; CK = 'head'; CP = -1; return; }
  let hMask = 0, num = 0;
  for (let j = 0; j < nJ; j++) {
    const i = JX[j]!, t = terms[i]!, inH = m.header.has(t);
    if (inH) hMask |= 1 << j;
    if (inH || m.head.has(t)) num += w[i]!;
  }
  let cov = num / den, kind: OwlWindowKind = 'head', piece = -1;
  const n = m.pieces.length;
  if (m.long && n >= 2) {
    if (PM.length < n) PM = new Int32Array(n);
    for (let k = 0; k < n; k++) {
      const p = m.pieces[k]!;
      let mk = 0;
      for (let j = 0; j < nJ; j++) if (p.has(terms[JX[j]!]!)) mk |= 1 << j;
      PM[k] = mk;
    }
    for (let k = 0; k < n; k++) {
      if (k >= 1) { const c = sumMask(hMask | PM[k]!, nJ, w) / den; if (c > cov) { cov = c; kind = 'single'; piece = k; } }
      if (sw.pairWindows && k <= n - 2) { const c = sumMask(hMask | PM[k]! | PM[k + 1]!, nJ, w) / den; if (c > cov) { cov = c; kind = 'pair'; piece = k; } }
    }
  }
  CV = cov; CK = kind; CP = piece;
}

/** Max window coverage and the window that supplied it (3.1). */
export function owlCoverage(m: OwlEntryModel, terms: readonly string[], w: Float64Array, den: number, sw: OwlSwitches): OwlCoverage {
  coverInto(m, terms, w, den, sw);
  return { cov: CV, kind: CK, piece: CP };
}

// ---------- R2b: precomputed term presence (computation only) ----------
// Scoring a call probes each row's token Sets for every query term; on a cold CPU cache those scattered probes dominate. A caller
// holding a term index may instead pass, per row, the query terms present in its `whole` set (ascending term index) with an
// occurrence mask computed from the same model's Sets by owlOccurrence. Coverage and header admission then read the masks: the
// same memberships, the same present terms in the same order, so every sum and result is the probing path's.
/** Occurrence bits: header, head, summary/subject, then piece k at bit OWL_OCC_PIECE + k for k < OWL_OCC_MAX_PIECES. */
export const OWL_OCC_HEADER = 1, OWL_OCC_HEAD = 2, OWL_OCC_SUMSUBJ = 4, OWL_OCC_PIECE = 3, OWL_OCC_MAX_PIECES = 28;
/** Where token t occurs in the model (t is in `whole`); piece bits only when the model has at most OWL_OCC_MAX_PIECES pieces. */
export function owlOccurrence(m: OwlEntryModel, t: string): number {
  let o = (m.header.has(t) ? OWL_OCC_HEADER : 0) | (m.head.has(t) ? OWL_OCC_HEAD : 0) | (m.summarySubject.has(t) ? OWL_OCC_SUMSUBJ : 0);
  if (m.pieces.length <= OWL_OCC_MAX_PIECES) for (let k = 0; k < m.pieces.length; k++) if (m.pieces[k]!.has(t)) o |= 1 << (OWL_OCC_PIECE + k);
  return o;
}
/** Per call row i (CSR): entries start[i]..start[i+1]-1 give the present term indices (ascending) and their occurrence masks. */
export interface OwlPresence { start: Int32Array; term: Int32Array; occ: Int32Array }
/** coverInto from presence; returns false (nothing set) when the probing path must be used instead. */
function coverFromPresence(m: OwlEntryModel, w: Float64Array, den: number, sw: OwlSwitches, pr: OwlPresence, i: number): boolean {
  if (den <= 0 || !sw.windows) return false;
  const a = pr.start[i]!, nJ = pr.start[i + 1]! - a;
  if (nJ > J_MAX) return false;
  JN = nJ;
  if (JX.length < nJ) JX = new Int32Array(Math.max(64, nJ));
  if (nJ === 0) { CV = 0 / den; CK = 'head'; CP = -1; return true; }
  let hMask = 0, num = 0;
  for (let j = 0; j < nJ; j++) {
    const o = pr.occ[a + j]!, ti = pr.term[a + j]!;
    JX[j] = ti;
    if (o & OWL_OCC_HEADER) hMask |= 1 << j;
    if (o & (OWL_OCC_HEADER | OWL_OCC_HEAD)) num += w[ti]!;
  }
  let cov = num / den, kind: OwlWindowKind = 'head', piece = -1;
  const n = m.pieces.length;
  if (m.long && n >= 2) {
    if (PM.length < n) PM = new Int32Array(n);
    if (n <= OWL_OCC_MAX_PIECES) {
      for (let k = 0; k < n; k++) { const bit = 1 << (OWL_OCC_PIECE + k); let mk = 0; for (let j = 0; j < nJ; j++) if (pr.occ[a + j]! & bit) mk |= 1 << j; PM[k] = mk; }
    } else {
      for (let k = 0; k < n; k++) { const p = m.pieces[k]!; let mk = 0; for (let j = 0; j < nJ; j++) if (p.has(TERMS![JX[j]!]!)) mk |= 1 << j; PM[k] = mk; }
    }
    for (let k = 0; k < n; k++) {
      if (k >= 1) { const c = sumMask(hMask | PM[k]!, nJ, w) / den; if (c > cov) { cov = c; kind = 'single'; piece = k; } }
      if (sw.pairWindows && k <= n - 2) { const c = sumMask(hMask | PM[k]! | PM[k + 1]!, nJ, w) / den; if (c > cov) { cov = c; kind = 'pair'; piece = k; } }
    }
  }
  CV = cov; CK = kind; CP = piece;
  return true;
}
/** The call's terms, for the >OWL_OCC_MAX_PIECES fallback inside coverFromPresence (set by owlScoreCall). */
let TERMS: readonly string[] | null = null;

/** The full loop (the 94b39ce3 algorithm), kept for whole-entry coverage and for queries with more than J_MAX present terms. */
function owlCoverageFull(m: OwlEntryModel, terms: readonly string[], w: Float64Array, den: number, sw: OwlSwitches): OwlCoverage {
  const nT = terms.length;
  if (!sw.windows) {
    let num = 0;
    for (let i = 0; i < nT; i++) if (m.whole.has(terms[i]!)) num += w[i]!;
    return { cov: num / den, kind: 'whole', piece: -1 };
  }
  const inH = new Uint8Array(nT);
  for (let i = 0; i < nT; i++) inH[i] = m.header.has(terms[i]!) ? 1 : 0;
  let num = 0;
  for (let i = 0; i < nT; i++) if (inH[i] || m.head.has(terms[i]!)) num += w[i]!;
  let best: OwlCoverage = { cov: num / den, kind: 'head', piece: -1 };
  const n = m.pieces.length;
  if (!m.long || n < 2) return best;
  const inP: Uint8Array[] = m.pieces.map(p => { const b = new Uint8Array(nT); for (let i = 0; i < nT; i++) b[i] = p.has(terms[i]!) ? 1 : 0; return b; });
  const consider = (kind: 'single' | 'pair', k: number) => {
    let s = 0;
    const a = inP[k]!, b = kind === 'pair' ? inP[k + 1]! : null;
    for (let i = 0; i < nT; i++) if (inH[i] || a[i] || (b && b[i])) s += w[i]!;
    const c = s / den;
    if (c > best.cov) best = { cov: c, kind, piece: k };
  };
  for (let k = 0; k < n; k++) {
    if (k >= 1) consider('single', k);
    if (sw.pairWindows && k <= n - 2) consider('pair', k);
  }
  return best;
}

/** The span a winning window delivers (3.6): null for the head (CP-099's own passage choice). */
export function owlWindowSpan(m: OwlEntryModel, c: OwlCoverage): { start: number; end: number } | null {
  if (c.kind === 'single') return { start: m.spans[c.piece]!.start, end: m.spans[c.piece]!.end };
  if (c.kind === 'pair') return { start: m.spans[c.piece]!.start, end: m.spans[c.piece + 1]!.end };
  return null;
}

// ---------- exact route (3.5) ----------

const BOUNDARY_BEFORE = '(?<![A-Za-z0-9])', BOUNDARY_AFTER = '(?![A-Za-z0-9])';
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The exact route's needle, when the whole query is covered by syntax; otherwise null. */
export function owlExactNeedle(query: string): { kind: 'cp' | 'literal'; re: RegExp; quick: RegExp } | null {
  const q = query.trim();
  if (/^CP-(?:[a-z]{2,5}-)?\d{2,4}$/i.test(q)) return { kind: 'cp', re: new RegExp(`${BOUNDARY_BEFORE}${escapeRe(q)}${BOUNDARY_AFTER}`, 'i'), quick: new RegExp(escapeRe(q), 'i') };
  const m = /^"([^"]+)"$/.exec(q);
  if (m) {
    const words = m[1]!.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    const core = words.map(escapeRe).join('\\s+');
    return { kind: 'literal', re: new RegExp(`${BOUNDARY_BEFORE}${core}${BOUNDARY_AFTER}`, 'i'), quick: new RegExp(core, 'i') };
  }
  return null;
}

/**
 * 1: matched in title, subject or summary; 2: matched only in the body; 0: no match. `quick` (R2b, computation only) is the
 * needle without its zero-width boundary assertions: every match of `re` contains a match of `quick` at the same place, so a
 * field `quick` rejects cannot match `re`; the boundary-checked `re` still decides every field `quick` accepts.
 */
export function owlExactGroup(re: RegExp, e: OwlEntryText, quick?: RegExp): 0 | 1 | 2 {
  for (const f of [e.title, e.subject, e.summary]) if (f && (!quick || quick.test(f)) && re.test(f)) return 1;
  return e.content && (!quick || quick.test(e.content)) && re.test(e.content) ? 2 : 0;
}

/** Stable entry ID order: the ID's prefix as text, then its numeric suffix. */
export function owlEntryIdOrder(a: string, b: string): number {
  const ia = a.lastIndexOf(':'), ib = b.lastIndexOf(':');
  const pa = a.slice(0, ia), pb = b.slice(0, ib);
  if (pa !== pb) return pa < pb ? -1 : 1;
  const na = Number(a.slice(ia + 1)), nb = Number(b.slice(ib + 1));
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------- page score (3.2, 3.3, 3.7) ----------

export interface OwlRowInput {
  text: OwlEntryText;
  model: OwlEntryModel;
  modifiedAt: string;
  lead: number | null;
  /** Current piece cosines in index order (aligned with model.spans), or null (no current set, or replay lead-only). */
  pieces: ArrayLike<number> | null;
  /** pi: TYPE_BOOSTS x effectiveConfidence x statusMultiplier */
  product: number;
  keyword: boolean;
  trigger: boolean;
}

export interface OwlRowScore {
  admitted: boolean;
  viaLead: boolean; viaKeyword: boolean; viaTrigger: boolean; viaHeader: boolean;
  covMax: number; kind: OwlWindowKind; piece: number;
  W: number;
  /** (cos - muL) / sigmaL under the page's sigma (floor applied when on); null without a lead. */
  zRaw: number | null;
  z0: number;
  lnpi: number | null;
  P: number;
  S: number;
}

export interface OwlCallState {
  terms: string[];
  weights: Float64Array;
  den: number;
  nulls: CallNulls;
  muL: number;
  sigmaL: number;
  N: number;
  zStarN: number;
  meaning: boolean;
}

/** The call's (or request's pooled) nulls: lead and piece, blended toward the reference below the floors. */
export function owlNulls(rows: readonly NullRow[], reference: { mu: number; sigma: number }): CallNulls {
  return callNulls(rows, 'hp', reference);
}

export function owlZStar(N: number): number { return zFromLogCdf(Math.log1p(-1 / Math.max(N, 20))); }

export function owlState(params: OwlParams, query: string, idf: Idf, nulls: CallNulls, N: number, meaning: boolean): OwlCallState {
  const terms = owlQueryTerms(query, params.switches.idTokens);
  const weights = Float64Array.from(terms, t => idfOf(idf, t));
  let den = 0;
  for (const x of weights) den += x;
  let sigmaL = nulls.sigma_lead;
  if (!(sigmaL > 0) || !Number.isFinite(sigmaL)) sigmaL = params.reference.sigma; // sigma <= 0 guard (search-meaning also guards)
  if (params.sigmaFloor !== null) sigmaL = Math.max(sigmaL, params.sigmaFloor * params.reference.sigma);
  const muL = Number.isFinite(nulls.mu_lead) ? nulls.mu_lead : params.reference.mu;
  return { terms, weights, den, nulls, muL, sigmaL, N, zStarN: owlZStar(N), meaning };
}

export function owlPrior(product: number, zStarN: number): { lnpi: number | null; P: number } {
  if (!(product > 0) || !Number.isFinite(product)) return { lnpi: null, P: -0.3 }; // reading 5: pi <= 0 -> P at the clamp floor
  const lnpi = Math.log(product);
  return { lnpi, P: Math.max(-0.3, Math.min(0.1, lnpi / zStarN)) };
}

export function owlScoreRow(params: OwlParams, st: OwlCallState, r: OwlRowInput): OwlRowScore {
  // R2b: coverInto leaves its result in CV/CK/CP (no result object) and the present terms in JX/JN; owlPrior is inlined, same arithmetic.
  coverInto(r.model, st.terms, st.weights, st.den, params.switches);
  let viaHeader = false;
  // summarySubject is a subset of the header, itself a subset of `whole`: when owlCoverage left the present terms, only they can match.
  if (params.switches.headerAdmission) {
    if (JN >= 0) { for (let j = 0; j < JN; j++) if (r.model.summarySubject.has(st.terms[JX[j]!]!)) { viaHeader = true; break; } }
    else for (const t of st.terms) if (r.model.summarySubject.has(t)) { viaHeader = true; break; }
  }
  return rowScore(params, st, r, viaHeader);
}

/** The row's score from the coverage left in CV/CK/CP and its header-admission flag. */
function rowScore(params: OwlParams, st: OwlCallState, r: OwlRowInput, viaHeader: boolean): OwlRowScore {
  const covMax = CV, kind = CK, piece = CP;
  const W = Math.max(0, covMax - params.c0) / (1 - params.c0);
  const lead = st.meaning && r.lead !== null && Number.isFinite(r.lead) ? r.lead : null;
  const zRaw = lead === null ? null : (lead - st.muL) / st.sigmaL;
  const z0 = zRaw === null ? 0 : Math.min(Z_CLAMP, Math.max(0, zRaw));
  let lnpi: number | null, P: number;
  if (!(r.product > 0) || !Number.isFinite(r.product)) { lnpi = null; P = -0.3; }
  else { lnpi = Math.log(r.product); P = Math.max(-0.3, Math.min(0.1, lnpi / st.zStarN)); }
  const viaLead = lead !== null && lead >= params.t;
  const admitted = viaLead || r.keyword || r.trigger || viaHeader;
  return { admitted, viaLead, viaKeyword: r.keyword, viaTrigger: r.trigger, viaHeader, covMax, kind, piece,
    W, zRaw, z0, lnpi, P, S: W + params.lambda * (z0 + params.wP * P) };
}

/** owlScoreRow from precomputed presence; the probing path whenever coverFromPresence declines. */
function scoreRowWith(params: OwlParams, st: OwlCallState, r: OwlRowInput, pr: OwlPresence, i: number): OwlRowScore {
  if (!coverFromPresence(r.model, st.weights, st.den, params.switches, pr, i)) return owlScoreRow(params, st, r);
  let viaHeader = false;
  if (params.switches.headerAdmission) for (let e = pr.start[i]!; e < pr.start[i + 1]!; e++) if (pr.occ[e]! & OWL_OCC_SUMSUBJ) { viaHeader = true; break; }
  return rowScore(params, st, r, viaHeader);
}

// ---------- holder lane (3.4) ----------

export interface OwlLaneCandidate {
  index: number;
  zR: number; zTilde: number; zL: number | null; cosEff: number;
  /** best piece (1..n-1; ties to the lowest) */
  best: number;
  n: number;
  Lambda: number;
}

export function owlLaneSize(pageSize: number): number { return Math.max(1, Math.ceil(pageSize / 5)); }

/** Lane candidates (holders admitted by cos_eff >= t) among rows not in `excluded`, in lane order. */
export function owlLaneCandidates(params: OwlParams, st: OwlCallState, rows: readonly OwlRowInput[], scores: readonly OwlRowScore[],
  excluded: ReadonlySet<number>): { candidates: OwlLaneCandidate[]; lackingCurrentSet: number; spanMismatch: number } {
  const out: OwlLaneCandidate[] = [];
  let lacking = 0, mismatch = 0;
  if (!params.switches.lane || !st.meaning || st.nulls.piece !== 'ok') return { candidates: out, lackingCurrentSet: 0, spanMismatch: 0 };
  const muP = st.nulls.mu_piece, sP = st.nulls.sigma_piece;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!r.model.long) continue;
    if (!r.pieces || r.pieces.length < 2) { lacking++; continue; }
    if (r.pieces.length !== r.model.spans.length) { mismatch++; continue; }
    if (excluded.has(i)) continue;
    const n = r.pieces.length;
    let best = 1, zR = (r.pieces[1]! - muP) / sP;
    for (let k = 2; k < n; k++) { const z = (r.pieces[k]! - muP) / sP; if (z > zR) { zR = z; best = k; } }
    const zTilde = cmZ(zR, n - 1);
    const zL = r.lead !== null && Number.isFinite(r.lead) ? (r.lead - st.muL) / st.sigmaL : null;
    if (zL !== null && !(zTilde > zL)) continue;
    const cosEff = st.muL + st.sigmaL * zTilde;
    if (!(cosEff >= params.t)) continue;
    const s = scores[i]!;
    out.push({ index: i, zR, zTilde, zL, cosEff, best, n, Lambda: s.W + params.lambda * (Math.min(Z_CLAMP, Math.max(0, zTilde)) + params.wP * s.P) });
  }
  return { candidates: out, lackingCurrentSet: lacking, spanMismatch: mismatch };
}

// ---------- one call ----------

export type OwlTie = (a: { modified_at: string; entry_id: string }, b: { modified_at: string; entry_id: string }) => number;

export interface OwlCallInput {
  params: OwlParams;
  query: string;
  rows: readonly OwlRowInput[];
  idf: Idf;
  /** Pooled request nulls (cross-project); absent: the call's own. */
  nulls?: CallNulls;
  /** Pooled request N; absent: rows.length. */
  N?: number;
  meaning: boolean;
  /** Request-level exact decision (cross-project); absent: decided from this call's own matches. */
  exactMode?: 'exact' | 'ordinary';
  /** offset + page size: rows before this position are on this or an earlier page. */
  pageEnd: number;
  /** lane size s; 0 = report candidates only (cross-project merge) */
  laneSize: number;
  tie: OwlTie;
  /** Build-stage profiler mark (test seam): called with a component name as each step ends; the caller owns the clock. */
  lap?: (name: string) => void;
  /** R2b: the rows' present query terms with occurrence masks (owlOccurrence), aligned with `rows`; absent: probe the models. */
  presence?: OwlPresence;
}

export interface OwlCallResult {
  state: OwlCallState;
  scores: OwlRowScore[];
  /** 'exact': exact route taken; 'fallthrough': covered query without a match; 'none': not covered (or switched off). */
  exact: 'exact' | 'fallthrough' | 'none';
  /** exact groups (1 header, 2 body, 0 none) when the query is covered. */
  groups: Uint8Array | null;
  /** Ordered row indices: the ranked list (admitted rows by S; or the exact matches). */
  order: number[];
  /** The score shown and merged: S, or for exact rows 2 + W (header group) / W (body). */
  shown: Float64Array;
  laneCandidates: OwlLaneCandidate[];
  lane: OwlLaneCandidate[];
  counts: { lane_lacking_current_set: number; lane_span_mismatch: number; pi_nonpositive: number; window_wins: Record<OwlWindowKind, number>; admitted: number;
    admitted_header_only: number; lead_missing: number };
}

export function owlScoreCall(x: OwlCallInput): OwlCallResult {
  const p = x.params;
  const nulls = x.nulls ?? owlNulls(x.rows.map(r => ({ leadCosine: r.lead, pieceCosines: r.pieces })), p.reference);
  x.lap?.('score.nulls');
  const st = owlState(p, x.query, x.idf, nulls, x.N ?? x.rows.length, x.meaning);
  let scores: OwlRowScore[];
  if (x.presence) { const pr = x.presence; TERMS = st.terms; try { scores = x.rows.map((r, i) => scoreRowWith(p, st, r, pr, i)); } finally { TERMS = null; } }
  else scores = x.rows.map(r => owlScoreRow(p, st, r));
  x.lap?.('score.rows');
  const counts = { lane_lacking_current_set: 0, lane_span_mismatch: 0, pi_nonpositive: 0, window_wins: { head: 0, single: 0, pair: 0, whole: 0 } as Record<OwlWindowKind, number>,
    admitted: 0, admitted_header_only: 0, lead_missing: 0 };
  scores.forEach((s, i) => {
    if (s.lnpi === null) counts.pi_nonpositive++;
    if (x.rows[i]!.lead === null) counts.lead_missing++;
    if (s.admitted) { counts.admitted++; counts.window_wins[s.kind]++; if (s.viaHeader && !s.viaLead && !s.viaKeyword && !s.viaTrigger) counts.admitted_header_only++; }
  });
  const shown = Float64Array.from(scores, s => s.S);
  const needle = p.switches.exactRoute ? owlExactNeedle(x.query) : null;
  let groups: Uint8Array | null = null, exact: OwlCallResult['exact'] = 'none';
  if (needle) {
    groups = Uint8Array.from(x.rows, r => owlExactGroup(needle.re, r.text, needle.quick));
    const any = groups.some(g => g > 0);
    exact = (x.exactMode ?? (any ? 'exact' : 'ordinary')) === 'exact' ? 'exact' : 'fallthrough';
  }
  x.lap?.('score.exact');
  const tieOf = (i: number) => ({ modified_at: x.rows[i]!.modifiedAt, entry_id: x.rows[i]!.text.entry_id });
  let order: number[];
  if (exact === 'exact') {
    order = [];
    for (let i = 0; i < x.rows.length; i++) if (groups![i]! > 0) { order.push(i); shown[i] = (groups![i] === 1 ? 2 : 0) + scores[i]!.W; }
    order.sort((a, b) => groups![a]! - groups![b]! || scores[b]!.W - scores[a]!.W || owlEntryIdOrder(x.rows[a]!.text.entry_id, x.rows[b]!.text.entry_id));
  } else {
    order = [];
    for (let i = 0; i < x.rows.length; i++) if (scores[i]!.admitted) order.push(i);
    order.sort((a, b) => scores[b]!.S - scores[a]!.S || x.tie(tieOf(a), tieOf(b)));
  }
  x.lap?.('score.order');
  let laneCandidates: OwlLaneCandidate[] = [];
  if (exact !== 'exact') {
    const lc = owlLaneCandidates(p, st, x.rows, scores, new Set(order.slice(0, x.pageEnd)));
    laneCandidates = lc.candidates;
    laneCandidates.sort((a, b) => b.Lambda - a.Lambda || x.tie(tieOf(a.index), tieOf(b.index)));
    counts.lane_lacking_current_set = lc.lackingCurrentSet; counts.lane_span_mismatch = lc.spanMismatch;
  }
  x.lap?.('score.lane');
  return { state: st, scores, exact, groups, order, shown, laneCandidates, lane: laneCandidates.slice(0, x.laneSize), counts };
}

/** The delivered span of a lane row: its best piece. */
export function owlLaneSpan(m: OwlEntryModel, c: OwlLaneCandidate): { start: number; end: number } {
  return { start: m.spans[c.best]!.start, end: m.spans[c.best]!.end };
}

/** CP 3.4's lane label (provenance only; final wording goes through /prompt-craft, ruling 2c). */
export const OWL_LANE_LABEL = 'Also matched in a later passage (not in the ranked list)';
