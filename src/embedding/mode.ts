import type { EmbeddingDevice, EmbeddingMode } from '../types.js';
import { samsDebug } from '../core/debug.js';
import { admittedBindings, labelFor, NOMIC_GPU_SPACE_LABEL, type VectorSpace } from './vector-space.js';

export type EmbeddingModeSource = 'default' | 'global' | 'custom';
/** The computer-level key that sets the mode in a given configuration; 'cpu' on it selects CPU-only (CP-stm-106 G1 M2/M3). */
export type EmbeddingModeKey = 'embedding_broker_execution_provider' | 'embedding_device';

export interface EmbeddingModeResolution {
  readonly mode: EmbeddingMode;
  readonly source: EmbeddingModeSource;
  /** The computer key that controls the mode here; setting it to 'cpu' in global configuration selects CPU-only. */
  readonly key: EmbeddingModeKey;
  readonly anomaly?: string;
}

export const PROJECT_CPU_MODE_ANOMALY = "This project's configuration sets CPU-only, but embedding mode is a computer setting and is read only from global configuration.";

/**
 * The platforms on which THIS BUILD has a qualified GPU embedding binding: a static build capability, defined
 * once here and never sensed at run time (no device probe, no failure-driven switch). CP-093 C1 adds 'linux'
 * when it lands its CUDA binding. Principal's ruling (CP-stm-106 G1 option 3, 2026-10-26; H3 pending the Linux
 * Principal): a platform with a GPU binding defaults to GPU-only (state-model:1558); a platform without one
 * defaults to the explicit CPU-only single space. Only computer-level configuration overrides either default.
 */
export const GPU_EMBEDDING_PLATFORMS: readonly string[] = Object.freeze(['win32']);

/** Whether this build has a GPU embedding binding on `platform` (a Node platform name). */
export function buildHasGpuEmbedding(platform: string = process.platform): boolean {
  return GPU_EMBEDDING_PLATFORMS.includes(platform);
}

/** The embedding mode a computer gets with no computer-level mode setting. */
export function platformDefaultEmbeddingMode(platform: string = process.platform): EmbeddingMode {
  return buildHasGpuEmbedding(platform) ? 'gpu' : 'cpu_only';
}

/**
 * Resolve once from the actual computer layers; with no computer-level setting, from this build's platform
 * capability above. Never from a project layer, a runtime probe or a failure.
 *
 * CP-stm-106 G1 M2: the computer layers choose WHICH key controls (the broker provider key when the computer's
 * transport is the broker, `embedding_device` when it is the in-process path) as well as its value. A project may
 * still choose its own transport through `embedding_broker_enabled`, but that transport then runs in this
 * computer-level mode (plugin/config.ts derives both transports' devices from the mode); it never selects which
 * computer key is read.
 */
export function resolveEmbeddingMode(layers: {
  readonly global?: Readonly<Record<string, unknown>> | null;
  readonly custom?: Readonly<Record<string, unknown>> | null;
  readonly project?: Readonly<Record<string, unknown>> | null;
  /** The effective (project-merged) transport. Used only to recognise a project's own CPU request; never for the mode. */
  readonly brokerEnabled?: boolean;
  /** Node platform name; defaults to this process's platform. */
  readonly platform?: string;
}): EmbeddingModeResolution {
  // The computer's transport: the broker unless a computer layer disables it (the shipped default is enabled).
  let computerBroker = true;
  for (const layer of [layers.global, layers.custom]) {
    if (typeof layer?.embedding_broker_enabled === 'boolean') computerBroker = layer.embedding_broker_enabled;
  }
  const key: EmbeddingModeKey = computerBroker ? 'embedding_broker_execution_provider' : 'embedding_device';
  let value: unknown;
  let source: EmbeddingModeSource = 'default';
  for (const [name, layer] of [['global', layers.global], ['custom', layers.custom]] as const) {
    const candidate = layer?.[key];
    if (computerBroker ? candidate === 'cpu' || candidate === 'webgpu'
      : ['auto', 'cpu', 'webgpu', 'dml', 'cuda'].includes(candidate as string)) {
      value = candidate;
      source = name;
    }
  }
  const mode: EmbeddingMode = value === undefined ? platformDefaultEmbeddingMode(layers.platform)
    : value === 'cpu' ? 'cpu_only' : 'gpu';
  // A project asking for CPU, on the computer's key or on the key of the transport it selected, is ignored with an anomaly.
  const projectTransportKey = (layers.brokerEnabled ?? computerBroker) ? 'embedding_broker_execution_provider' : 'embedding_device';
  const projectCpu = layers.project?.[key] === 'cpu' || layers.project?.[projectTransportKey] === 'cpu';
  return { mode, source, key, ...(projectCpu ? { anomaly: PROJECT_CPU_MODE_ANOMALY } : {}) };
}

