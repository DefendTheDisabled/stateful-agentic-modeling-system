/**
 * CP-stm-108: the provider serving one vector space, for per-space query embedding.
 * Contract: Artifacts_Agents/relay-files/2026-10-31T13-45_report_cp108-state-vector-accessor-contract.md (v1.1) section 5.
 * The search chooses the request's space, calls providerForSpace, then the existing queryVector(provider, text, kind).
 *
 * Rulings: a declared outage returns no provider with the reason until CP-106's retry deadline is due; then an
 * ordinary call is admitted and starts that attempt (ISC 13856). No probe, no timer. Cold start is not an outage;
 * failing to get the vector within the binding's establishment patience is an outage for that call only, reported
 * by queryVector as `query_embedding_missed` / `service_starting` (ISC 13809).
 */
import type { EmbeddingProvider } from '../types.js';
import type { MeaningSkipReason } from './vector-space.js';
import { labelFor, NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE } from './vector-space.js';
import { spaceHealth, tagSpaceProvider } from './space-health.js';
import { bindingSpaceRefusal, composeSpaceBroker, markSpaceRefused, spaceRuntimeDirectory, type SpaceBrokerOptions } from './broker/space-broker.js';
import { loadGpuRecoverySnapshot, machineBootEpochMs } from './broker/failure-record.js';
import { resolveRuntimeDirectoryWithBranch } from './broker/discovery.js';

export type SpaceProviderResult =
  | { readonly provider: EmbeddingProvider; readonly attempt?: 'recovery' }
  | { readonly provider: null; readonly reason: MeaningSkipReason };
export type SpacePairResult =
  | { readonly foreground: EmbeddingProvider; readonly background: EmbeddingProvider; readonly attempt?: 'recovery' }
  | { readonly foreground: null; readonly background: null; readonly reason: MeaningSkipReason };

/** The composition context of a tool-layer provider: registered by the plugin's broker composition only. */
const CONTEXTS = Symbol.for('dtd.sams.embedding-space-contexts');
const realm = globalThis as unknown as Record<symbol, unknown>;
function contexts(): WeakMap<object, SpaceBrokerOptions> {
  if (!realm[CONTEXTS]) realm[CONTEXTS] = new WeakMap<object, SpaceBrokerOptions>();
  return realm[CONTEXTS] as WeakMap<object, SpaceBrokerOptions>;
}
/** Called where the nomic broker pair is composed. A provider without a context (broker disabled, refused
 * composition, external) cannot serve another space: that is `space_unavailable_here`, not an outage. */
export function registerSpaceContext(providers: readonly object[], options: SpaceBrokerOptions): void {
  for (const provider of providers) contexts().set(provider, options);
}

const NOMIC_CPU_LABEL = labelFor('cpu/q8')!;

/** The realm's own CP-106 schedule. Read-only: it neither elects nor writes a record. */
function recoveryGate(options: SpaceBrokerOptions, now: number):
  { readonly due: true } | { readonly due: false; readonly reason: 'gpu_recovering' | 'gpu_needs_attention' } {
  try {
    const dir = spaceRuntimeDirectory(options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch().path, QWEN3_8B_SPACE);
    // The boot epoch is the machine's, read from the real clock; `now` is only the evaluation time.
    const snapshot = loadGpuRecoverySnapshot(dir, { nowMs: now, bootEpochMs: machineBootEpochMs() });
    if (snapshot.recordsUnusable) return { due: false, reason: 'gpu_recovering' };
    if (now >= snapshot.earliestRetryAtMs) return { due: true };
    return { due: false, reason: snapshot.state === 'needs_attention' ? 'gpu_needs_attention' : 'gpu_recovering' };
  } catch {
    return { due: false, reason: 'gpu_recovering' };
  }
}

/** Both classes for one space: foreground for questions, background for stream B's drains. */
export function spaceProviders(provider: EmbeddingProvider, spaceId: string, now = Date.now()): SpacePairResult {
  const label = spaceId.split('@')[0];
  const mode = provider.embeddingMode ?? 'gpu';
  if (label === NOMIC_GPU_SPACE_LABEL || label === NOMIC_CPU_LABEL) {
    // The tool-layer provider is nomic's composition in this computer's mode; its results carry their own attribution.
    if ((label === NOMIC_GPU_SPACE_LABEL) !== (mode === 'gpu')) return { foreground: null, background: null, reason: 'space_unavailable_here' };
    return { foreground: provider, background: provider };
  }
  if (spaceId !== QWEN3_8B_SPACE.spaceId) return { foreground: null, background: null, reason: 'binding_not_admitted' };
  const options = contexts().get(provider);
  if (!options || mode !== 'gpu') return { foreground: null, background: null, reason: 'space_unavailable_here' };
  const health = spaceHealth(spaceId);
  if (health.state === 'unservable') return { foreground: null, background: null, reason: health.reason ?? 'space_unavailable_here' };
  let attempt = false;
  if (health.state === 'outage') {
    // A realm that refused setup or capacity exits like an outage; its record says which (2.2.5).
    const refused = bindingSpaceRefusal(QWEN3_8B_SPACE, options);
    if (refused !== null) { markSpaceRefused(spaceId, refused); return { foreground: null, background: null, reason: refused.kind }; }
    const gate = recoveryGate(options, now);
    if (!gate.due) return { foreground: null, background: null, reason: gate.reason };
    attempt = true;
  }
  const composed = composeSpaceBroker(QWEN3_8B_SPACE, options);
  if (!composed.ok) {
    return { foreground: null, background: null,
      reason: composed.reason === 'realm_composition_conflict' ? 'space_unavailable_here' : composed.reason };
  }
  const { foreground, background } = composed.composition.providers;
  tagSpaceProvider(foreground, spaceId); tagSpaceProvider(background, spaceId);
  return { foreground: foreground as unknown as EmbeddingProvider, background: background as unknown as EmbeddingProvider,
    ...(attempt ? { attempt: 'recovery' as const } : {}) };
}

/** The provider serving exactly `spaceId` on this computer, or null with the reason this computer cannot serve it
 * (broker disabled, no admitted binding, card too small, realm refused). `provider` is the one the tool layer passes. */
export function providerForSpace(provider: EmbeddingProvider, spaceId: string):
  { readonly provider: EmbeddingProvider; readonly attempt?: 'recovery' } | { readonly provider: null; readonly reason: MeaningSkipReason } {
  const pair = spaceProviders(provider, spaceId);
  if (pair.foreground === null) return { provider: null, reason: pair.reason };
  return { provider: pair.foreground, ...(pair.attempt ? { attempt: pair.attempt } : {}) };
}
