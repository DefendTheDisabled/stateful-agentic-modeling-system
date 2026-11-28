/**
 * CP-063 Phase D — the PRODUCTION composition of the broker client.
 *
 * Authored: Partner-Opus 2026-09-05 (Phase D pass 2).
 *
 * ## What this module is, and why it did not exist before
 *
 * Every `BrokerClient` in the tree before this file was constructed by a test. Phase-D pass 1
 * established the gap by measurement — greps for `createProductionClient|defaultAutoStart|
 * buildAutoStart|productionAutoStart` returned nothing — and stopped at that boundary rather
 * than guess the composition. A `BrokerClient` needs a runtime directory, a compared core, an
 * {@link AutoStartConfig}, a `connect` function and an availability seam; only then does
 * {@link createBrokerProviders} yield §4.5's foreground/background pair. Assembling those from
 * real configuration, on the real filesystem, is this file's whole job.
 *
 * ## THE CONTRACT: this module never throws
 *
 * {@link composeProductionBroker} is **total**. It returns a refusal rather than raising, and
 * that is a correctness requirement rather than defensive habit:
 *
 *   - `createEmbeddingProvider` and its caller (`plugin/index.ts`) are **synchronous**, and
 *     provider construction sits inside CP-062's frozen initialization order. An exception
 *     escaping here would abort plugin initialization — turning "the broker is unavailable"
 *     into "SAMS did not start".
 *   - §4.6 collapses every broker failure to *"all-null"*, and every SAMS call site already
 *     reads null as FTS-only/pending. A wiring problem must degrade the same way, not by a
 *     different and worse route.
 *
 * The refusals are typed ({@link BrokerCompositionRefusal}) rather than a boolean, because the
 * caller's correct response differs: an unsupported platform is permanent for this host, while
 * absent model artifacts can clear once something populates the model cache in-process — which
 * this path never does. See the cold-machine note below for what that does and does not mean.
 *
 * ## The refusal that is NOT an error, and is the one that will fire most
 *
 * `model_artifacts_absent`. §3.5.1's compared core carries `modelArtifactManifest` — a digest
 * over the model closure — and {@link closureDigest} reads it synchronously with bounded memory.
 * Shared composers can reuse prior hashes on unchanged metadata. A cold cache therefore
 * refuses before election; this Part-A-only build has no automatic model supplier.
 *
 * The composition therefore refuses on a cold machine. **It does NOT fall back to the
 * in-process provider**, and an earlier revision of this comment said it did — a claim Rev 48
 * made false and Rev 51 corrects here. `createEmbeddingProvider` returns
 * {@link UnavailableEmbeddingProvider} on any composition refusal: all-null plus one typed
 * availability event, with no model loaded into this process. §14.2's in-process rollback is
 * reached **only** by an explicit `embedding_broker_enabled: false`, never automatically, which
 * is DD-09's no-automatic-fallback rule — putting ONNX Runtime into a host that asked not to
 * have it is precisely the outcome that rule exists to prevent.
 *
 * Neither this compositor nor the broker's explicit-root, offline worker downloads the closure
 * (CP-stm-097 Part A). The pre-A worker accidentally used a nested cache and could fetch mutable
 * main there; that behavior is not a supported supplier. Populate a compatible canonical root
 * separately, then compose a new provider. This build's refusal persists for that provider's
 * lifetime. CP-stm-092 P7 reports `broker_cannot_start`, recovery class `operator_change`,
 * with the typed static cause on this provider. Reopening unchanged does not install models.
 *
 * ## Purity (§9.1 item 21)
 *
 * This file joins the client population. It names no model package, no `write/embedding.ts`,
 * no `write/embedding-core.ts`, and — importantly — **not `worker.ts`**, which is a
 * `FORBIDDEN_SOURCES` member in both closure modes. That prohibition is why
 * {@link resolveModelsRoot} was moved to `constants.ts` in this pass; see its note there.
 * `tests/static/embedding-broker-supervisor-purity.test.ts` roots the item-21 walk here, and
 * `tests/static/embedding-host-purity.test.ts` additionally requires this module's own
 * load-time closure to reach no governed package.
 *
 * ## What this module deliberately does NOT do
 *
 * It does not write `R/diagnostics`. §4.11.5 gives that record **one active writer** — the
 * elector under the lease, then the matching supervisor — and `client.ts` states in its own
 * `repairTrace` note that a client is not it. So {@link ClientDiagnostic} notices go to
 * `samsDebug`, which is process-local and content-free by construction: `kind` is a literal,
 * `from`/`to` are {@link BindingId}s with four inhabitants, and `generation` is a value §4.6
 * already echoes on every response header.
 */

