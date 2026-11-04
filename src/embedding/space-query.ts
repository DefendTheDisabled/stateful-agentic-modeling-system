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
import { liftSpaceRefusal, spaceHealth, tagSpaceProvider } from './space-health.js';
import { bindingSpaceRefusal, composeSpaceBroker, markSpaceRefused, setupRefusalLifted, spaceBrokerPrecondition, spaceRuntimeDirectory,
  type SpaceBrokerOptions } from './broker/space-broker.js';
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
const UNSHARED = Symbol.for('dtd.sams.embedding-space-unshared-compositions');
function unsharedCompositions(): WeakMap<SpaceBrokerOptions, Extract<ReturnType<typeof composeSpaceBroker>, { ok: true }>> {
  if (!realm[UNSHARED]) realm[UNSHARED] = new WeakMap();
  return realm[UNSHARED] as WeakMap<SpaceBrokerOptions, Extract<ReturnType<typeof composeSpaceBroker>, { ok: true }>>;
}

const NOMIC_CPU_LABEL = labelFor('cpu/q8')!;

function recoverySnapshot(options: SpaceBrokerOptions, now: number) {
  const dir = spaceRuntimeDirectory(options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch().path, QWEN3_8B_SPACE);
  return loadGpuRecoverySnapshot(dir, { nowMs: now, bootEpochMs: machineBootEpochMs() });
}
/** The realm's own CP-106 schedule. Read-only: it neither elects nor writes a record. */
function recoveryGate(options: SpaceBrokerOptions, now: number):
  { readonly due: true } | { readonly due: false; readonly reason: 'gpu_recovering' | 'gpu_needs_attention' } {
  try {
    // The boot epoch is the machine's, read from the real clock; `now` is only the evaluation time.
    const snapshot = recoverySnapshot(options, now);
    if (snapshot.recordsUnusable) return { due: false, reason: 'gpu_recovering' };
    if (now >= snapshot.earliestRetryAtMs) return { due: true };
    return { due: false, reason: snapshot.state === 'needs_attention' ? 'gpu_needs_attention' : 'gpu_recovering' };
  } catch {
    return { due: false, reason: 'gpu_recovering' };
  }
}

/**
 * The facts that decide whether this computer serves a space at all, shared by spaceProviders and
 * spaceServableHere. Process-free: it never composes a broker, starts a supervisor or worker, or reads the model.
 * Cost: a WeakMap lookup and the in-process health cell; only during a declared 8B outage, one read of the realm's
 * small refusal record plus up to 58 stats (bindingSpaceRefusal); only while a setup refusal holds, up to 58 stats
 * (the 57 pinned files and the receipt, compared with their metadata captured at refusal). No timer.
 */
type SpaceGate =
  | { readonly kind: 'nomic' }
  | { readonly kind: 'refused'; readonly reason: MeaningSkipReason }
  | { readonly kind: 'served'; readonly options: SpaceBrokerOptions; readonly outage: boolean };
function spaceGate(provider: EmbeddingProvider, spaceId: string): SpaceGate {
  const label = spaceId.split('@')[0];
  const mode = provider.embeddingMode ?? 'gpu';
  if (label === NOMIC_GPU_SPACE_LABEL || label === NOMIC_CPU_LABEL) {
    if (provider.platformUnavailable) return { kind: 'refused', reason: 'space_unavailable_here' };
    // The tool-layer provider is nomic's composition in this computer's mode; its results carry their own attribution.
    if ((label === NOMIC_GPU_SPACE_LABEL) !== (mode === 'gpu')) return { kind: 'refused', reason: 'space_unavailable_here' };
    return { kind: 'nomic' };
  }
  if (spaceId !== QWEN3_8B_SPACE.spaceId) return { kind: 'refused', reason: 'binding_not_admitted' };
  const options = contexts().get(provider);
  if (!options || mode !== 'gpu') return { kind: 'refused', reason: 'space_unavailable_here' };
  const precondition = spaceBrokerPrecondition(QWEN3_8B_SPACE, options);
  if (precondition !== null) return { kind: 'refused', reason: precondition };
  const health = spaceHealth(spaceId);
  if (health.state === 'unservable') {
    // 2.2.5: a setup refusal is retried once watched metadata differs from its refusal-time observation;
    // the call that sees the change starts that retry. A capacity refusal holds for the process: the card's total
    // memory cannot change while it runs, so only a restart retries it.
    const lifted = health.reason === 'model_setup_refused' && health.refusedFilesFingerprint !== undefined
      && setupRefusalLifted(options, health.refusedFilesFingerprint);
    if (!lifted) return { kind: 'refused', reason: health.reason ?? 'space_unavailable_here' };
    liftSpaceRefusal(spaceId);
  }
  if (health.state === 'outage') {
    // A realm that refused setup or capacity exits like an outage; its record says which (2.2.5).
    const refused = bindingSpaceRefusal(QWEN3_8B_SPACE, options);
    if (refused !== null) { markSpaceRefused(spaceId, refused); return { kind: 'refused', reason: refused.kind }; }
    return { kind: 'served', options, outage: true };
  }
  return { kind: 'served', options, outage: false };
}

