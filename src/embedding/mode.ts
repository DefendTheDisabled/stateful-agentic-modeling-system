import type { EmbeddingDevice, EmbeddingMode } from '../types.js';

export type EmbeddingModeSource = 'default' | 'global' | 'custom';
export interface EmbeddingModeResolution {
  readonly mode: EmbeddingMode;
  readonly source: EmbeddingModeSource;
  readonly anomaly?: string;
}

export const PROJECT_CPU_MODE_ANOMALY = "This project's configuration sets CPU-only, but embedding mode is a computer setting and is read only from global configuration.";

/** Resolve once from the actual layers, never from a platform default or failure. */
export function resolveEmbeddingMode(layers: {
  readonly global?: Readonly<Record<string, unknown>> | null;
  readonly custom?: Readonly<Record<string, unknown>> | null;
  readonly project?: Readonly<Record<string, unknown>> | null;
  readonly brokerEnabled?: boolean;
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
  return { mode: value === 'cpu' ? 'cpu_only' : 'gpu', source,
    ...(layers.project?.[key] === 'cpu' ? { anomaly: PROJECT_CPU_MODE_ANOMALY } : {}) };
}

/** GPU mode has one GPU device and no cross-class fallback (including rollback). */
export function embeddingDeviceChain(mode: EmbeddingMode = 'gpu', _device?: EmbeddingDevice): string[] {
  return mode === 'cpu_only' ? ['cpu'] : ['webgpu'];
}