// Edited by: Partner-GPT 2026-11-10T18:13-06:00 — fingerprint failure is a cache miss, not artifact refusal; remove redundant metadata work and state reuse precisely.
import { connect as netConnect, Socket } from 'node:net';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { QUERY_PREFIX, DOCUMENT_PREFIX } from '../text-preparation.js';
import { buildHasNomicGpu } from '../mode.js';

import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../../constants.js';
import { samsDebug } from '../../core/debug.js';
import type { EmbeddingStartRefusalCause } from '../../types.js';

import { AvailabilitySeam, CORE_REALM_HOOKS } from './availability.js';
import {
  BrokerClient,
  type AutoStartConfig,
  type BrokerClientDependencies,
  type ClientDiagnostic,
} from './client.js';
import {
  CROSS_GENERATION_FAILURE_COOLDOWN_MS,
  CROSS_GENERATION_FAILURE_THRESHOLD,
  CROSS_GENERATION_FAILURE_WINDOW_MS,
  HANDSHAKE_DEADLINE_MS,
  STARTING_SUPERVISOR_WAIT_MS,
  SUPERVISOR_TEARDOWN_LOCK_WAIT_MS,
  resolveModelsRoot,
} from './constants.js';
import { resolveRuntimeDirectoryWithBranch } from './discovery.js';
import { brokerJoinOnly, EmbeddingRootInvalidError, type ResolvedRuntimeDirectory } from './runtime-root.js';
import {
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  archNameFor,
  bindingForProvider,
  buildComparedCore,
  closureDigest,
  formatProfileBinding,
  modelClosureFor,
  osNameFor,
  readDependencyVersion,
  type BindingId,
  type ComparedCore,
  type ExecutionProvider,
  type ProfileBinding,
} from './execution-profile.js';
import { createBrokerProviders, type BrokerProviderPair } from './provider.js';
import { linuxStartupDetail, type BrokerStartupDetail } from './custody-backend.js';
import { PROTOCOL_VERSION } from './protocol.js';
import { installEmbeddingBrokerSlot, lookupEmbeddingBrokerSlot, readEmbeddingClosureMemo } from './realm-slot.js';

/* ------------------------------------------------------------------------- */
/* The worker's profile facts, restated                                       */
/* ------------------------------------------------------------------------- */

/**
 * The tokenizer closure, restated from `worker.ts`'s module-private constant.
 *
 * The client must reconstruct the **worker's** compared core exactly or §4.4 refuses every
 * peer — a divergence here presents as a broker that connects and then serves nothing, with
 * no wrong vector and no obvious cause. `worker.ts` keeps these private, and
 * `tests/fixtures/embedding-broker/client-process.ts` already restates them for the same
 * reason, so this is the third reader of one contract rather than a new duplication.
 *
 * It is **pinned by test** rather than trusted: the production composition arm parses these
 * literals out of `worker.ts`'s source and requires equality, which is the technique pass 1
 * used for `EMBEDDING_MODEL_ID` against the core class. Drift fails an assertion instead of
 * silently producing a client that can never be served.
 *
 * The model closure is deliberately NOT restated — it is per binding (B1), so both sides call
 * {@link modelClosureFor} rather than each holding a copy that would need to change together.
 */
const TOKENIZER_CLOSURE = ['tokenizer.json', 'tokenizer_config.json'];
/** A read-only view for CP-stm-097 B's setup catalogue, so setup installs exactly the files this check expects.
 * The declaration above keeps its literal form: CP-063's tests compare it with the worker's (audit R2-09). */
