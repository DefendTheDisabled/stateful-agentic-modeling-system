/**
 * CP-stm-108 C10: one broker realm per additional vector space. Nomic keeps the existing
 * composition (`production.ts`) and runtime directory R; every other space is a realm at
 * `R/spaces/<space8>`, elected and supervised by the same code, with its own health cell.
 *
 * Composition is cheap and process-free: no supervisor, worker, server or model read happens until
 * the first embed. The host's artifact check (size, modification time and receipt; a full re-hash
 * only when those differ) runs before discovery, inside establishment, never at composition.
 */
import { join } from 'node:path';
import { samsDebug } from '../../core/debug.js';
import { modelArtifactReceiptPath, verifyModelArtifacts, QWEN3_8B_GGUF, llamaModelBundleArtifacts } from '../../core/model-artifacts.js';
import { llamaModel, llamaModelForSpace, llamaModelEnabled } from '../llama-models.js';
import { bindingAdmitted } from './binding-admissions.js';
import { incumbentLlamaSelection, llamaBindingFor, isLlamaLaunchSelection, type LlamaLaunchSelection } from './llama-selection.js';
import { bindingCostFor } from '../binding-cost.js';
import { setSpaceUnservable, spaceAvailabilityHooks } from '../space-health.js';
import type { VectorSpace } from '../vector-space.js';
import { AvailabilitySeam } from './availability.js';
import { BrokerClient, type AutoStartConfig } from './client.js';
import {
  CROSS_GENERATION_FAILURE_COOLDOWN_MS, CROSS_GENERATION_FAILURE_THRESHOLD, CROSS_GENERATION_FAILURE_WINDOW_MS,
  HANDSHAKE_DEADLINE_MS, SUPERVISOR_TEARDOWN_LOCK_WAIT_MS, resolveModelsRoot,
} from './constants.js';
import { resolveRuntimeDirectoryWithBranch } from './discovery.js';
import { brokerJoinOnly, EmbeddingRootInvalidError } from './runtime-root.js';
import { buildLlamaComparedCore, isLlamaUnitItems, type LlamaUnitItems } from './llama-profile.js';
import { productionConnect, type BrokerComposition } from './production.js';
import { createBrokerProviders } from './provider.js';
import { PROTOCOL_VERSION } from './protocol.js';
import { installSpaceBrokerSlot, lookupSpaceBrokerSlot } from './realm-slot.js';
import { readSpaceRefusal, refusalBinds, spaceModelFiles, watchedFilesFingerprint, type SpaceRefusalRecord } from './space-refusal.js';

export const LLAMA_BINDING = 'llamacpp-cuda/q8_0' as const;
export const llamaProducingBinding = llamaBindingFor;

/**
 * How long an establishing client waits for this realm's supervisor while it answers health `starting`, i.e.
 * while the 8B worker loads. Nomic's STARTING_SUPERVISOR_WAIT_MS (10 s) is shorter than the 8B's measured
 * cold start (G-COLD), and a client whose wait expires refuses the call, which the realm mirror records as an
 * outage: every first use after an idle retirement would then read as an outage, contrary to 12.7 (cold start
 * is not an outage). So the wait is the worker's own READY deadline (worker-host `readyDeadlineMs` default and
 * llama-native's startup loop, both 180 s): a supervisor stays `starting` no longer than that, a refusing one
 * answers `draining` and is not waited on, and a question is still bounded by its foreground patience.
 */
export const LLAMA_START_WAIT_MS = 180_000;

/** Same recipe as stream B's family names (`space-families.ts` space8): the first 8 hex of the space digest. */
export function spaceRealmKey(space: Pick<VectorSpace, 'spaceId'>): string {
  const digest = space.spaceId.split('@')[1] ?? '';
  if (!/^[0-9a-f]{16}$/.test(digest)) throw new Error('CP108_INVALID_SPACE_REALM');
  return digest.slice(0, 8);
}
export function spaceRuntimeDirectory(root: string, space: Pick<VectorSpace, 'spaceId'>): string {
  const raw = join(root, 'spaces', spaceRealmKey(space));
  // One directory authority for composition, refusal, recovery and status. As in
  // nomic's production composition, qualification is Linux-only and model-free.
  return process.platform === 'linux'
    ? (require('./linux-ownership.js') as typeof import('./linux-ownership.js')).qualifyLinuxRuntime(raw).runtimeDirectory : raw;
}

