/** CP-stm-114 production boundary: frozen profile, request-wide space choice, and raw-vector cosines.
 * Regime order is session 3's ISC 13809, not a tuning policy. CP-108 owns family/query availability.
 * Author: Partner-GPT 2026-10-31T14:39-05:00
 * Edited by: Partner-Opus 2026-11-01T20:50-06:00 — memory F7: norms memoised without a Map per vector.
 */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider, MeaningSkipped, SemanticUnavailableInfo, SpaceMetadataUnavailable } from '../types.js';
import { queryVector, type QueryVectorResult } from '../embedding/query.js';
import { providerForSpace } from '../embedding/space-query.js';
import { readStateVectors, stateSpaces, type StateSpaceStatus, type StateVectorRead, type StateVectorRequestRow } from '../embedding/state-vectors.js';
import { meaningUsable, type MeaningSkipReason, type VectorSpace } from '../embedding/vector-space.js';
import { consumerReadTable } from '../embedding/space-readers.js';
import { OWL_ALL_ON, type OwlEntryModel, type OwlParams } from './search-owl.js';
import { withSearchReadSnapshot } from './search-experiment.js';
import { llamaModelForSpace } from '../embedding/llama-models.js';
import type { RequestSpace } from '../embedding/space-readers.js';
import { mixedScopeSpace, type ScopeSpaceHome, type ScopeSpaceRecord } from '../core/scope-space.js';

export const OWL_8B_LABEL = 'Qwen3-Embedding-8B/q8_0/tq1';
export const OWL_PRODUCTION_8B: OwlParams = Object.freeze({ lambda: 0.135, c0: 0.15, wP: 0, sigmaFloor: null,
  t: 0.3824114946927753, reference: Object.freeze({ mu: 0.36434217479078, sigma: 0.0575440949583295 }),
  switches: OWL_ALL_ON, idfScope: 'population' });
/** The plan's exact space, not the producer string, selects the scorer constants. */
export function owlParamsForSpace(spaceId: string): OwlParams | null {
  const model = llamaModelForSpace(spaceId), owl = model?.owl;
  if (!owl || model?.spaceId !== spaceId) return null;
  return model.label === OWL_8B_LABEL ? OWL_PRODUCTION_8B : Object.freeze({ lambda: 0.135, c0: 0.15, wP: 0, sigmaFloor: null,
    t: owl.t, reference: Object.freeze({ mu: owl.mu, sigma: owl.sigma }), switches: OWL_ALL_ON, idfScope: 'population' });
}
export function requireOwlParamsForSpace(spaceId: string): OwlParams {
  const params = owlParamsForSpace(spaceId);
  if (!params) throw new Error('CP122_UNCALIBRATED_OWL_SPACE');
  return params;
}
export type StateSearchRegime = 'owl' | 'owl-words' | 'b2c-nomic' | 'b2c-words';
export interface OwlProductionInput { readonly spaceId: string; readonly query: Float64Array | null }
export interface StateSearchPlan {
  readonly regime: StateSearchRegime;
  readonly query: QueryVectorResult;
  readonly owl?: OwlProductionInput;
  readonly metadataUnavailable?: readonly SpaceMetadataUnavailable[];
  /** Why this call did not take healthy 8B OWL; retained even when nomic serves the fallback. */
  readonly regimeReason?: StateSearchRegimeReason;
  /** CP-stm-132: the homes of a multi-home scope that did not share one qualified OWL space (diagnostics; the regime is unchanged). */
  readonly scopeSpace?: ScopeSpaceRecord;
}
export interface StateSearchRegimeReason {
  /** 'scope_space_mixed' (CP-stm-132) is a call-level reason only: the call's homes did not share one qualified OWL space. */
  readonly reason: MeaningSkipped['reason'] | SemanticUnavailableInfo['reason'] | 'scope_space_mixed';
  readonly detail?: MeaningSkipped['detail'];
}
export function stateSearchRegimeReason(result: Pick<QueryVectorResult, 'meaning_skipped' | 'semantic_unavailable'>): StateSearchRegimeReason | undefined {
  const failure = result.meaning_skipped ?? result.semantic_unavailable;
  return failure ? { reason: failure.reason, ...('detail' in failure && failure.detail ? { detail: failure.detail } : {}) } : undefined;
}