export const TOKENIZER_CLOSURE_FILES: readonly string[] = Object.freeze([...TOKENIZER_CLOSURE]);

/** Fresh closure view for a host's stat-only provisioning check; no model bytes are read. */
export function expectedModelArtifacts(provider: ExecutionProvider): { base: string; files: string[] } | null {
  if (process.platform !== 'win32') return null;
  const binding = bindingForProvider(provider);
  return binding ? { base: join(resolveModelsRoot(), ...EMBEDDING_MODEL_ID.split('/')),
    files: [...modelClosureFor(binding), ...TOKENIZER_CLOSURE] } : null;
}
const POOLING = 'mean';
const NORMALIZE = true;

/** The package root, from this module's own location — `src/embedding/broker` → three up. */
const PACKAGE_ROOT = join(import.meta.dir, '..', '..', '..');

/* ------------------------------------------------------------------------- */
/* The result                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Why a production composition could not be built. Each member is a distinct operator story,
 * and they are kept apart because the correct response differs per member.
 *
 * - `unsupported_platform`: not Windows. §7.2a scopes the custody, endpoint and singleton
 *   mechanics to win32.
 * - `unsupported_architecture`: `process.arch` is neither `x64` nor `arm64`, so the profile
 *   has no `arch` to declare.
 * - `untabled_provider`: the configured provider has no unique tabled binding — see
 *   {@link bindingForProvider}.
 * - `model_artifacts_absent`: the model closure is not on disk yet, so `modelArtifactManifest`
 *   cannot be computed. **The expected first-run state**, not a fault — see the module note.
 * - `dependency_manifest_unreadable`: `@huggingface/transformers` or `onnxruntime-node`
 *   package manifests were unreadable.
 *
 * CP-stm-092 P7 single-homes the vocabulary as {@link EmbeddingStartRefusalCause} in
 * `types.ts`; this is an alias, so the two cannot drift.
 */
export type BrokerCompositionRefusal = EmbeddingStartRefusalCause;

export interface BrokerComposition {
  readonly providers: BrokerProviderPair;
  /** Realm-lifetime when shared: no plugin instance may close this connection on teardown. */
  readonly client: BrokerClient;
  /** `R`, for diagnosis: two instances deriving different values fork the singleton (§4.3). */
  readonly runtimeDirectory: string;
  /** The binding this client expects, before any §4.10 follow. */
  readonly binding: BindingId;
}

export type BrokerCompositionResult =
  | { readonly ok: true; readonly composition: BrokerComposition }
  | { readonly ok: false; readonly reason: BrokerCompositionRefusal }
  | { readonly ok: false; readonly conflict: 'realm_composition_conflict'; readonly diagnostic: string }
  | { readonly ok: false; readonly startupDetail: BrokerStartupDetail; readonly retry: () => BrokerCompositionResult };

export interface ProductionBrokerOptions {
  readonly embeddingMode?: 'gpu' | 'cpu_only';
  readonly embeddingModeSource?: string;
  readonly embeddingModeAnomaly?: string;
  /** Share only on the default host path. Omitted/false preserves standalone test composition. */
  readonly realmShared?: boolean;
  /** The provider the client expects, and the one an elected supervisor is started for. */
  readonly executionProvider: ExecutionProvider;
  /**
   * §4.9's idle window, carried to the supervisor this client elects as the **seventh** flag.
   *
   * Required here, unlike on `AutoStartConfig`: production is the caller that has a configured
   * value, and taking it as required is what makes "the window the host was configured with is
   * the window the supervisor runs" a type-level fact rather than an ordering hope.
   */
  readonly idleShutdownMs: number;
  /**
   * §4.11.6's escape, passed through unmodified. Absent means a GPU profile is blocked once
   * the durable posture records a loss — the gate itself belongs to `elect`, never here.
   */
  readonly userAuthorizedGpu?: boolean;
  /**
   * The model-cache root, when the caller has one. **Absent means resolve it** — see
   * {@link resolveModelsRoot} — and absence is the production case, so omitting it leaves this
   * function's behaviour byte-identical to the revision before the field existed.
   *
   * ## Why the seam exists, and why it is a parameter rather than an environment write
   *
   * `resolveModelsRoot` reads `XDG_CACHE_HOME`, and the isolation harness gives a whole test
   * process **one** value of that key for its entire run. A caller needing a different root —
   * the `model_artifacts_absent` arms, which must find an empty cache no matter what else in
   * the run has already populated the shared one — therefore had only one lever: assign
   * `process.env.XDG_CACHE_HOME`. That is a `PROTECTED_ENV_KEYS` member, and CP-061's
   * `state-management-transition` arm *"tests use DI rather than mutating protected
   * process.env values"* exists to require exactly the injection point this field is. The
   * repair is to give the value a way in, not to exempt the writer.
   *
   * The resolved value is passed through the supervisor's cacheRoot and the worker's required
   * --models-root. The worker never re-derives it from its child XDG environment; the actual
   * loader and both digest readers use this same root (CP-stm-097 Part A).
   */
  readonly modelsRoot?: string;
}

