/** CP-stm-106 §2.3.7: exact-call loss reporting, independent of availability episodes. Client-safe. */
import type { EmbeddingProvider, MeaningSkipped, QueryEmbeddingMissDetail, SemanticUnavailableInfo } from '../types.js';
import { getSemanticUnavailableInfo } from '../core/embedding-health.js';
import { recordQueryEmbeddingMiss, type QueryEmbeddingKind } from '../core/embedding-operational-log.js';
import { admittedBindings, spaceFromAttribution, type VectorSpace } from './vector-space.js';
import { spaceOfProvider, spaceUnavailableInfo } from './space-health.js';

export interface QueryVectorResult {
  vector: Float32Array | null;
  space: VectorSpace | null;
  meaning_skipped?: MeaningSkipped;
  /** Captured at call start; wrappers may additionally read the current realm condition on return. */
  semantic_unavailable?: SemanticUnavailableInfo;
}
export interface QueryVectorContext {
  availability?: () => SemanticUnavailableInfo | undefined;
  now?: () => number;
  logMiss?: typeof recordQueryEmbeddingMiss;
  /** CP-stm-120 M2: told how long the provider took to settle (milliseconds), whatever it returned; not on a throw. */
  onElapsed?: (ms: number) => void;
}

/** CP-stm-108: an additional space's question patience for searches (session 2, ISC 14406). */
export const SPACE_SEARCH_PATIENCE_MS = 25_000;
/** CP-stm-108: an additional space's session-start patience (session 4's start latency policy, ISC 14128). */
export const SPACE_START_PATIENCE_MS = 2_000;
/**
 * Per-kind foreground patience for an additional space's provider (owner ruling on ISC 14134).
 * `undefined` = the client's configured patience, which in production is the binding's cost row
 * (`establishmentPatienceMs`). Nomic providers never consult this table.
 */
export function spaceQueryPatienceMs(kind: QueryEmbeddingKind): number | undefined {
  switch (kind) {
    case 'start': return SPACE_START_PATIENCE_MS;
    case 'sams_search': case 'file_search': case 'session_search': return SPACE_SEARCH_PATIENCE_MS;
    default: return undefined;
  }
}

/** Never falls back to the unattributed embedQuery method, including external/legacy providers. */
export async function queryVector(
  provider: EmbeddingProvider, text: string, kind: QueryEmbeddingKind, context: QueryVectorContext = {},
): Promise<QueryVectorResult> {
  // CP-stm-108 C10a: a non-nomic space's provider reads its own realm, never nomic's (and nomic never reads it).
  const ownSpace = spaceOfProvider(provider);
  const realmAtStart = (context.availability ?? (ownSpace ? () => spaceUnavailableInfo(ownSpace) : getSemanticUnavailableInfo))(); // BEFORE inference, never inferred after it
  // The existing tool wrapper treats these provider-local refusals as known unavailability too.
  const unavailable = realmAtStart ?? (provider.startRefusal
    ? { reason: 'broker_cannot_start' as const, scope: 'local_project' as const }
    : provider.localUnavailable ? { reason: provider.localUnavailable.reason, scope: 'local_project' as const }
      : provider.startup_detail ? { reason: 'broker_unavailable' as const, scope: 'local_project' as const } : undefined);
  const now = context.now ?? Date.now, started = now();
  // Keep the existing call-level inference-exception contract. A thrown call is not a words-only search;
  // provider refusals/abandonments are settled null results and carry their exact miss classification below.
  // CP-stm-108: only a tagged additional-space provider gets a per-kind patience; a nomic call is unchanged (one argument).
  const patience = ownSpace ? spaceQueryPatienceMs(kind) : undefined;
  const waitStarted = context.onElapsed ? performance.now() : 0;
  const result = patience === undefined ? await provider.embedQueryAttributed?.(text)
    : await provider.embedQueryAttributed?.(text, { foregroundPatienceMs: patience });
  if (context.onElapsed) { try { context.onElapsed(performance.now() - waitStarted); } catch { /* observation only */ } }
  let detail: QueryEmbeddingMissDetail = 'refused';
  try {
    if (result) {
      detail = result.miss && ['service_starting', 'timeout', 'queue_full', 'refused', 'input_too_long'].includes(result.miss)
        ? result.miss : 'refused';
      const attribution = result.attribution;
      const mode = provider.embeddingMode ?? 'gpu';
      // Only this build's admitted bindings; an absent mode is never evidence of CPU-only configuration.
      const admitted = !!attribution && admittedBindings(mode, attribution.modelArtifactManifest).includes(attribution.binding);
      const vector = result.vector;
      const space = admitted && vector ? spaceFromAttribution(attribution, vector.length, provider.modelId) : null;
      if (space && vector && vector.length === provider.dimensions && vector.every(Number.isFinite)) {
        let norm = 0;
        for (const x of vector) norm += x * x;
        if (Math.abs(Math.sqrt(norm) - 1) <= 1e-3) return { vector, space };
      }
    }
  } catch { /* No raw exception crosses into diagnostic metadata, and no guessed timeout classification. */ }
  if (unavailable) return { vector: null, space: null, semantic_unavailable: unavailable };
  (context.logMiss ?? recordQueryEmbeddingMiss)(kind, detail, Math.max(0, now() - started));
  return { vector: null, space: null, meaning_skipped: { reason: 'query_embedding_missed', detail } };
}

/** Spread only these optional fields into a read result; healthy results acquire no new keys. */
export function queryLossFields(result: QueryVectorResult): Pick<QueryVectorResult, 'meaning_skipped' | 'semantic_unavailable'> {
  return { ...(result.meaning_skipped ? { meaning_skipped: result.meaning_skipped } : {}),
    ...(result.semantic_unavailable ? { semantic_unavailable: result.semantic_unavailable } : {}) };
}