/** The same provenance/ten-percent rule as B2c, on the selected 8B lead family, in the caller's snapshot. */
export function owlMeaningVerdict(db: Database, space: VectorSpace | null): { usable: boolean; meaning_skipped?: MeaningSkipped } {
  try {
    const family = space ? consumerReadTable(db, 'state', space.spaceId as RequestSpace) : null;
    if (!family) return { usable: false, meaning_skipped: { reason: 'space_mismatch', scope: 'entries' } };
    const verdict = meaningUsable(db, family.table, space);
    return { usable: verdict.usable, ...(verdict.reason ? { meaning_skipped: { reason: verdict.reason, scope: 'entries',
      ...(verdict.partial ? { partial: true as const } : {}) } } : {}) };
  } catch { return { usable: false, meaning_skipped: { reason: 'checking', scope: 'entries' } }; }
}
export interface StateSearchHome {
  readonly db: Database;
  /** The native vec0 arm's availability, not the availability of CP-108's BLOB family. */
  readonly meaning: boolean;
  readonly projectId: string;
  readonly unavailable?: boolean;
}
export interface StateSearchHomeStatus {
  readonly projectId: string;
  readonly metadata: { readonly ok: true; readonly spaces: readonly StateSpaceStatus[] }
    | { readonly ok: false; readonly reason: SpaceMetadataUnavailable['reason'] };
  /** Stored 8B vectors. Query-worker health is supplied separately by the query outcome. */
  readonly availability: { readonly available: boolean; readonly reason?: MeaningSkipReason };
}
export interface StateSearchDecision {
  readonly regime: StateSearchRegime;
  readonly owlSpaceId?: string;
  readonly metadataUnavailable?: readonly SpaceMetadataUnavailable[];
  /** CP-stm-132: present exactly when two or more homes did not share one qualified OWL space (mixedScopeSpace). */
  readonly scopeSpace?: ScopeSpaceRecord;
}
const isNomic = (space: { readonly label: string }) => space.label.startsWith('nomic-embed-text-v1.5/');
const activeOwl = (home: StateSearchHomeStatus) => home.metadata.ok
  ? home.metadata.spaces.find(space => space.role === 'active' && space.qualified && !!owlParamsForSpace(space.spaceId)) : undefined;
/** CP-stm-132: the same metadata the ladder reads, as the scope-space record's input. */
export function stateScopeSpaceHome(home: StateSearchHomeStatus): ScopeSpaceHome {
  if (!home.metadata.ok) return { projectId: home.projectId, active: null, qualified: false, unreadable: home.metadata.reason };
  const owl = activeOwl(home);
  return { projectId: home.projectId, active: owl?.spaceId ?? home.metadata.spaces.find(space => space.role === 'active')?.spaceId ?? null,
    qualified: !!owl };
}

/** Pure five-branch ladder (13809/13819). Metadata cannot disappear behind an outage. */
export function classifyStateSearch(homes: readonly StateSearchHomeStatus[], queries: { readonly owl: boolean; readonly nomic: boolean }): StateSearchDecision {
  const active = homes.map(activeOwl), space = active[0]?.spaceId;
  const owlScope = homes.length > 0 && !!space && active.every(item => item?.spaceId === space);
  const nomicMaintained = homes.every(home => home.metadata.ok && home.metadata.spaces.some(isNomic));
  const metadataUnavailable = homes.flatMap(home => home.metadata.ok ? [] : [{ project_id: home.projectId, reason: home.metadata.reason }]);
  const regime: StateSearchRegime = owlScope
    ? homes.every(home => home.availability.available) && queries.owl ? 'owl'
      : nomicMaintained && queries.nomic ? 'b2c-nomic' : 'owl-words'
    : queries.nomic ? 'b2c-nomic' : 'b2c-words';
  // CP-stm-132: reported beside the regime, never an input to it (an OWL scope never yields a record).
  const scopeSpace = owlScope ? null : mixedScopeSpace(homes.map(stateScopeSpaceHome));
  return { regime, ...(owlScope ? { owlSpaceId: space } : {}), ...(metadataUnavailable.length ? { metadataUnavailable } : {}),
    ...(scopeSpace ? { scopeSpace } : {}) };
}