/* ------------------------------------------------------------------------- */
/* The expected profile                                                       */
/* ------------------------------------------------------------------------- */

/**
 * Rebuild the compared core the worker will publish, from the filesystem alone.
 *
 * Mirrors `worker.ts:669-697`. Two fields are read from `src/constants.ts` rather than
 * restated — `EMBEDDING_MODEL_ID` and `EMBEDDING_DIMENSIONS` — because pass 1 already pinned
 * the first against the core class's own literal, so reusing it inherits a drift guard that
 * exists rather than adding a second one that would have to be maintained.
 *
 * The worker reads `activeProvider.modelId`/`.dimensions` off a **loaded** model; the client
 * cannot, and must not, load one. The two agree because both are facts about the model rather
 * than about a session — and if they ever stop agreeing, §4.4 refuses the peer, which is the
 * designed outcome for exactly this class of divergence.
 *
 * Returns a refusal instead of throwing for every reachable failure. A fresh machine's
 * missing canonical files fail in `closureDigest`'s bounded synchronous reads.
 */
function reconstructExpectedProfile(
  binding: ProfileBinding,
  modelsRoot: string,
  memo?: () => { modelArtifactManifest: string; tokenizerArtifactManifest: string } | undefined,
): { readonly ok: true; readonly profile: ComparedCore } | { readonly ok: false; readonly reason: BrokerCompositionRefusal } {
  const os = osNameFor();
  if (os === null) return { ok: false, reason: 'unsupported_platform' };
  const arch = archNameFor();
  if (arch === null) return { ok: false, reason: 'unsupported_architecture' };

  const transformersVersion = readDependencyVersion(
    join(PACKAGE_ROOT, 'node_modules', '@huggingface', 'transformers', 'package.json'), 'version');
  const onnxruntimeVersion = readDependencyVersion(
    join(PACKAGE_ROOT, 'node_modules', 'onnxruntime-node', 'package.json'), 'version');
  if (transformersVersion === null || onnxruntimeVersion === null) {
    return { ok: false, reason: 'dependency_manifest_unreadable' };
  }

  // The caller's root, already resolved once in `composeProductionBroker`. Taken as an
  // argument rather than re-resolved here so this digest base and the `cacheRoot` the elected
  // supervisor is started with cannot be two different directories — a divergence that would
  // present as §4.4 refusing every peer, with no wrong vector and no obvious cause.
  const artifactBase = join(modelsRoot, ...EMBEDDING_MODEL_ID.split('/'));

  // On a miss, bounded synchronous hashing determines artifact refusal. A matching metadata
  // fingerprint reuses prior hashes without checking current byte readability; the worker's
  // own fresh digest at handshake remains authoritative. Fingerprint failure is only a miss.
  let modelArtifactManifest: string;
  let tokenizerArtifactManifest: string;
  try {
    const cached = memo?.();
    modelArtifactManifest = cached?.modelArtifactManifest ?? closureDigest(artifactBase, modelClosureFor(binding));
    tokenizerArtifactManifest = cached?.tokenizerArtifactManifest ?? closureDigest(artifactBase, TOKENIZER_CLOSURE);
  } catch {
    return { ok: false, reason: 'model_artifacts_absent' };
  }

  return {
    ok: true,
    profile: buildComparedCore({
      model: EMBEDDING_MODEL_ID,
      modelArtifactManifest,
      tokenizerArtifactManifest,
      queryPrefix: QUERY_PREFIX,
      documentPrefix: DOCUMENT_PREFIX,
      pooling: POOLING,
      normalize: NORMALIZE,
      dimensions: EMBEDDING_DIMENSIONS,
      dtype: binding.dtype,
      executionProvider: binding.executionProvider,
      sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
      transformersVersion,
      onnxruntimeVersion,
      os,
      arch,
    }),
  };
}

