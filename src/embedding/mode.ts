import type { EmbeddingDevice, EmbeddingMode } from '../types.js';
import { defaultEmbeddingSelection, type DefaultEmbeddingSelection } from './default-selection.js';

export type EmbeddingModeSource = 'default' | 'detected' | 'global' | 'custom';
/** The computer-level key that sets the mode in a given configuration; 'cpu' on it selects CPU-only (CP-stm-106 G1 M2/M3). */
export type EmbeddingModeKey = 'embedding_broker_execution_provider' | 'embedding_device';

export interface EmbeddingModeResolution {
  readonly mode: EmbeddingMode;
  readonly source: EmbeddingModeSource;
  /** The computer key that controls the mode here; setting it to 'cpu' in global configuration selects CPU-only. */
  readonly key: EmbeddingModeKey;
  readonly anomaly?: string;
}
/** Shared read/schedule gate. A detected processor result still remeasures on the next boot. */
export function shouldReadGpuFacts(platform: string, mode: Pick<EmbeddingModeResolution, 'mode' | 'source'>): boolean {
  return platform === 'linux' ? mode.source === 'detected'
    : platform === 'win32' && !(['global', 'custom'].includes(mode.source) && mode.mode === 'cpu_only');
}

export const PROJECT_CPU_MODE_ANOMALY = "This project's configuration sets CPU-only, but embedding mode is a computer setting and is read only from global configuration.";

/**
 * Nomic GPU capability stays Windows-only. The engine has a separate static platform fact below.
 * Neither is hardware detection or a failure-driven mode switch (state-model:1558).
 * GPU_EMBEDDING_PLATFORMS/buildHasGpuEmbedding remain compatibility names for the nomic capability.
 */
export const GPU_EMBEDDING_PLATFORMS: readonly string[] = Object.freeze(['win32']);
export const ENGINE_GPU_PLATFORMS: readonly string[] = Object.freeze(['win32', 'linux']);
/** Static capability facts, not a hardware observation or permission to fall back. */
export function buildHasNomicGpu(platform: string = process.platform): boolean {
  return GPU_EMBEDDING_PLATFORMS.includes(platform);
}
export function buildHasEngineGpu(platform: string = process.platform): boolean {
  return ENGINE_GPU_PLATFORMS.includes(platform);
}

/** Whether this build has a GPU embedding binding on `platform` (a Node platform name). */
export function buildHasGpuEmbedding(platform: string = process.platform): boolean {
  return buildHasNomicGpu(platform);
}

/** The embedding mode a computer gets with no computer-level mode setting. */
export function platformDefaultEmbeddingMode(platform: string = process.platform): EmbeddingMode {
  return defaultEmbeddingSelection(platform).mode;
}

/**
 * Resolve once from the actual computer layers; absent a setting, use the immutable default selection.
 * Configuration resolution never probes. A project or a service failure never supplies a mode.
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
  readonly defaultSelection?: DefaultEmbeddingSelection;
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
  if (value === undefined && (layers.platform ?? process.platform) === 'linux') source = 'detected';
  const mode: EmbeddingMode = value === undefined ? (layers.defaultSelection ?? defaultEmbeddingSelection(layers.platform)).mode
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
  const fact = process.platform === 'linux'
    ? 'Nomic has no GPU build on this platform. The Linux x86-64 Qwen3-8B GPU path requires the embedding broker, not in-process embedding.'
    : 'This platform has no qualified GPU embedding binding in this build.';
  return `${fact} For a CPU-only computer, set ${key} to cpu in ${where}, then reopen. Do not use CPU-only as a remedy for a failing GPU: entries with GPU-space vectors are searched by words only in CPU-only mode.`;
}

/** GPU mode has one GPU device and no cross-class fallback (including rollback). */
export function embeddingDeviceChain(mode: EmbeddingMode = 'gpu', _device?: EmbeddingDevice): string[] {
  return mode === 'cpu_only' ? ['cpu'] : ['webgpu'];
}