export interface SpaceBrokerOptions {
  /** Explicit computer record root. Worker environments intentionally do not inherit XDG_STATE_HOME. */
  readonly gpuTimingRoot?: string;
  /** One immutable device/backend snapshot. A pin changes only its model identity. */
  readonly llamaSelection?: LlamaLaunchSelection;
  readonly embeddingMode?: 'gpu' | 'cpu_only';
  /** Share across projects in this JavaScript realm. Absent/false keeps standalone (test) compositions. */
  readonly realmShared?: boolean;
  readonly userAuthorizedGpu?: boolean;
  /** CP-097 canonical root M, as nomic's composition resolves it. */
  readonly modelsRoot?: string;
  /** Test seam: an owned receipt beside an immutable model root. Threaded host -> supervisor -> worker. */
  readonly artifactReceiptPath?: string;
  /** Test seam (G-F3B): the server shape. Production uses the binding cost record. */
  readonly unitItems?: LlamaUnitItems;
  /** Test seam (G-COLD): establishment patience. Production uses the binding cost record (capped at 8 s). */
  readonly establishmentPatienceMs?: number;
  /** Test seam: idle retirement. Production uses the binding cost record (30 minutes, D4). */
  readonly idleShutdownMs?: number;
  /** Test seam: the realm root R. Production derives it exactly as nomic does. */
  readonly runtimeRoot?: string;
  /** Test seams (§8.11 native arms): identity-registering supervisor and fault-injecting worker entries.
   * Production uses supervisor-main.ts and worker-llama.ts. */
  readonly supervisorEntry?: string;
  readonly workerEntry?: string;
}

/** Compare with the refusal's captured metadata: up to 58 stats, no model reads or wall-clock comparison. */
export function setupRefusalLifted(options: SpaceBrokerOptions, filesFingerprint: string,
  manifest: string = QWEN3_8B_GGUF.sha256): boolean {
  const modelsRoot = options.modelsRoot ?? resolveModelsRoot();
  return watchedFilesFingerprint(spaceModelFiles(modelsRoot, options.artifactReceiptPath, process.platform, manifest, options.llamaSelection?.provider)) !== filesFingerprint;
}
/**
 * The realm's setup or capacity refusal that binds this process (2.2.5), or null. Read-only; the
 * same reading establishment makes, offered so a declared outage that was really a refusal is
 * reported as the refusal without another attempt.
 */
export function bindingSpaceRefusal(space: Pick<VectorSpace, 'spaceId'>, options: SpaceBrokerOptions): SpaceRefusalRecord | null {
  const modelsRoot = options.modelsRoot ?? resolveModelsRoot();
  const manifest = llamaModelForSpace(space.spaceId)?.artifact.sha256 ?? QWEN3_8B_GGUF.sha256;
  const receiptPath = options.artifactReceiptPath ?? modelArtifactReceiptPath(modelsRoot, manifest, options.llamaSelection?.provider);
  try {
    const runtimeDirectory = spaceRuntimeDirectory(options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch().path, space);
    return refusalBinds(readSpaceRefusal(runtimeDirectory), spaceModelFiles(modelsRoot, receiptPath, process.platform, manifest, options.llamaSelection?.provider));
  } catch { return null; } // no qualified reading is not evidence of a setup refusal
}
/** Apply a binding refusal to the space's health cell. */
export function markSpaceRefused(spaceId: string, refused: SpaceRefusalRecord): void {
  setSpaceUnservable(spaceId, refused.kind, { cause: refused.cause, totalMiB: refused.totalMiB, needMiB: refused.needMiB },
    refused.kind === 'model_setup_refused' && refused.filesFingerprint !== null
      ? { atMs: refused.atMs, filesFingerprint: refused.filesFingerprint } : undefined);
}