/* ------------------------------------------------------------------------- */
/* The production connect                                                     */
/* ------------------------------------------------------------------------- */

/**
 * The socket shape `BrokerClient` requires, taken from the dependency it is passed on.
 *
 * `Socketish` is module-private in `client.ts`, and deriving the type from the injection point
 * rather than exporting it keeps the client's public surface unchanged — while still making
 * this function's return type the exact one the client consumes, so a future change to that
 * contract fails here at compile time.
 */
type BrokerSocket = Awaited<ReturnType<BrokerClientDependencies['connect']>>;

/**
 * Linux connect failure codes that a runtime may report for a full Unix backlog (a live,
 * busy listener) as well as for a dead or absent one. Bun 1.3.14 aliased a full backlog to
 * ENOENT; Bun 1.4.4 reports it as ECONNREFUSED, the dead-listener code (release item B
 * gate 3: kernel EAGAIN, Bun ECONNREFUSED/-111). Each needs the kernel witness before it
 * may become repair-eligible. Any other code passes through unchanged.
 */
export const LINUX_WITNESSED_CONNECT_CODES: readonly string[] = Object.freeze(['ENOENT', 'ECONNREFUSED']);

/** True when a failed Linux connect carries a code that cannot by itself separate a busy listener from a dead one. */
export function linuxConnectNeedsWitness(error: unknown): boolean {
  return LINUX_WITNESSED_CONNECT_CODES.includes((error as NodeJS.ErrnoException | null)?.code ?? '');
}

type LinuxConnectWitness = { readonly linuxConnectIsUnreachable: (endpoint: string) => boolean };

/**
 * The error a witnessed Linux connect failure settles as: the original error when the kernel
 * witness independently observes absence or refusal (repair-eligible); `EAGAIN` when it does
 * not (a busy or recovering listener: non-observation, never repair); `ENOSYS` when the
 * witness cannot load or compile (capability detail, never trust the runtime's code).
 */
export async function witnessLinuxConnectFailure(error: Error, endpoint: string,
  load: () => Promise<LinuxConnectWitness> = () => import('./ffi-linux-connect.js')): Promise<Error> {
  let unreachable = false;
  try {
    unreachable = (await load()).linuxConnectIsUnreachable(endpoint);
  } catch {
    // Existing capability detail, no new health class; never trust the
    // alias when the witness could not load/compile. Later calls retry CC.
    return Object.assign(new Error('Linux connect witness unavailable'), { code: 'ENOSYS' });
  }
  return unreachable ? error : Object.assign(new Error('Linux connect non-observation'), { code: 'EAGAIN' });
}

/**
 * The production transport is net.connect. Linux additionally witnesses an
 * ambiguous failure code before making it repair-eligible: a runtime can report a
 * full Unix backlog with the same code as a dead listener (ENOENT on Bun 1.3.14,
 * ECONNREFUSED on Bun 1.4.4; see {@link LINUX_WITNESSED_CONNECT_CODES}). A host-only
 * nonblocking kernel probe distinguishes them without sending content or loading a model.
 *
 * **Deliberately unbounded here.** The connect timeout is the client's own
 * (`BrokerClient.connectWithin`, bounded at `handshakeTimeoutMs ?? HANDSHAKE_DEADLINE_MS`,
 * landed with `ProbeOutcome.connect_timeout`), and it was landed *broken* once already — the
 * timer written `unref`'d, so it never fired against a connect that never resolved. Adding a
 * second bound here would give that mechanism a silent understudy: a defect in the client's
 * bound would be masked by this one, and the arms that exist to catch it would go green.
 * One owner for one bound.
 *
 * The `as` conversion is the same one `tests/fixtures/embedding-broker/client-process.ts`
 * performs. `net.Socket` satisfies `write`/`once('drain')`/`on('data'|'end'|'close')`/
 * `destroy` structurally, but its overload set is far wider than the three narrow interfaces
 * the broker declares, so TypeScript will not relate them directly.
 */