/** CP-108 v1.2 adapter only: metadata first; empty-row reads do not load/validate the vector cache. */
function readHome(home: StateSearchHome): StateSearchHomeStatus {
  if (home.unavailable) return { projectId: home.projectId, metadata: { ok: false, reason: 'unavailable' }, availability: { available: false } };
  try {
    return withSearchReadSnapshot(home.db, () => {
      const read = stateSpaces(home.db);
      if ('unavailable' in read) return { projectId: home.projectId, metadata: { ok: false, reason: read.unavailable }, availability: { available: false } };
      const metadata = { ok: true as const, spaces: read };
      const space = read.find(item => item.role === 'active' && item.qualified && !!owlParamsForSpace(item.spaceId));
      if (!space) return { projectId: home.projectId, metadata, availability: { available: false } };
      const stored = readStateVectors(home.db, space.spaceId, []);
      return { projectId: home.projectId, metadata, availability: stored.ok ? { available: true } : { available: false, reason: stored.reason } };
    });
  } catch {
    return { projectId: home.projectId, metadata: { ok: false, reason: 'error' }, availability: { available: false } };
  }
}

export async function prepareStateSearch(homes: readonly StateSearchHome[], provider: EmbeddingProvider | null | undefined,
  text: string, onVectorWait?: (ms: number) => void): Promise<StateSearchPlan> {
  const states = homes.map(readHome);
  const initial = classifyStateSearch(states, { owl: false, nomic: false });
  const owlSpace = initial.owlSpaceId;
  const empty: QueryVectorResult = { vector: null, space: null };
  const embed = async (spaceId: string | undefined, nomic: boolean): Promise<QueryVectorResult> => {
    if (!provider) return spaceId ? { ...empty, meaning_skipped: { reason: 'space_unavailable_here' } } : empty;
    if (nomic && !homes.some(home => home.meaning)) return empty;
    const selected = spaceId ? providerForSpace(provider, spaceId) : { provider };
    if (!selected.provider) return { vector: null, space: null, meaning_skipped: { reason: selected.reason } };
    // CP-stm-120 M2: the wait is reported to the call's observation (the search observation's timing), never to ranking.
    const result = await queryVector(selected.provider, text, 'sams_search', onVectorWait ? { onElapsed: onVectorWait } : {});
    if (result.vector && ((spaceId && result.space?.spaceId !== spaceId) || (nomic && (!result.space || !isNomic(result.space))))) {
      return { vector: null, space: null, meaning_skipped: { reason: 'space_mismatch' } };
    }
    return result;
  };
  const complete = (decision: StateSearchDecision, query: QueryVectorResult, failure: QueryVectorResult = query): StateSearchPlan => ({ regime: decision.regime, query,
    ...(stateSearchRegimeReason(failure) ? { regimeReason: stateSearchRegimeReason(failure) } : {}),
    ...(decision.metadataUnavailable ? { metadataUnavailable: decision.metadataUnavailable } : {}),
    ...(decision.scopeSpace ? { scopeSpace: decision.scopeSpace } : {}),
    ...(decision.owlSpaceId && decision.regime.startsWith('owl') ? { owl: { spaceId: decision.owlSpaceId,
      query: decision.regime === 'owl' && query.vector ? owlUnitQuery(query.vector) : null } } : {}) });
  const storedReason = states.find(state => !state.availability.available && state.availability.reason)?.availability.reason;
  let missed: QueryVectorResult = storedReason ? { ...empty, meaning_skipped: { reason: storedReason } } : empty;
  if (owlSpace && states.every(state => state.availability.available)) {
    // Await the provider's bounded G-COLD path; do not create a second timeout or call cold start an outage.
    missed = await embed(owlSpace, false);
    if (missed.vector) {
      const decision = classifyStateSearch(states, { owl: true, nomic: false });
      // An entirely ineligible family is words-only for this call, not a healthy 8B call with zero matches.
      // Partial coverage remains OWL and is reported again inside each home's ranking snapshot below.
      const unavailable = homes.map(home => withSearchReadSnapshot(home.db, () => owlMeaningVerdict(home.db, missed.space)))
        .find(verdict => !verdict.usable);
      if (unavailable) return complete({ ...decision, regime: 'owl-words' }, { ...empty, meaning_skipped: unavailable.meaning_skipped });
      return complete(decision, missed);
    }
  }
  const nomicMaintained = states.every(state => state.metadata.ok && state.metadata.spaces.some(isNomic));
  if (!owlSpace || nomicMaintained) {
    // The tool-layer provider is this computer's nomic composition (CP-108 space-query.ts).
    // A home's different artifact/binding cannot choose its query identity: legacy per-home
    // provenance decides which homes may use the resulting vector. Only OWL binds a full space.
    const result = await embed(undefined, true);
    if (result.vector || !owlSpace) return complete(classifyStateSearch(states, { owl: false, nomic: !!result.vector }), result,
      owlSpace ? missed : result);
    // Keep the first 8B outage classification when nomic also misses; the last attempted model must not erase it.
    if (!stateSearchRegimeReason(missed)) missed = result;
  }
  return complete(initial, missed);
}

