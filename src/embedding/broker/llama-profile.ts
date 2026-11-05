/** CP-stm-108: model-free profile v3. The ONNX v2 core is deliberately unchanged. */
import { llamaBuildFor, llamaRuntimeArtifacts, QWEN3_8B_GGUF } from '../../core/model-artifacts.js';
import { QI1_QUERY_INSTRUCTION } from '../text-preparation.js';
import { llamaModel } from '../llama-models.js';
import { isLlamaLaunchSelection, type LlamaLaunchSelection } from './llama-selection.js';

export type LlamaUnitItems = 1 | 2 | 4 | 8;
export interface LlamaComparedCore {
  readonly profileVersion: '3';
  readonly engine: 'llama.cpp';
  readonly engineBuild: string;
  readonly engineBinarySha256: string;
  readonly backend: 'cuda' | 'vulkan';
  readonly model: string;
  readonly modelArtifactManifest: string;
  readonly tokenizerArtifactManifest: string;
  readonly executionProvider: 'llamacpp-cuda' | 'llamacpp-vulkan';
  readonly dtype: 'q8_0';
  readonly queryPrefix: string;
  readonly documentPrefix: '';
  readonly textPreparation: 'tq1';
  readonly queryPreparation: 'qi1';
  readonly truncation: 'js-substring-utf16-2048';
  readonly pooling: 'last';
  readonly normalize: true;
  readonly nativeDimensions: number;
  readonly dimensions: 1024;
  readonly slotContext: 4096;
  readonly unitItems: LlamaUnitItems;
  readonly batchSize: 2048;
  readonly microBatchSize: 2048;
  readonly os: 'windows' | 'linux';
  readonly arch: 'x64';
}

const windowsBinary = llamaRuntimeArtifacts('win32').find(file => file.path.endsWith('/llama-server.exe'))!;
const linuxBinary = llamaRuntimeArtifacts('linux').find(file => file.path.endsWith('/llama-server'))!;
const vulkanBinary = llamaRuntimeArtifacts('win32', 'llamacpp-vulkan').find(file => file.path.endsWith('/llama-server.exe'))!;

export function isLlamaUnitItems(value: unknown): value is LlamaUnitItems {
  return value === 1 || value === 2 || value === 4 || value === 8;
}

export function buildLlamaComparedCore(unitItems: LlamaUnitItems = 1, platform: string = process.platform,
  selection?: LlamaLaunchSelection): LlamaComparedCore {
  if (!isLlamaUnitItems(unitItems)) throw new RangeError('CP108_LLAMA_UNIT_ITEMS');
  if (selection && !isLlamaLaunchSelection(selection)) throw new RangeError('CP122_INVALID_LLAMA_SELECTION');
  const model = llamaModel(selection?.modelManifest ?? QWEN3_8B_GGUF.sha256)!;
  if (model.addedMiB[unitItems] === undefined) throw new RangeError('CP122_UNMEASURED_LLAMA_UNIT');
  const provider = selection?.provider ?? 'llamacpp-cuda';
  const build = llamaBuildFor(platform, provider);
  const binary = provider === 'llamacpp-vulkan' ? vulkanBinary : platform === 'linux' ? linuxBinary : windowsBinary;
  return {
    profileVersion: '3', engine: 'llama.cpp', engineBuild: build.tag,
    engineBinarySha256: binary.sha256, backend: provider === 'llamacpp-vulkan' ? 'vulkan' : 'cuda', model: model.modelId,
    modelArtifactManifest: model.artifact.sha256, tokenizerArtifactManifest: model.artifact.sha256,
    executionProvider: provider, dtype: 'q8_0', queryPrefix: QI1_QUERY_INSTRUCTION,
    documentPrefix: '', textPreparation: 'tq1', queryPreparation: 'qi1',
    truncation: 'js-substring-utf16-2048', pooling: 'last', normalize: true,
    nativeDimensions: model.nativeDims, dimensions: 1024, slotContext: 4096, unitItems,
    batchSize: 2048, microBatchSize: 2048, os: platform === 'linux' ? 'linux' : 'windows', arch: 'x64',
  };
}

export const LLAMA_COMPARED_CORE_KEYS: readonly string[] = Object.freeze(Object.keys(buildLlamaComparedCore()).sort());

/** Exact shape AND values. A v3 peer cannot smuggle ONNX fields or a different model/build. */
export function isLlamaComparedCore(value: unknown, platform: string = process.platform): value is LlamaComparedCore {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>, keys = Object.keys(o).sort();
  if (o.profileVersion !== '3' || !isLlamaUnitItems(o.unitItems)
    || keys.length !== LLAMA_COMPARED_CORE_KEYS.length
    || keys.some((key, i) => key !== LLAMA_COMPARED_CORE_KEYS[i])) return false;
  const model = typeof o.modelArtifactManifest === 'string' ? llamaModel(o.modelArtifactManifest) : null;
  if (!model || model.addedMiB[o.unitItems] === undefined
    || (o.executionProvider !== 'llamacpp-cuda' && o.executionProvider !== 'llamacpp-vulkan')
    || (o.executionProvider === 'llamacpp-vulkan' && platform !== 'win32')) return false;
  const expected = buildLlamaComparedCore(o.unitItems, platform,
    { provider: o.executionProvider, modelManifest: model.artifact.sha256, deviceIndex: 0, deviceName: '' });
  return keys.every(key => o[key] === expected[key as keyof LlamaComparedCore]);
}