/**
 * Can this computer serve `spaceId` at all? For stream B's reconciliation (SpaceSwitchEnvironment.canServe):
 * a project pinned to a space this computer cannot serve parks; one it serves fills, pausing on per-space health.
 * Sticky conditions are unservable: space_unavailable_here (no broker context, broker disabled, CPU-only, other
 * platform), binding_not_admitted, model_setup_refused, insufficient_gpu_memory (the card's total is too small).
 * Transient ones are servable: a declared outage, gpu_recovering, gpu_needs_attention, and a load that failed for
 * want of free memory (CP-106's out-of-memory incident, 12 S6). Same facts as providerForSpace; never starts a
 * worker or loads the model. A setup or capacity refusal becomes known when this computer's first 8B start
 * reports it; until then the space reads servable, and the first fill's start is what discovers it.
 */
export function spaceServableHere(base: EmbeddingProvider, spaceId: string):
  { readonly servable: true } | { readonly servable: false; readonly reason: MeaningSkipReason } {
  const gate = spaceGate(base, spaceId);
  return gate.kind === 'refused' ? { servable: false, reason: gate.reason } : { servable: true };
}

/** The opened project's continuation may wake ordinary due work at this deadline. No composition, election or probe;
 * sticky refusals and unusable records supply no retry permission. The caller still uses spaceProviders at the wake. */
export function spaceRecoveryRetryAt(base: EmbeddingProvider, spaceId: string, now = Date.now()): number | null {
  try {
    const gate = spaceGate(base, spaceId);
    if (gate.kind !== 'served' || !gate.outage) return null;
    const snapshot = recoverySnapshot(gate.options, now);
    return snapshot.recordsUnusable ? null : snapshot.earliestRetryAtMs;
  } catch { return null; }
}

/** Both classes for one space: foreground for questions, background for stream B's drains. */
export function spaceProviders(provider: EmbeddingProvider, spaceId: string, now = Date.now()): SpacePairResult {
  const gated = spaceGate(provider, spaceId);
  if (gated.kind === 'refused') return { foreground: null, background: null, reason: gated.reason };
  if (gated.kind === 'nomic') return { foreground: provider, background: provider };
  const { options } = gated;
  let attempt = false;
  if (gated.outage) {
    const gate = recoveryGate(options, now);
    if (!gate.due) return { foreground: null, background: null, reason: gate.reason };
    attempt = true;
  }
  // An unshared context (tests, explicit overrides) composes ONCE: a second client in this process would meet the
  // supervisor's one-connection-per-plugin-process rule (§5, honest-duplicate refusal) and get all-null results.
  // Shared contexts (production) already reuse the realm slot.
  const composed = options.realmShared ? composeSpaceBroker(QWEN3_8B_SPACE, options)
    : unsharedCompositions().get(options) ?? composeSpaceBroker(QWEN3_8B_SPACE, options);
  if (composed.ok && !options.realmShared) unsharedCompositions().set(options, composed);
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
