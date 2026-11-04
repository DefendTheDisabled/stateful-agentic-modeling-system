/** CP-stm-122: finite, immutable engine launch transport; no probing or runtime acquisition. */
import { QWEN3_8B_GGUF } from '../../core/model-artifact-data.js';
import { llamaModel } from '../llama-models.js';
export function isLlamaProvider(provider: unknown): provider is LlamaLaunchSelection['provider'] {
  return provider === 'llamacpp-cuda' || provider === 'llamacpp-vulkan';
}
/** Producing identity, not policy selection or admission. Linux Vulkan is deliberately absent. */
export function llamaBindingFor(platform: string = process.platform, provider: LlamaLaunchSelection['provider'] = 'llamacpp-cuda'):
  'llamacpp-cuda/q8_0' | 'llamacpp-cuda-linux/q8_0' | 'llamacpp-vulkan/q8_0' {
  if (provider === 'llamacpp-vulkan') {
    if (platform !== 'win32') throw new RangeError('CP122_VULKAN_WINDOWS_ONLY');
    return 'llamacpp-vulkan/q8_0';
  }
  return platform === 'linux' ? 'llamacpp-cuda-linux/q8_0' : 'llamacpp-cuda/q8_0';
}
export interface LlamaLaunchSelection {
  readonly provider: 'llamacpp-cuda' | 'llamacpp-vulkan'; readonly modelManifest: string;
  readonly deviceIndex: number; readonly deviceName: string;
}
export const LLAMA_SELECTION_FLAGS = ['--model-manifest', '--device-index', '--device-name'] as const;
export function isLlamaLaunchSelection(selection: LlamaLaunchSelection): boolean {
  return !!selection && isLlamaProvider(selection.provider) && !!llamaModel(selection.modelManifest)
    && Number.isSafeInteger(selection.deviceIndex) && selection.deviceIndex >= 0
    && typeof selection.deviceName === 'string' && selection.deviceName.length <= 256
    && !/[\x00-\x1f\x7f]/.test(selection.deviceName);
}
/** No flags denotes the incumbent CUDA0/8B launch, not a license to guess another model. */
export function parseLlamaSelection(values: ReadonlyMap<string, string>, provider: string): LlamaLaunchSelection | null | undefined {
  if (!LLAMA_SELECTION_FLAGS.some(flag => values.has(flag))) return undefined;
  const manifest = values.get('--model-manifest'), index = values.get('--device-index'), name = values.get('--device-name');
  if ((provider !== 'llamacpp-cuda' && provider !== 'llamacpp-vulkan') || manifest === undefined || index === undefined || name === undefined
    || !/^(0|[1-9]\d*)$/.test(index)) return null;
  const selection: LlamaLaunchSelection = { provider, modelManifest: manifest, deviceIndex: Number(index), deviceName: name };
  return isLlamaLaunchSelection(selection) ? Object.freeze(selection) : null;
}
export function llamaSelectionArguments(selection?: LlamaLaunchSelection): string[] {
  if (!selection) return [];
  if (!isLlamaLaunchSelection(selection)) throw new RangeError('CP122_INVALID_LLAMA_SELECTION');
  return ['--model-manifest', selection.modelManifest, '--device-index', String(selection.deviceIndex), '--device-name', selection.deviceName];
}
export function incumbentLlamaSelection(manifest: string = QWEN3_8B_GGUF.sha256): LlamaLaunchSelection {
  return Object.freeze({ provider: 'llamacpp-cuda', modelManifest: manifest, deviceIndex: 0, deviceName: '' });
}