export function productionConnect(endpoint: string): Promise<BrokerSocket> {
  return new Promise<BrokerSocket>((resolve, reject) => {
    // Bun can report a Unix failure during connect initiation. Attach the
    // consumer before starting that operation; Windows keeps its original path.
    const socket = process.platform === 'linux' ? new Socket() : netConnect(endpoint);
    let connected = false;
    socket.once('connect', () => { connected = true; resolve(socket as unknown as BrokerSocket); });
    socket.once('error', error => {
      if (connected || process.platform !== 'linux' || !linuxConnectNeedsWitness(error)) {
        reject(error); return; // Windows and already-distinct runtime failures are unchanged.
      }
      socket.destroy();
      void witnessLinuxConnectFailure(error, endpoint).then(reject);
    });
    if (process.platform === 'linux') socket.connect(endpoint);
  });
}

/* ------------------------------------------------------------------------- */
/* The composition                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Content-free by construction — see the module note on why this is not `R/diagnostics`.
 */
function onDiagnostic(diagnostic: ClientDiagnostic): void {
  switch (diagnostic.kind) {
    case 'profile_changed':
      samsDebug.debug('embedding-broker', 'client diagnostic', {
        kind: diagnostic.kind,
        from: diagnostic.from,
        to: diagnostic.to,
        generation: diagnostic.generation,
      });
      return;
    case 'establishment_rejected':
      // ERROR rather than DEBUG: when SAMS debug logging is enabled, this invariant break is
      // visible without verbose mode. The closed classification preserves diagnosis without
      // putting an arbitrary thrown message or stack into the content-free broker channel.
      samsDebug.error('embedding-broker', 'unexpected establishment rejection', {
        kind: diagnostic.kind,
        thrown: diagnostic.thrown,
      });
      return;
    default: {
      const exhaustive: never = diagnostic;
      return exhaustive;
    }
  }
}

/**
 * Build the production broker: one client, one seam, one realm mirror, two façades.
 *
 * **One client, and §4.5 requires exactly that.** {@link createBrokerProviders} puts both
 * service classes over a single connection, so there is one discovery, one handshake, one
 * validated generation, and one pre-handshake slot against §4.4's cap of sixteen.
 *
 * The realm hooks are wired to {@link CORE_REALM_HOOKS} — B3's actual propagation into
 * CP-062's live condition. Stage A left this `null` and the broker realm-silent; production is
 * the caller wiring §7.2b deferred to Phase D.
 */
