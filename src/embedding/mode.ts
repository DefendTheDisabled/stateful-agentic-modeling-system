import type { EmbeddingDevice, EmbeddingMode } from '../types.js';

export type EmbeddingModeSource = 'default' | 'global' | 'custom';
export interface EmbeddingModeResolution {
  readonly mode: EmbeddingMode;
  readonly source: EmbeddingModeSource;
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
 */
export function resolveEmbeddingMode(layers: {
  readonly global?: Readonly<Record<string, unknown>> | null;
  readonly custom?: Readonly<Record<string, unknown>> | null;
  readonly project?: Readonly<Record<string, unknown>> | null;
  readonly brokerEnabled?: boolean;
  /** Node platform name; defaults to this process's platform. */
  readonly platform?: string;
}): EmbeddingModeResolution {
  let enabled = true;
  for (const layer of [layers.global, layers.custom, layers.project]) {
    if (typeof layer?.embedding_broker_enabled === 'boolean') enabled = layer.embedding_broker_enabled;
  }
  enabled = layers.brokerEnabled ?? enabled;
  const key = enabled ? 'embedding_broker_execution_provider' : 'embedding_device';
  let value: unknown;
  let source: EmbeddingModeSource = 'default';
  for (const [name, layer] of [['global', layers.global], ['custom', layers.custom]] as const) {
    const candidate = layer?.[key];
    if (enabled ? candidate === 'cpu' || candidate === 'webgpu'
      : ['auto', 'cpu', 'webgpu', 'dml', 'cuda'].includes(candidate as string)) {
      value = candidate;
      source = name;
    }
  }
  const mode: EmbeddingMode = value === undefined ? platformDefaultEmbeddingMode(layers.platform)
    : value === 'cpu' ? 'cpu_only' : 'gpu';
  return { mode, source,
    ...(layers.project?.[key] === 'cpu' ? { anomaly: PROJECT_CPU_MODE_ANOMALY } : {}) };
}

/** GPU mode has one GPU device and no cross-class fallback (including rollback). */
export function embeddingDeviceChain(mode: EmbeddingMode = 'gpu', _device?: EmbeddingDevice): string[] {
  return mode === 'cpu_only' ? ['cpu'] : ['webgpu'];
}
