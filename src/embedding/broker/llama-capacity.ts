/** CP-stm-121: pure capacity policy, shared by default selection and worker admission.
 * These are Windows measurements transferred provisionally to Linux until G1/G2.
 */
// Structural unit type here keeps this leaf independent of profiles and artifact verification.
type LlamaUnitItems = 1 | 2 | 4 | 8;
import { LLAMA_MODELS, llamaModel } from '../llama-models.js';
import { QWEN3_8B_GGUF } from '../../core/model-artifact-data.js';

export const LLAMA_ADDED_MIB = LLAMA_MODELS[QWEN3_8B_GGUF.sha256]!.addedMiB as Readonly<Record<LlamaUnitItems, number>>;
export const NOMIC_RESIDENT_MIB = 1840;
export const LLAMA_TOTAL_MARGIN_MIB = 1024;
export function llamaAddedMiB(u: LlamaUnitItems, manifest: string = QWEN3_8B_GGUF.sha256): number {
  const added = llamaModel(manifest)?.addedMiB[u];
  if (added === undefined) throw new RangeError('CP122_UNMEASURED_LLAMA_UNIT');
  return added;
}
export function requiredLlamaTotalMiB(u: LlamaUnitItems, platform: string = process.platform, manifest: string = QWEN3_8B_GGUF.sha256): number {
  return llamaAddedMiB(u, manifest) + (platform === 'linux' ? 0 : NOMIC_RESIDENT_MIB) + LLAMA_TOTAL_MARGIN_MIB;
}