/**
 * The setup action for a platform with no GPU binding in this build (CP-stm-106 G1 M3/M3-L): it names the key that controls
 * the mode in THIS configuration (from resolveEmbeddingMode), the value that selects CPU-only, and the computer configuration
 * file whose value won, so following it works on a broker- or in-process-controlled computer, global or custom layer alike.
 */
export function cpuOnlySetupAction(key: EmbeddingModeKey = 'embedding_broker_execution_provider', file?: string): string {
  // M3-L: name the computer configuration file whose value won (the custom layer overrides global), when known.
  const where = file ? `the computer configuration file ${file}` : 'global configuration';
  return `This platform has no qualified GPU embedding binding in this build. For a CPU-only computer, set ${key} to cpu in ${where}, then reopen. Do not use CPU-only as a remedy for a failing GPU: entries with GPU-space vectors are searched by words only in CPU-only mode.`;
}

/** GPU mode has one GPU device and no cross-class fallback (including rollback). */
export function embeddingDeviceChain(mode: EmbeddingMode = 'gpu', _device?: EmbeddingDevice): string[] {
  return mode === 'cpu_only' ? ['cpu'] : ['webgpu'];
}

/** A label nominates a binding; a full ID constrains its exact verified manifests. */
export const DEFAULT_EMBEDDING_GPU_SPACE = NOMIC_GPU_SPACE_LABEL;
export interface EmbeddingSpaceSelection { readonly gpuSpace: string; readonly retiredSpaces: string[] }
const fullSpaceId = /^[^\s@]+\/[^/\s@]+\/[^/\s@]+@[0-9a-f]{16}$/;
export function isFullSpaceId(value: unknown): value is string { return typeof value === 'string' && fullSpaceId.test(value); }

/** Computer layers only. Invalid explicit selection warns and uses the shipped default (owner ACK, ISC 13800).
 * No project, GPU probe, health event or fallback supplies a selection or finalises a move.
 */
export function resolveEmbeddingSpaceSelection(layers: {
  readonly global?: Readonly<Record<string, unknown>> | null;
  readonly custom?: Readonly<Record<string, unknown>> | null;
}): EmbeddingSpaceSelection {
  let gpuSpace = DEFAULT_EMBEDDING_GPU_SPACE;
  let retiredSpaces: string[] = [];
  const labels = admittedBindings('gpu').map(binding => labelFor(binding)!);
  for (const layer of [layers.global, layers.custom]) {
    if (!layer) continue;
    if (Object.hasOwn(layer, 'embedding_gpu_space')) {
      const selection = layer.embedding_gpu_space;
      const label = typeof selection === 'string' ? selection.split('@')[0] : null;
      if (typeof selection === 'string' && labels.includes(label!)
        && (selection === label || isFullSpaceId(selection))) gpuSpace = selection;
      else {
        samsDebug.warn('config', 'Invalid embedding_gpu_space — using the default');
        gpuSpace = DEFAULT_EMBEDDING_GPU_SPACE;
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
  return { gpuSpace, retiredSpaces };
}

/** A mismatched full ID is a refusal, not permission to fall back to the nominated label's space. */
export function gpuSpaceSelectionMatches(selection: string, produced: VectorSpace): boolean {
  return selection === produced.label || selection === produced.spaceId;
}
