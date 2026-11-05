/** CP-stm-122 T4. Frozen 06ad77ce vector-space.ts table AND resolver.
 * Local type declarations replace erased production types; no production table imports.
 */
import { createHash } from 'node:crypto';
const QWEN3_8B_GGUF = { sha256: 'd20ddc71e8a5c4344f2343481e242233a997dc5eaff442427a945836c97b4deb' };
const NOMIC_LEGACY_MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';
interface VectorAttribution { binding: string; modelArtifactManifest: string; tokenizerArtifactManifest: string }
interface VectorSpace { kind: 'produced'; spaceId: string; label: string; modelId: string; weightsFile: string;
  modelManifest: string; tokenizerManifest: string; dimensions: number; textPreparation: string }
export const VECTOR_BINDINGS = Object.freeze({
  'webgpu/fp16': Object.freeze({ mode: 'gpu', precision: 'fp16', weights: 'model_fp16.onnx',
    modelId: NOMIC_LEGACY_MODEL_ID, textPreparation: 'tp1', dimensions: 768, engine: 'onnx' }),
  'cpu/q8': Object.freeze({ mode: 'cpu_only', precision: 'q8', weights: 'model_quantized.onnx',
    modelId: NOMIC_LEGACY_MODEL_ID, textPreparation: 'tp1', dimensions: 768, engine: 'onnx' }),
  'llamacpp-cuda/q8_0': Object.freeze({ mode: 'gpu', precision: 'q8_0', weights: 'Qwen3-Embedding-8B-Q8_0.gguf',
    modelId: 'Qwen/Qwen3-Embedding-8B-GGUF', modelName: 'Qwen3-Embedding-8B',
    textPreparation: 'tq1', dimensions: 1024, engine: 'llama.cpp',
    modelManifest: QWEN3_8B_GGUF.sha256, tokenizerManifest: QWEN3_8B_GGUF.sha256 }),
} as const);
export function bindingDescription(binding: string): (typeof VECTOR_BINDINGS)[keyof typeof VECTOR_BINDINGS] | null {
  return Object.hasOwn(VECTOR_BINDINGS, binding) ? VECTOR_BINDINGS[binding as keyof typeof VECTOR_BINDINGS] : null;
}
export function labelFor(binding: string, legacyModelId?: string): string | null {
  const description = bindingDescription(binding);
  if (!description) return null;
  const name = description.engine === 'onnx'
    ? (legacyModelId ?? description.modelId).split('/').at(-1) : description.modelName;
  return `${name}/${description.precision}/${description.textPreparation}`;
}
export function spaceFromAttribution(
  attribution: VectorAttribution | null | undefined,
  dimensions?: number,
  modelId?: string,
): VectorSpace | null {
  if (!attribution || typeof attribution.binding !== 'string'
    || typeof attribution.modelArtifactManifest !== 'string' || !attribution.modelArtifactManifest
    || typeof attribution.tokenizerArtifactManifest !== 'string' || !attribution.tokenizerArtifactManifest) return null;
  const description = bindingDescription(attribution.binding);
  const label = labelFor(attribution.binding, modelId);
  if (!description || !label || (dimensions !== undefined && dimensions !== description.dimensions)
    || (description.engine !== 'onnx' && modelId !== undefined && modelId !== description.modelId)) return null;
  if ('modelManifest' in description && (attribution.modelArtifactManifest !== description.modelManifest
    || attribution.tokenizerArtifactManifest !== description.tokenizerManifest)) return null;
  const digest = createHash('sha256').update(JSON.stringify([
    attribution.modelArtifactManifest, attribution.tokenizerArtifactManifest, description.dimensions, description.textPreparation,
  ])).digest('hex').slice(0, 16);
  return {
    kind: 'produced', spaceId: `${label}@${digest}`, label, modelId: modelId ?? description.modelId,
    weightsFile: description.weights, modelManifest: attribution.modelArtifactManifest,
    tokenizerManifest: attribution.tokenizerArtifactManifest, dimensions: description.dimensions, textPreparation: description.textPreparation,
  };
}
