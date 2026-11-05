/**
 * CP-stm-111 v0.5.1 addendum: one embedding call path for the three nomic drains (entries, files, sessions).
 *
 * Before: a drain read an all-null batch as transient, released every claim and re-claimed the same
 * deterministic batch. One input the model always fails therefore stalled its drain for good (sysm: six
 * Korean file pieces over nomic's 2,048 tokens kept 1,538 longer rows from ever embedding).
 *
 * Now:
 * 1. Refusal, never truncation. An input whose prepared token count exceeds the model's limit is refused
 *    before inference (`input_too_long`); the drain marks it unembeddable and it leaves the claim pool.
 * 2. Liveness. A batch that fails with no vector for a cause one input can produce (`model`, or a provider
 *    that does not classify) is retried item by item, so the other inputs still embed.
 * 3. Recovery unchanged. A `service` failure (no answer, starting, full, timeout, worker failure) releases
 *    every claim as before; CP-106's recovery owns it. An item that fails alone without a confirmed
 *    over-limit is released to pending, never marked: GPU flakiness must not drop rows.
 */
import type { EmbeddingAttribution, EmbeddingProvider } from '../types.js';
import { embedDocumentBatchAttributed } from '../write/embedding.js';
import { documentTokenBudget } from './token-budget.js';
import { samsDebug } from '../core/debug.js';
import type { InputRefusal } from './unembeddable.js';
import { LLAMA_MODELS } from './llama-models.js';
export { markUnembeddable, type InputRefusal } from './unembeddable.js';

export interface DrainEmbeddings {
  readonly vectors: readonly (Float32Array | null)[];
  readonly attributions: readonly (EmbeddingAttribution | null)[];
  /** Per item: refused before inference, so the row is marked unembeddable; else null. */
  readonly refused: readonly (InputRefusal | null)[];
  /**
   * The service failed during this call, at once or during item-by-item retries. With no vector and no refusal
   * the drain releases every claim (CP-106 recovery); otherwise it writes what was produced and refused, returns
   * the rest to pending, and starts no further batch in this pass.
   */
  readonly serviceFailure: boolean;
}

/** CP-stm-108 §12.5 S8 (ISC 13836): a worker that refuses an over-long input itself reports the failure class
 * `input_too_long` (no availability event). Isolated to one item, that item is refused with the worker's limit and no
 * token count; a multi-item call carrying it is retried item by item like any non-service failure. */
export const WORKER_REFUSAL_CLASS = 'input_too_long';
/** The worker-side limit by model (tokens, specials included): the 8B's tokenize preflight (CP §2.2.5). */
export const WORKER_REFUSAL_LIMITS: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries(
  Object.values(LLAMA_MODELS).map(model => [model.modelId, model.refusalLimit])));
function workerRefusal(provider: EmbeddingProvider, failureClass: string | undefined): InputRefusal | null {
  if (failureClass !== WORKER_REFUSAL_CLASS) return null;
  const limit = WORKER_REFUSAL_LIMITS[provider.modelId];
  return limit ? { reason: 'input_too_long', limit } : null;
}

export async function embedDrainBatch(provider: EmbeddingProvider, texts: readonly string[],
  options: { signal?: AbortSignal } = {}): Promise<DrainEmbeddings> {
  const budget = documentTokenBudget(provider);
  const refused = texts.map((text): InputRefusal | null => {
    if (!budget) return null;
    const tokens = budget.count(text);
    return tokens > budget.limit ? { reason: 'input_too_long', tokens, limit: budget.limit } : null;
  });
  const vectors: (Float32Array | null)[] = texts.map(() => null);
  const attributions: (EmbeddingAttribution | null)[] = texts.map(() => null);
  const admitted = texts.flatMap((_, i) => refused[i] ? [] : [i]);
  const result = (serviceFailure = false): DrainEmbeddings => ({ vectors, attributions, refused, serviceFailure });
  if (refused.some(Boolean)) samsDebug.warn('embedding', 'drain inputs refused before inference: input_too_long', {
    refused: refused.filter(Boolean).length, limit: budget?.limit,
  });
  if (admitted.length === 0) return result();

  const batch = await embedDocumentBatchAttributed(provider, admitted.map(i => texts[i]!));
  admitted.forEach((at, j) => { vectors[at] = batch.vectors[j] ?? null; attributions[at] = batch.attributions?.[j] ?? null; });
  if (batch.vectors.some(vector => vector !== null)) return result();
  if (batch.failureClass === 'service') return result(true);
  if (admitted.length === 1) {
    const refusal = workerRefusal(provider, batch.failureClass);
    if (refusal) refused[admitted[0]!] = refusal;
    return result();
  }
  if (options.signal?.aborted) return result();

  let embedded = 0, serviceFailed = false;
  for (const at of admitted) {
    if (options.signal?.aborted) break;
    const one = await embedDocumentBatchAttributed(provider, [texts[at]!]);
    if (one.vectors[0]) { vectors[at] = one.vectors[0]; attributions[at] = one.attributions?.[0] ?? null; embedded++; }
    else if (one.failureClass === 'service') { serviceFailed = true; break; } // the rest wait for CP-106 recovery
    else refused[at] = workerRefusal(provider, one.failureClass);
  }
  samsDebug.warn('embedding', 'drain batch failed without a vector; retried item by item', {
    items: admitted.length, embedded, serviceFailed,
  });
  return result(serviceFailed);
}