export type SpaceBrokerResult =
  | { readonly ok: true; readonly composition: BrokerComposition; readonly unitItems: LlamaUnitItems }
  | { readonly ok: false; readonly reason: 'space_unavailable_here' | 'binding_not_admitted' | 'realm_composition_conflict' | 'embedding_root_invalid' | 'broker_join_only_invalid' };

/** The composition's static refusals, process-free (shared with spaceServableHere): binding, mode, platform, U. */
export function spaceBrokerPrecondition(space: VectorSpace, options: SpaceBrokerOptions,
  platform: { readonly os: string; readonly arch: string } = { os: process.platform, arch: process.arch }):
  'binding_not_admitted' | 'space_unavailable_here' | null {
  const model = llamaModel(space.modelManifest);
  if (!model || space.spaceId !== model.spaceId || space.label !== model.label || !llamaModelEnabled(model)) return 'binding_not_admitted';
  // No CPU path (2.2.5): CPU-only computers keep their own nomic space.
  if ((options.embeddingMode ?? 'gpu') !== 'gpu') return 'space_unavailable_here';
  if (!['win32', 'linux'].includes(platform.os) || platform.arch !== 'x64') return 'space_unavailable_here';
  if (options.llamaSelection && (!isLlamaLaunchSelection(options.llamaSelection)
    || options.llamaSelection.provider === 'llamacpp-vulkan' && platform.os !== 'win32')) return 'space_unavailable_here';
  const binding = llamaProducingBinding(platform.os, options.llamaSelection?.provider);
  if (!bindingAdmitted(binding, model.label)) return 'binding_not_admitted';
  const unit = options.unitItems ?? bindingCostFor(binding, space.modelManifest)?.unitItems;
  if (!isLlamaUnitItems(unit) || model.addedMiB[unit] === undefined) return 'binding_not_admitted';
  return null;
}

