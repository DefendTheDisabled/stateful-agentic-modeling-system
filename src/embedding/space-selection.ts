import { samsDebug } from '../core/debug.js';
import { admittedBindings, labelFor, NOMIC_GPU_SPACE_LABEL, type VectorSpace } from './vector-space.js';
import { defaultEmbeddingSelection, type DefaultEmbeddingSelection } from './default-selection.js';
import { LLAMA_MODELS } from './llama-models.js';

// CP-stm-108 computer space selection (ISC 13800). Kept out of the type-only mode.ts leaf (ISC 13999).
/** A label nominates a binding; a full ID constrains its exact verified manifests. */
export const DEFAULT_EMBEDDING_GPU_SPACE = NOMIC_GPU_SPACE_LABEL;
export interface EmbeddingSpaceSelection { readonly gpuSpace: string; readonly retiredSpaces: string[] }
const fullSpaceId = /^[^\s@]+\/[^/\s@]+\/[^/\s@]+@[0-9a-f]{16}$/;
export function isFullSpaceId(value: unknown): value is string { return typeof value === 'string' && fullSpaceId.test(value); }

/** Computer layers only. Invalid explicit selection warns and uses the shipped default (owner ACK, ISC 13800).
 * No project, health event or fallback supplies a selection or finalises a move. The default uses the same
 * immutable detection snapshot as mode resolution; this function never probes.
 */
export function resolveEmbeddingSpaceSelection(layers: {
  readonly global?: Readonly<Record<string, unknown>> | null;
  readonly custom?: Readonly<Record<string, unknown>> | null;
}, platform: string = process.platform, defaults: DefaultEmbeddingSelection = defaultEmbeddingSelection(platform)): EmbeddingSpaceSelection {
  return resolveEmbeddingSpaceSelectionDetail(layers, platform, defaults).selection;
}
/** The same resolution, plus whether a valid computer embedding_gpu_space set it. An explicit value holds the space at
 * every start, so a later detection cannot move it (the status default_selection line says so). */
export function resolveEmbeddingSpaceSelectionDetail(layers: {
  readonly global?: Readonly<Record<string, unknown>> | null;
  readonly custom?: Readonly<Record<string, unknown>> | null;
}, platform: string = process.platform, defaults: DefaultEmbeddingSelection = defaultEmbeddingSelection(platform)): { selection: EmbeddingSpaceSelection; gpuSpaceExplicit: boolean } {
  let gpuSpace = defaults.gpuSpace, gpuSpaceExplicit = false;
  let retiredSpaces: string[] = [];
  const labels = [...new Set([undefined, ...Object.keys(LLAMA_MODELS)].flatMap(manifest =>
    admittedBindings('gpu', manifest).map(binding => labelFor(binding, binding.startsWith('llamacpp-') ? manifest : undefined)!)))];
  for (const layer of [layers.global, layers.custom]) {
    if (!layer) continue;
    if (Object.hasOwn(layer, 'embedding_gpu_space')) {
      const selection = layer.embedding_gpu_space;
      const label = typeof selection === 'string' ? selection.split('@')[0] : null;
      if (typeof selection === 'string' && labels.includes(label!) && !(platform === 'linux' && label === NOMIC_GPU_SPACE_LABEL)
        && (selection === label || isFullSpaceId(selection))) { gpuSpace = selection; gpuSpaceExplicit = true; }
      else {
        samsDebug.warn('config', 'Invalid embedding_gpu_space — using the default');
        gpuSpace = defaults.gpuSpace; gpuSpaceExplicit = false;
      }
    }
    if (Object.hasOwn(layer, 'embedding_retired_spaces')) {
      if (Array.isArray(layer.embedding_retired_spaces)) {
        retiredSpaces = [...new Set(layer.embedding_retired_spaces.filter(item => {
          if (isFullSpaceId(item)) return true;
          samsDebug.warn('config', 'Invalid embedding_retired_spaces item — exact full space ID required; item ignored');
          return false;
        }))] as string[];
      } else samsDebug.warn('config', 'Invalid embedding_retired_spaces — keeping the prior computer value');
    }
  }
  return { selection: { gpuSpace, retiredSpaces }, gpuSpaceExplicit };
}

/** A mismatched full ID is a refusal, not permission to fall back to the nominated label's space. */
export function gpuSpaceSelectionMatches(selection: string, produced: VectorSpace): boolean {
  return selection === produced.label || selection === produced.spaceId;
}