/** Same Float32 -> Float64 normalization as the frozen owl-lib unitVec, without re-rounding. */
export function owlUnitQuery(vector: Float32Array): Float64Array {
  let square = 0; for (const x of vector) square += x * x;
  const norm = Math.sqrt(square);
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error('CP114_QUERY_VECTOR_INVALID');
  return Float64Array.from(vector, x => x / norm);
}
/**
 * Memoised vector norms, per stored array: a number for a single vector, else a Float64Array by vector index (-1: not yet
 * computed; a norm is never negative). The same doubles the earlier per-array Map held, without a Map per vector.
 */
const NORMS = new WeakMap<Float32Array, number | Float64Array>();
function vectorNorm(vector: Float32Array, offset: number, dims: number): number {
  const compute = () => { let square = 0; for (let j = 0; j < dims; j++) { const x = vector[offset + j]!; square += x * x; } return Math.sqrt(square); };
  const k = offset / dims, n = vector.length / dims;
  if (!Number.isInteger(k) || !Number.isInteger(n) || k >= n) return compute(); // not an aligned vector of this width: unmemoised
  let held = NORMS.get(vector);
  if (n === 1) { if (typeof held === 'number') return held; const norm = compute(); NORMS.set(vector, norm); return norm; }
  if (!(held instanceof Float64Array) || held.length !== n) { held = new Float64Array(n).fill(-1); NORMS.set(vector, held); }
  if (held[k]! >= 0 || Number.isNaN(held[k]!)) return held[k]!;
  return (held[k] = compute());
}
function cosine(vector: Float32Array, offset: number, query: Float64Array): number | null {
  const norm = vectorNorm(vector, offset, query.length);
  if (!(norm > 0) || !Number.isFinite(norm)) return null;
  let sum = 0; for (let j = 0; j < query.length; j++) sum += query[j]! * (vector[offset + j]! / norm);
  return Number.isFinite(sum) ? sum : null;
}