export function composeSpaceBroker(space: VectorSpace, options: SpaceBrokerOptions): SpaceBrokerResult {
  if (brokerJoinOnly() === 'invalid') return { ok: false, reason: 'broker_join_only_invalid' };
  const refused = spaceBrokerPrecondition(space, options);
  if (refused !== null) return { ok: false, reason: refused };
  const producingBinding = llamaProducingBinding(process.platform, options.llamaSelection?.provider);
  const cost = bindingCostFor(producingBinding, space.modelManifest)!;
  const unitItems = (options.unitItems ?? cost.unitItems) as LlamaUnitItems;
  const selection = Object.freeze({ ...(options.llamaSelection ?? incumbentLlamaSelection()), modelManifest: space.modelManifest });
  const profile = buildLlamaComparedCore(unitItems, process.platform, selection);
  let runtimeDirectory: string, modelsRoot: string, baseRuntimeDirectory: string;
  try {
    modelsRoot = options.modelsRoot ?? resolveModelsRoot();
    baseRuntimeDirectory = options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch().path;
    runtimeDirectory = spaceRuntimeDirectory(baseRuntimeDirectory, space);
  } catch (error) { return { ok: false, reason: error instanceof EmbeddingRootInvalidError ? 'embedding_root_invalid' : 'space_unavailable_here' }; }
  const idleShutdownMs = options.idleShutdownMs ?? cost.idleRetirementMs;

  if (options.realmShared) {
    const slot = lookupSpaceBrokerSlot(space.spaceId, PROTOCOL_VERSION, runtimeDirectory, profile);
    if (slot.kind === 'conflict') return { ok: false, reason: 'realm_composition_conflict' };
    if (slot.kind === 'compatible') return { ok: true, composition: slot.slot.composition, unitItems };
  }

  const receiptPath = options.artifactReceiptPath ?? modelArtifactReceiptPath(modelsRoot, space.modelManifest, selection.provider);
  const modelFiles = spaceModelFiles(modelsRoot, receiptPath, process.platform, space.modelManifest, selection.provider);
  const autoStart: AutoStartConfig = {
    supervisorEntry: options.supervisorEntry ?? join(import.meta.dir, 'supervisor-main.ts'),
    // Worker entry by binding (C7): the engine worker, not the ONNX worker.
    workerEntry: options.workerEntry ?? join(import.meta.dir, 'worker-llama.ts'),
    cacheRoot: modelsRoot,
    buildIdentity: `sams-${profile.model}-${profile.engineBuild}-root1`,
    executionProvider: selection.provider,
    idleShutdownMs,
    ...(options.userAuthorizedGpu === undefined ? {} : { userAuthorizedGpu: options.userAuthorizedGpu }),
    llamaUnitItems: unitItems,
    // Preserve the old incumbent argv when no detection snapshot was supplied.
    ...(options.llamaSelection || space.modelManifest !== QWEN3_8B_GGUF.sha256 ? { llamaSelection: selection } : {}),
    ...(options.gpuTimingRoot === undefined ? {} : { gpuTimingRoot: options.gpuTimingRoot }),
    ...(options.artifactReceiptPath === undefined ? {} : { artifactReceiptPath: options.artifactReceiptPath }),
    lockWaitMs: SUPERVISOR_TEARDOWN_LOCK_WAIT_MS,
    startWaitMs: LLAMA_START_WAIT_MS,
    failureBound: {
      threshold: CROSS_GENERATION_FAILURE_THRESHOLD,
      windowMs: CROSS_GENERATION_FAILURE_WINDOW_MS,
      cooldownMs: CROSS_GENERATION_FAILURE_COOLDOWN_MS,
    },
  };

  const availability = new AvailabilitySeam();
  const client = new BrokerClient({
    runtimeDirectory, expectedProfile: profile, embeddingMode: 'gpu',
    foregroundEstablishmentPatienceMs: options.establishmentPatienceMs ?? cost.establishmentPatienceMs,
    handshakeTimeoutMs: HANDSHAKE_DEADLINE_MS,
    // SAMS-01 round 2: the configured base R first, then this realm's own folder. Both are
    // checked before any record in them is read, and created private, base first.
    ...(process.platform === 'win32' ? { runtimeFolders: [baseRuntimeDirectory, runtimeDirectory] } : {}),
  }, {
    // Host supply check (2.2.3): size, time and receipt; never a synchronous 8 GB hash at composition.
    // A differing file is a setup refusal: not an outage, not retried on CP-106's schedule.
    beforeEstablish: async () => {
      // A refusal this realm's worker reported during this process's life (2.2.5): not retried
      // until a model file changes, the plugin restarts or the user acts. Read before the
      // artifact check so a capacity refusal is not re-probed on every call.
      const refused = refusalBinds(readSpaceRefusal(runtimeDirectory), modelFiles);
      if (refused !== null) { markSpaceRefused(space.spaceId, refused); return false; }
      const verified = await verifyModelArtifacts(modelsRoot, { receiptPath,
        artifacts: llamaModelBundleArtifacts(space.modelManifest, process.platform, selection.provider) });
      if (verified.ok) return true;
      samsDebug.info('embedding-broker', 'space artifacts refused', { space: space.label, reason: verified.reason });
      // Capture after verification, including any receipt it rewrote, so only a subsequent metadata change retries.
      setSpaceUnservable(space.spaceId, 'model_setup_refused', { cause: 'artifact', totalMiB: null, needMiB: null },
        { atMs: Date.now(), filesFingerprint: watchedFilesFingerprint(modelFiles) });
      return false;
    },
    connect: productionConnect, nowMs: () => Date.now(), availability, pid: process.pid, autoStart,
  });
  const composition: BrokerComposition = {
    providers: createBrokerProviders(client, availability, spaceAvailabilityHooks(space.spaceId)),
    client, runtimeDirectory, binding: producingBinding,
  };
  if (options.realmShared) {
    installSpaceBrokerSlot(space.spaceId, {
      schema: 1, protocolVersion: PROTOCOL_VERSION, runtimeDirectory, expectedProfile: profile,
      options: { idleShutdownMs, userAuthorizedGpu: options.userAuthorizedGpu }, composition,
    });
  }
  return { ok: true, composition, unitItems };
}