export function composeProductionBroker(options: ProductionBrokerOptions): BrokerCompositionResult {
  if (brokerJoinOnly() === 'invalid') return { ok: false, reason: 'broker_join_only_invalid' };
  const mode = options.embeddingMode ?? 'gpu';
  // Refuse unsupported hosts without touching the filesystem; the caller degrades to
  // keyword-only (DD-09) and reports `broker_cannot_start`. The in-process path is reached only
  // by `embedding_broker_enabled: false`.
  if (process.platform !== 'win32' && process.platform !== 'linux') return { ok: false, reason: 'unsupported_platform' };
  // CP-093 §3.1 qualifies a KNOWN Linux provider. An untabled value remains
  // the existing vocabulary/configuration refusal, not a historical WebGPU pin.
  const binding = bindingForProvider(options.executionProvider);
  if (binding === null) return { ok: false, reason: 'untabled_provider' };
  if ((options.executionProvider === 'cpu') !== (mode === 'cpu_only')) return { ok: false, reason: 'untabled_provider' };
  // An explicit computer-level GPU request on a platform where this build has no GPU binding (the single
  // capability table in embedding/mode.ts; Linux until CP-093 C1). The default there is CPU-only (G1 option 3).
  if (mode === 'gpu' && !buildHasNomicGpu(process.platform)) return { ok: false, reason: 'gpu_unsupported_platform' };
  if (process.platform === 'linux') {
    // Before ANY slot lookup: a historical generated WebGPU pin is not GPU
    // qualification and must neither borrow nor poison a healthy CPU realm.
    if (process.arch !== 'x64') return { ok: false, reason: 'unsupported_architecture' };
  }

  // Resolved ONCE, here, and threaded to both readers below. Two calls to `resolveModelsRoot`
  // could not disagree today, but the digest base and the child's `cacheRoot` are required to
  // be the same directory (§3.5.1), and one derivation is what makes that true by
  // construction rather than by two call sites happening to match.
  let modelsRoot: string, runtime: ResolvedRuntimeDirectory;
  try { runtime = resolveRuntimeDirectoryWithBranch(); modelsRoot = options.modelsRoot ?? resolveModelsRoot(); }
  catch (error) {
    if (error instanceof EmbeddingRootInvalidError) return { ok: false, reason: 'embedding_root_invalid' };
    throw error;
  }

  let closureKey: string | undefined;
  const built = reconstructExpectedProfile(binding, modelsRoot, !options.realmShared ? undefined : () => {
    try {
      const base = join(modelsRoot, ...EMBEDDING_MODEL_ID.split('/'));
      closureKey = JSON.stringify([...modelClosureFor(binding), ...TOKENIZER_CLOSURE].map(relative => {
        const stat = statSync(join(base, relative), { bigint: true });
        // dev+ino identify a file across volumes; nanosecond time subsumes mtimeMs, without realpath I/O.
        return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(value => value.toString());
      }));
      return readEmbeddingClosureMemo(closureKey);
    } catch { return undefined; } // An unavailable fingerprint must not overrule readable model bytes.
  });
  if (!built.ok) return { ok: false, reason: built.reason };

  return composeRuntimeBroker(options, binding, modelsRoot, built.profile, runtime, closureKey);
}

/** Structural checks above are not repeated/lifetime-reclassified by this retry
 * seam. Qualification is before lookup; lookup+install below are synchronous,
 * so concurrent project/module-copy calls borrow one existing same-version client.
 */
