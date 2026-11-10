/**
 * CP-stm-111 v0.5.1 addendum: nomic's token budget, counted by the provider's own tokenizer before inference.
 *
 * nomic-embed-text-v1.5's position table holds `max_position_embeddings` (2,048) tokens. SAMS cuts document
 * text at 2,048 UTF-16 units on a ~4 characters-per-token assumption, which dense text breaks: BERT
 * normalisation decomposes Hangul syllables into jamo, so 1,786-2,031-unit Korean pieces prepare to
 * 2,072-2,318 tokens and fail inference every time. The drains refuse such an input (`input_too_long`)
 * rather than shorten it: a shortened vector would describe text the model never read.
 *
 * The count is the worker's: the same `tokenizer.json`/`tokenizer_config.json` the worker loads from the
 * same model root, the same document preparation (prefix, cut, clean) and the special tokens. The library is
 * `@huggingface/tokenizers`, the dependency-free tokenizer transformers.js v4 builds on (not a governed
 * package: no ONNX Runtime enters the host). Calibration: identical ids for all 6,538 sysm pieces against
 * transformers.js's AutoTokenizer (evidence/cp111/token-stall/).
 *
 * Only nomic is budgeted here. Another model (CP-108's 8B, 4,095 tokens) refuses in its own worker.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';
import { EMBEDDING_MODEL_ID } from '../constants.js';
import { resolveModelsRoot } from './broker/constants.js';
import { EmbeddingRootInvalidError } from './broker/runtime-root.js';
import { prepareDocumentInput } from './text-preparation.js';
import { samsDebug } from '../core/debug.js';

export interface DocumentTokenBudget {
  /** Largest token count, specials included, the model accepts. */
  readonly limit: number;
  /** Tokens the worker will feed the model for this raw document text. */
  count(text: string): number;
}

const budgets = new Map<string, DocumentTokenBudget | null>();
let injectedModelsRoot: string | null = null;

/**
 * The budget for a provider's documents, or null when none applies (another model) or the tokenizer
 * cannot be read. Null never refuses anything: the drain's single-item retry still keeps it moving.
 * Loaded once per model root and process (about 0.7 MB of JSON).
 */
export function documentTokenBudget(provider: { readonly modelId: string },
  modelsRoot?: string): DocumentTokenBudget | null {
  if (provider.modelId !== EMBEDDING_MODEL_ID) return null;
  try { modelsRoot ??= injectedModelsRoot ?? resolveModelsRoot(); }
  catch (error) { if (error instanceof EmbeddingRootInvalidError) return null; throw error; }
  const root = join(modelsRoot, ...EMBEDDING_MODEL_ID.split('/'));
  if (budgets.has(root)) return budgets.get(root)!;
  let budget: DocumentTokenBudget | null = null;
  try {
    const read = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8'));
    const limit = read('config.json').max_position_embeddings;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('max_position_embeddings unreadable');
    const tokenizer = new Tokenizer(read('tokenizer.json'), read('tokenizer_config.json'));
    budget = { limit, count: text => tokenizer.encode(prepareDocumentInput(text), { add_special_tokens: true }).ids.length };
  } catch (error) {
    samsDebug.warn('embedding', 'document token budget unavailable; over-long inputs are not refused before inference', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  budgets.set(root, budget);
  return budget;
}

/**
 * Test seam (CP-061 T-30: tests inject paths rather than mutate protected environment values): the models
 * root the drains' budget reads, or null for `resolveModelsRoot()`. Forgets loaded budgets either way.
 */
export function useDocumentTokenBudgetRoot(modelsRoot: string | null): void {
  injectedModelsRoot = modelsRoot;
  budgets.clear();
}