export interface OwlCosines { leads: Map<number, number>; pieces: Map<number, Float64Array>; reason?: MeaningSkipReason; spanRefused: number }
interface RowCosines {
  readonly model: OwlEntryModel; readonly sha: string;
  readonly lead: Float32Array | null; readonly vectors: Float32Array | null; readonly spans: Uint32Array | null; readonly n: number;
  readonly leadCosine: number | null; readonly pieceCosines: Float64Array | null;
}
interface CosineSnapshot {
  readonly query: Float64Array; readonly spaceId: string; readonly dims: number; readonly rows: Map<number, RowCosines>;
}
/** Explicitly owned by ONE invocation spanning multiple snapshots. Never attach this to a retained production input. */
export class OwlCosineReuse { readonly byDatabase = new Map<Database, CosineSnapshot>(); }

/** Caller owns the snapshot and supplies its raw-content SHA and, optionally, that snapshot's IDs-only accessor read.
 * Only numerical results survive between phases; every phase must freshly validate the accessor, model and arrays. */
export function productionOwlCosines(db: Database, input: OwlProductionInput,
  rows: readonly (StateVectorRequestRow & { readonly model: OwlEntryModel })[], prepared?: StateVectorRead, reuse?: OwlCosineReuse): OwlCosines {
  const out: OwlCosines = { leads: new Map(), pieces: new Map(), spanRefused: 0 };
  const previous = reuse?.byDatabase.get(db);
  // Failure, missing rows or an intervening query/space must not resurrect an earlier phase's values.
  reuse?.byDatabase.delete(db);
  if (!input.query) return out;
  const read = prepared ?? readStateVectors(db, input.spaceId, rows);
  if (!read.ok) return { ...out, reason: read.reason };
  if (read.spaceId !== input.spaceId || read.dims !== input.query.length) return { ...out, reason: 'space_mismatch' };
  const old = previous?.query === input.query && previous.spaceId === read.spaceId && previous.dims === read.dims ? previous.rows : undefined;
  const next = reuse ? new Map<number, RowCosines>() : undefined;
  for (const row of rows) {
    const value = read.get(row.id);
    // IDs-only access deliberately omits the accessor's caller-SHA check. Restore it here for BOTH arms,
    // including a prepared read: a current vector must never score a different corpus/model body.
    if (!value || value.contentSha256 !== row.contentSha256) continue;
    const p = value.pieces;
    const spansOk = !p || (p.n === row.model.spans.length && p.vectors.length === p.n * read.dims && p.spans.length === 2 * p.n
      && !row.model.spans.some((span, k) => span.start !== p.spans[2 * k] || span.end !== p.spans[2 * k + 1]));
    const hit = old?.get(row.id);
    if (spansOk && hit && hit.model === row.model && hit.sha === value.contentSha256 && hit.lead === value.lead
      && hit.vectors === (p?.vectors ?? null) && hit.spans === (p?.spans ?? null) && hit.n === (p?.n ?? 0)) {
      if (hit.leadCosine !== null) out.leads.set(row.id, hit.leadCosine);
      if (hit.pieceCosines) out.pieces.set(row.id, hit.pieceCosines);
      next?.set(row.id, hit); continue;
    }
    const leadCosine = value.lead ? cosine(value.lead, 0, input.query) : null;
    if (leadCosine !== null) out.leads.set(row.id, leadCosine);
    if (!spansOk) { out.spanRefused++; continue; }
    let values: Float64Array | null = null;
    if (p) {
      values = new Float64Array(p.n);
      for (let k = 0; k < p.n; k++) { const c = cosine(p.vectors, k * read.dims, input.query); if (c === null) { values = null; break; } values[k] = c; }
      if (values) out.pieces.set(row.id, values);
    }
    if ((!value.lead || leadCosine !== null) && (!p || values)) next?.set(row.id, { model: row.model, sha: value.contentSha256,
      lead: value.lead, vectors: p?.vectors ?? null, spans: p?.spans ?? null, n: p?.n ?? 0, leadCosine, pieceCosines: values });
  }
  if (next) reuse!.byDatabase.set(db, { query: input.query, spaceId: read.spaceId, dims: read.dims, rows: next });
  return out;
}