function composeRuntimeBroker(options: ProductionBrokerOptions, binding: ProfileBinding, modelsRoot: string,
  profile: ComparedCore, resolvedRuntime: ResolvedRuntimeDirectory, closureKey?: string): BrokerCompositionResult {
  const built = { profile };

  // The broker owns this derivation (§4.3). Two instances deriving different values fork the
  // singleton with every mechanism reporting correctly, so the branch is recorded: it converts
  // "two models are resident and I cannot tell why" into a fact an operator can read.
  const runtime = { ...resolvedRuntime };
  if (process.platform === 'linux') {
    let qualification: typeof import('./linux-ownership.js') | undefined;
    try {
      // The factory is synchronous. Literal lazy require is visible to the
      // same closure walker as import(), and never loads the binding on Windows.
      qualification = require('./linux-ownership.js') as typeof import('./linux-ownership.js');
      runtime.path = qualification.qualifyLinuxRuntime(runtime.path).runtimeDirectory;
    } catch (error) {
      return { ok: false, startupDetail: linuxStartupDetail('linux_runtime_directory_unavailable',
          qualification?.linuxRuntimeQualificationRetryable(error) ?? true),
        retry: () => composeRuntimeBroker(options, binding, modelsRoot, profile, resolvedRuntime, closureKey) };
    }
  }

  // All other semantic facts precede the sharing gate; unchanged closure metadata reuses prior hashes.
  // Do not follow across bindings here: reusing a client's semantics requires full equality.
  if (options.realmShared) {
    const slot = lookupEmbeddingBrokerSlot(PROTOCOL_VERSION, runtime.path, built.profile);
    if (slot.kind === 'conflict') {
      return { ok: false, conflict: 'realm_composition_conflict', diagnostic: slot.diagnostic };
    }
    if (slot.kind === 'compatible') {
      try { if (closureKey !== undefined) Object.defineProperty(slot.slot, 'closureKey', { value: closureKey, writable: true, configurable: true }); }
      catch { /* A frozen older slot remains correct, without memo refresh. */ }
      if (slot.slot.options.idleShutdownMs !== options.idleShutdownMs
        || slot.slot.options.userAuthorizedGpu !== options.userAuthorizedGpu) {
        samsDebug.info('embedding-broker', 'realm policy differs — first composer retained', {
          idleShutdownMs: slot.slot.options.idleShutdownMs,
          userAuthorizedGpu: slot.slot.options.userAuthorizedGpu ?? false,
        });
      }
      return { ok: true, composition: slot.slot.composition };
    }
  }

  const autoStart: AutoStartConfig = {
    supervisorEntry: join(import.meta.dir, 'supervisor-main.ts'),
    workerEntry: join(import.meta.dir, 'worker.ts'),
    cacheRoot: modelsRoot,
    buildIdentity: `sams-${EMBEDDING_MODEL_ID}-root1`,
    // Carried verbatim to the process that must act on it — the sixth supervisor flag. Before
    // B1 no flag carried a provider, so a spawned supervisor silently resolved CPU and the
    // production auto-start path could not start a GPU worker at all.
    executionProvider: options.executionProvider,
    // The seventh flag, and the same rule as the sixth: a supervisor must not start configured
    // differently from what its elector believed. While the window was a fixed constant on
    // both sides there was nothing to disagree about; `embedding_broker_idle_shutdown_ms` is
    // what makes it a belief this process holds and the spawned one must be told.
    idleShutdownMs: options.idleShutdownMs,
    ...(options.userAuthorizedGpu === undefined ? {} : { userAuthorizedGpu: options.userAuthorizedGpu }),
    // §6 freeze row 14 pins this as a waiting-cost bound, not a correctness mechanism.
    lockWaitMs: SUPERVISOR_TEARDOWN_LOCK_WAIT_MS,
    // §4.3/§4.7's named bound. A cold start that loads a 137 MB model can exceed it; the
    // designed outcome is that this call degrades to all-null — which every SAMS call site
    // already handles — and the next one finds a ready supervisor. Deliberately the CP's
    // constant rather than a larger literal invented here.
    startWaitMs: STARTING_SUPERVISOR_WAIT_MS,
    failureBound: {
      threshold: CROSS_GENERATION_FAILURE_THRESHOLD,
      windowMs: CROSS_GENERATION_FAILURE_WINDOW_MS,
      cooldownMs: CROSS_GENERATION_FAILURE_COOLDOWN_MS,
    },
  };

  const availability = new AvailabilitySeam();
  const client = new BrokerClient(
    {
      runtimeDirectory: runtime.path,
      expectedProfile: built.profile,
      embeddingMode: options.embeddingMode ?? 'gpu',
      embeddingModeSource: options.embeddingModeSource,
      embeddingModeAnomaly: options.embeddingModeAnomaly,
      handshakeTimeoutMs: HANDSHAKE_DEADLINE_MS,
      onDiagnostic,
      // SAMS-01 round 2: R is checked before any record in it is read, and created private.
      ...(process.platform === 'win32' ? { runtimeFolders: [runtime.path] } : {}),
    },
    {
      connect: productionConnect,
      nowMs: () => Date.now(),
      availability,
      pid: process.pid,
      autoStart,
    },
  );

  samsDebug.debug('embedding-broker', 'composed', {
    runtimeDirectoryBranch: runtime.branch,
    binding: formatProfileBinding(binding),
  });

  const composition: BrokerComposition = {
    providers: createBrokerProviders(client, availability, CORE_REALM_HOOKS),
    client,
    runtimeDirectory: runtime.path,
    binding: formatProfileBinding(binding),
  };
  if (options.realmShared) {
    installEmbeddingBrokerSlot({
      schema: 1, protocolVersion: PROTOCOL_VERSION, runtimeDirectory: runtime.path,
      expectedProfile: built.profile,
      options: { idleShutdownMs: options.idleShutdownMs, userAuthorizedGpu: options.userAuthorizedGpu },
      composition,
      closureKey,
    });
  }
  return { ok: true, composition };
}
