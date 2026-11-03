/**
 * CP-063 Stage A — the `execution_profile` parity guard.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 3/4).
 * Frozen by: CP-063 §3.5.1.
 *
 * ## CLIENT-SAFE BY CONSTRUCTION — the constraint that shapes this file
 *
 * §4.8 step 1 builds the broker client **without loading ORT**, and this is the module the
 * client needs. It therefore **MUST NOT import `@huggingface/transformers`,
 * `onnxruntime-node`, `onnxruntime-common`, or any model code** — directly or transitively.
 * It uses `node:fs`, `node:path` and `node:crypto` and nothing else.
 *
 * Rev 27 left that split unstated, so an implementer could have satisfied §3.5.1 by putting
 * profile computation in one module and silently pulling ORT into every client. The
 * worker's **post-load** runtime facts are published from `worker.ts`, not from here.
 *
 * ## The compared core binds DECLARED POLICY, not effective defaults
 *
 * `sessionOptions` carries one declared policy per option. Comparison rejects
 * `runtime_default` against `explicit` and rejects two unequal explicit values; it accepts
 * two identical declarations. At Stage A both sides report `runtime_default` for both
 * fields because `write/embedding.ts` passes only `{ dtype, device }` to the pipeline
 * factory and requests neither option.
 *
 * **Residual, stated rather than hidden (§3.5.1):** equality of two `runtime_default`
 * declarations does **not** prove two runtimes chose the same hidden effective default.
 * Stage A controls that by running the same provider code, packages, artifacts, runtime and
 * machine on both sides; Phase D must revisit it if those conditions diverge. Keeping both
 * policies in the core preserves the pre-flight guard if either side later pins a value.
 *
 * ## profileVersion "2" — Rev 34
 *
 * V1 omitted batch-composition dependence on the premise that A1 would prove a scalar
 * vector equals its occurrence in a batch. The incumbent disproved that premise, so v2 adds
 * `batchCompositionDependent` and the version moves with it: §3.5.1 requires a newly
 * discovered output-affecting fact to take a new `profileVersion` rather than be smuggled
 * into a descriptive string. Through Stage A and Stage B this is an evidence-trail rule
 * rather than a compatibility contract — the schema is pinned-PROVISIONAL, there is no
 * installed client to strand, and it freezes publicly at Phase D.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { isLlamaComparedCore, type LlamaComparedCore } from './llama-profile.js';
export { buildLlamaComparedCore, isLlamaComparedCore } from './llama-profile.js';
export type { LlamaComparedCore, LlamaUnitItems } from './llama-profile.js';

/* ------------------------------------------------------------------------- */
/* Types                                                                      */
/* ------------------------------------------------------------------------- */

export type DeclaredPolicy<T> = { readonly mode: 'runtime_default' } | { readonly mode: 'explicit'; readonly value: T };

export type GraphOptimizationLevel = 'disabled' | 'basic' | 'extended' | 'all';

export interface SessionOptionsPolicy {
  readonly graphOptimizationLevel: DeclaredPolicy<GraphOptimizationLevel>;
  readonly intraOpNumThreads: DeclaredPolicy<number>;
}

export type ExecutionProvider = 'cpu' | 'webgpu' | 'llamacpp-cuda';
export type Dtype = 'fp16' | 'q8' | 'q8_0';
export type OsName = 'windows' | 'linux' | 'macos';
export type ArchName = 'x64' | 'arm64';

/** The compared core — exactly these keys, no others. Unknown or missing keys are a hard
 *  rejection (§3.5.1). */
export interface OnnxComparedCore {
  readonly profileVersion: '2';
  readonly model: string;
  readonly modelArtifactManifest: string;
  readonly tokenizerArtifactManifest: string;
  readonly queryPrefix: string;
  readonly documentPrefix: string;
  readonly truncation: 'js-substring-utf16-2048';
  /**
   * Whether a text's vector can depend on the batch it is embedded in. **A constant
   * characterization of the (provider, dtype) binding — never one request's composition**
   * (§3.5.1). Derived from `PROFILE_BINDINGS` below; deliberately not a caller input, so
   * two sides on the same binding cannot declare it differently.
   */
  readonly batchCompositionDependent: boolean;
  readonly pooling: string;
  readonly normalize: boolean;
  readonly dimensions: number;
  readonly dtype: 'fp16' | 'q8';
  readonly executionProvider: 'cpu' | 'webgpu';
  readonly sessionOptions: SessionOptionsPolicy;
  readonly transformersVersion: string;
  readonly onnxruntimeVersion: string;
  readonly os: OsName;
  readonly arch: ArchName;
}

export type ComparedCore = OnnxComparedCore | LlamaComparedCore;

export const COMPARED_CORE_KEYS = [
  'arch', 'batchCompositionDependent', 'dimensions', 'documentPrefix', 'dtype',
  'executionProvider', 'model', 'modelArtifactManifest', 'normalize', 'onnxruntimeVersion',
  'os', 'pooling', 'profileVersion', 'queryPrefix', 'sessionOptions',
  'tokenizerArtifactManifest', 'transformersVersion', 'truncation',
] as const;

/**
 * Published with READY, bound to vectors, **not** compared pre-flight (§3.5.1).
 *
 * Three resolutions, and the ordering between them is the contract:
 *
 *   - `load_resolved` — the artifact the process **actually mapped**, read from the OS loader's
 *     own view after the model is loaded. This is the strongest claim and B1's obligation.
 *   - `manifest_resolved` — the single manifest selection visible on disk. Honest, and weaker:
 *     it identifies what *would* be chosen, not what was loaded.
 *   - `not_applicable` — the observation was ambiguous or unavailable, with the reason recorded.
 *
 * **A manifest-selected artifact is NEVER relabelled as loaded identity** (§13.5.1). The two
 * are separate members with separate names precisely so that a load-resolution failure degrades
 * to a visibly weaker claim rather than to a stronger-looking one, and so a reader can tell
 * which of the two they are holding without consulting prose.
 */
export type NativeInferenceBuild =
  | {
      readonly resolution: 'manifest_resolved';
      readonly package: 'onnxruntime-node';
      readonly packageVersion: string;
      readonly artifactRelativePath: string;
      readonly os: OsName;
      readonly arch: ArchName;
      readonly abi: number;
    }
  | {
      readonly resolution: 'load_resolved';
      readonly package: 'onnxruntime-node';
      readonly packageVersion: string;
      /** The mapped NAPI binding, relative to the package root. Never an absolute path. */
      readonly artifactRelativePath: string;
      /** Size in bytes of the mapped binding — a weak byte-level identity, free to read. */
      readonly artifactBytes: number;
      /** The mapped native runtime library (`onnxruntime.dll` / `.so`), package-relative. */
      readonly runtimeLibraryRelativePath: string;
      readonly runtimeLibraryBytes: number;
      /**
       * Whether the loaded artifact is the one {@link resolveNativeInferenceBuild} selected.
       *
       * The cross-check is the point of publishing both: a `false` here is precisely the case
       * the manifest observation cannot see — the runtime loaded something other than the
       * unique on-disk selection — and it is recorded rather than reconciled away.
       */
      readonly manifestAgrees: boolean;
      readonly os: OsName;
      readonly arch: ArchName;
      readonly abi: number;
    }
  | {
      readonly resolution: 'not_applicable';
      readonly reason: 'ambiguous_manifest_resolution' | 'loader_view_unavailable';
    };

/* ------------------------------------------------------------------------- */
/* Provider / dtype binding                                                   */
/* ------------------------------------------------------------------------- */

/**
 * **The fixed SAMS profile-binding table (§3.5.1).** One table, two jobs: it enumerates the
 * bindings the broker accepts, and it carries each binding's `batchCompositionDependent`
 * characterization. They are single-sourced deliberately — held apart they could drift, and
 * a binding whose characterization was never stated would silently publish `false`.
 *
 * Profile v2 accepts exactly two pairs, matching what `embedding.ts` loads today. Every
 * other pair rejects — DML and CUDA remain in-process fallbacks and are not broker profiles.
 *
 * **Both current bindings are `true`, and that is measurement rather than caution**
 * (evidence §13, CP §3.5.1). Embedding one text alone and embedding it inside a batch
 * produce different vectors on the incumbent provider: CPU/q8 differs in 18 of 18 pairs and
 * WebGPU/fp16 in 5 of 18. Both paths are individually deterministic, and A1 established that
 * the broker reproduces both bitwise — so this is a property of the provider, not a broker
 * defect. What the field publishes is that the dependence exists, not any one request's
 * composition, which lives in `texts` and cannot be a profile field.
 *
 * A third binding added later **must** state its own value from evidence. There is no
 * default here for exactly that reason: an unmeasured binding is absent from the table and
 * rejects, rather than inheriting a neighbour's characterization.
 */
export const PROFILE_BINDINGS: ReadonlyArray<{
  readonly executionProvider: ExecutionProvider;
  readonly dtype: Dtype;
  readonly batchCompositionDependent: boolean;
}> = [
  { executionProvider: 'cpu', dtype: 'q8', batchCompositionDependent: true },
  { executionProvider: 'webgpu', dtype: 'fp16', batchCompositionDependent: true },
];

/** v3 bindings do not expand the frozen v2 table. Helpers below resolve the versioned union. */
export const ENGINE_PROFILE_BINDINGS: typeof PROFILE_BINDINGS = [
  // G-PAR admits composition changes within its cosine tolerance, not bitwise identity.
  { executionProvider: 'llamacpp-cuda', dtype: 'q8_0', batchCompositionDependent: true },
];
export const ALL_PROFILE_BINDINGS = [...PROFILE_BINDINGS, ...ENGINE_PROFILE_BINDINGS] as const;

/** CP106 accepted verification plan row 12: incumbent admission is grandfathered from
 * production provenance. The larger scalar/reference/batch measurement transfers to
 * Gate 1 before any NEW binding admission; it is not claimed complete for this binding. */
export const BINDING_ADMISSIONS = [
  { binding: 'webgpu/fp16', mode: 'gpu', label: 'nomic-embed-text-v1.5/fp16/tp1',
    basis: 'report80: 24 entries/12 queries vs CPU fp32 .99996/.99993; 169 stored >=.99994; one adapter/driver',
    qualification: 'grandfathered by production provenance; new-binding measurement at Gate 1; other-vendor/driver coverage pending' },
  { binding: 'cpu/q8', mode: 'cpu_only', label: 'nomic-embed-text-v1.5/q8/tp1',
    basis: 'separate q8 space; incumbent deterministic scalar/batch paths',
    qualification: 'G-PARITY-BATCH self-consistency pending; fp16-tuned thresholds uncalibrated' },
  { binding: 'llamacpp-cuda/q8_0', mode: 'gpu', label: 'Qwen3-Embedding-8B/q8_0/tq1',
    basis: 'CP-stm-108 G-PAR: Q8_0 native/stored parity and shape grid',
    qualification: 'Windows x64 b11811 only; production worker fidelity and latency gates still owed' },
] as const;
export function admittedBindings(mode: 'gpu' | 'cpu_only' = 'gpu'): readonly BindingId[] {
  return BINDING_ADMISSIONS.filter(row => row.mode === mode).map(row => row.binding);
}

/**
 * The model artifact closure each binding actually loads — **binding-dependent, and it has to
 * be** (B1).
 *
 * `write/embedding.ts:357` selects the dtype from the device (`device === 'cpu' ? 'q8' :
 * 'fp16'`), and Transformers resolves that to a different ONNX file: `onnx/model_quantized.onnx`
 * for q8, `onnx/model_fp16.onnx` for fp16. Stage A hard-coded the quantized name in `worker.ts`
 * because CPU/q8 was the only binding that ran.
 *
 * **On the GPU binding that constant was measurably wrong**, and wrong in the direction the
 * compared core exists to prevent: a WebGPU/fp16 worker digested `model_quantized.onnx` — an
 * artifact it never loads — and published no digest at all over `model_fp16.onnx`, the file
 * that actually produces its vectors. Two peers with *different* fp16 models but the same
 * quantized file would have compared equal and been admitted, which is precisely the
 * single-file blindness §3.5.1's closure rule is written against: *"A single ONNX hash does not
 * bind the tokenizer vocabulary, `config.json`, special-token maps, or external model data —
 * each of which changes output while leaving a single-file digest unmoved."*
 *
 * Homed here beside {@link PROFILE_BINDINGS} for the same reason that table is single-sourced:
 * the worker computes the digest and a client reconstructs it, and a closure held in two places
 * drifts. It is a list of filenames, so it costs this client-safe module no new import.
 *
 * The tokenizer closure is deliberately **not** here: it is binding-independent, and putting it
 * in a per-binding table would invite a future edit to make it vary when nothing about the
 * tokenizer does.
 */
export const MODEL_CLOSURE_FOR_BINDING: ReadonlyMap<string, readonly string[]> = new Map([
  ['cpu/q8', ['config.json', 'onnx/model_quantized.onnx']],
  ['webgpu/fp16', ['config.json', 'onnx/model_fp16.onnx']],
]);

/**
 * The model closure for a binding.
 *
 * @throws Error for an untabled binding — the same discipline as
 *   {@link batchCompositionDependentFor}. Returning a default closure would digest one
 *   binding's artifacts under another's name, which is worse than refusing.
 */
export function modelClosureFor(binding: ProfileBinding): readonly string[] {
  const closure = MODEL_CLOSURE_FOR_BINDING.get(formatProfileBinding(binding));
  if (closure === undefined) {
    throw new Error(`no model closure for binding ${formatProfileBinding(binding)}`);
  }
  return closure;
}

function findBinding(provider: ExecutionProvider, dtype: Dtype) {
  return ALL_PROFILE_BINDINGS.find((b) => b.executionProvider === provider && b.dtype === dtype);
}

export function isValidProviderDtype(provider: ExecutionProvider, dtype: Dtype): boolean {
  return findBinding(provider, dtype) !== undefined;
}

/* ------------------------------------------------------------------------- */
/* Requesting a binding — B1's selection, from the same one table             */
/* ------------------------------------------------------------------------- */

/** One tabled pair, as a value a caller can carry, format, and compare. */
export interface ProfileBinding {
  readonly executionProvider: ExecutionProvider;
  readonly dtype: Dtype;
}

/**
 * The wire/label form of a binding, as a **closed** type rather than `string`.
 *
 * Four inhabitants, of which `PROFILE_BINDINGS` tables two — so this type says "a
 * provider/dtype label", not "any text". That distinction is the one `diagnostics.ts` already
 * had to make by hand for its `workerBinding` field, bounding it with
 * `/^[a-z0-9_]+\/[a-z0-9_]+$/u` because *"a type that permits arbitrary text is the route
 * §13.1a(J) forbids"*. B5 (c) puts a binding label inside a client-side diagnostic
 * ({@link ClientDiagnostic}), and a `string` there would reopen exactly that route; a template
 * literal type closes it at compile time instead of validating it at the boundary.
 *
 * It is deliberately **wider than the table**: `cpu/fp16` and `webgpu/q8` are well-formed
 * labels for pairs this broker does not accept, and they have to be expressible so the
 * refusals that reject them are drivable.
 */
/** Producing labels include OS; wire/provider parsing still accepts only ALL_PROFILE_BINDINGS.
 * CP-stm-121's Linux label deliberately has NO BINDING_ADMISSIONS row until G1 passes. */
export type BindingId = `${ExecutionProvider}/${Dtype}` | 'llamacpp-cuda-linux/q8_0';

/**
 * The unique tabled binding for a provider, or `null` when there is not exactly one.
 *
 * **`null` on ambiguity is the whole contract.** A supervisor selects a *provider* (§4.11.6's
 * posture gate reasons about `webgpu` versus `cpu`, never about a dtype), but the worker must
 * be told a **pair** — the compared core carries both, and the client compares both. Today
 * each provider appears once, so the lookup is total; a third binding such as `cpu`/`fp16`
 * would make provider alone stop determining the pair, and this must then refuse rather than
 * take the first row. Returning a first match would silently pick a binding nobody selected,
 * which is the class of defect {@link PROFILE_BINDINGS}' single-table rule exists to prevent.
 */
export function bindingForProvider(provider: ExecutionProvider): ProfileBinding | null {
  const matches = ALL_PROFILE_BINDINGS.filter((b) => b.executionProvider === provider);
  if (matches.length !== 1) return null;
  return { executionProvider: matches[0]!.executionProvider, dtype: matches[0]!.dtype };
}

/**
 * Parse a bare `<provider>` — the value of the **supervisor's** `--execution-provider` — into a
 * provider this broker can actually start, or `null`.
 *
 * **Two checks, and the second is the one that earns its place.** The union check rejects a
 * typo. The {@link bindingForProvider} check rejects a provider that is a valid member and
 * still cannot be run, because no single tabled binding determines its pair — the exact case
 * `bindingForProvider`'s doc describes (a future `cpu`/`fp16` row). Without it a supervisor
 * would accept `--execution-provider webgpu` on a build where that provider is untabled or
 * ambiguous and fail later, inside the worker launch, where the failure reads as a launch
 * problem rather than as a command line it should never have accepted.
 *
 * Total and exact, with no normalization, for {@link parseProfileBinding}'s reason: the
 * table's spellings are the ones that reach the compared core, so `CPU` must not become `cpu`
 * here and then be compared byte-for-byte somewhere else.
 */
export function parseExecutionProvider(value: string): ExecutionProvider | null {
  if (value !== 'cpu' && value !== 'webgpu' && value !== 'llamacpp-cuda') return null;
  return bindingForProvider(value) === null ? null : value;
}

/**
 * The single flag that carries a binding on the **worker's** command line.
 *
 * **Homed here rather than in `worker.ts`, and that placement is forced.** `worker.ts` is a
 * FORBIDDEN SOURCE for the supervisor and WorkerHost closures (§9.1 item 7): it statically
 * reaches CP-062's health carrier and the realm guard, so a host that imported this name from
 * there would fail `embedding-broker-supervisor-purity.test.ts` — and `import type` would not
 * help, because the purity walker traverses erased type edges too.
 *
 * The two alternatives were both worse. Duplicating the literal in `worker-host.ts` is what
 * this file's neighbours had to do for `WorkerReadyFacts` and `WORKER_READY`, and it is
 * tolerable for a *shape* the wire re-validates; it is not tolerable for the flag itself,
 * because a host writing `--profile` and a worker parsing `--profile-binding` would produce
 * a worker that refuses every launch, with the two spellings sitting in files that never
 * import each other. This module is already imported by both sides and is already asserted
 * pure, so it costs no new edge in either closure.
 */
export const WORKER_PROFILE_FLAG = '--profile';

/**
 * The wire form of a binding on the worker's command line: `<provider>/<dtype>`.
 *
 * Returns {@link BindingId} rather than `string`. The value is unchanged; what changes is that
 * a caller putting this label into a closed union — B5 (c)'s `profile_changed` diagnostic —
 * cannot have it widened to arbitrary text by an intermediate `string` annotation.
 */
export function formatProfileBinding(binding: ProfileBinding): BindingId {
  return `${binding.executionProvider}/${binding.dtype}`;
}

/**
 * Parse `<provider>/<dtype>` into a **tabled** binding, or `null`.
 *
 * Total and exact, with no normalization. Case is significant because the table's spellings
 * are the ones that reach the compared core's `executionProvider`/`dtype` fields: accepting
 * `CPU/Q8` would let two spellings name one binding and put the wrong one into a canonical
 * string the client compares byte-for-byte.
 *
 * The tabled check is not redundant with the two union checks. `webgpu`/`q8` is two valid
 * members and not a binding this broker accepts, and it is exactly the value a caller that
 * resolved the dtype independently would produce — so this is the check that catches a
 * resolution mistake rather than a typo.
 */
export function parseProfileBinding(value: string): ProfileBinding | null {
  const parts = value.split('/');
  if (parts.length !== 2) return null;
  const [provider, dtype] = parts as [string, string];
  if (provider !== 'cpu' && provider !== 'webgpu' && provider !== 'llamacpp-cuda') return null;
  if (dtype !== 'fp16' && dtype !== 'q8' && dtype !== 'q8_0') return null;
  if (!isValidProviderDtype(provider, dtype)) return null;
  return { executionProvider: provider, dtype };
}

export function profileBindingsEqual(a: ProfileBinding, b: ProfileBinding): boolean {
  return a.executionProvider === b.executionProvider && a.dtype === b.dtype;
}

/**
 * The binding's constant batch-composition characterization.
 *
 * Throws on an unbound pair rather than returning a default: a caller that reached here with
 * an invalid binding has already bypassed `isValidProviderDtype`, and answering `false`
 * would publish an unmeasured claim in the one field whose whole purpose is to record a
 * measured one.
 */
export function batchCompositionDependentFor(provider: ExecutionProvider, dtype: Dtype): boolean {
  const binding = findBinding(provider, dtype);
  if (binding === undefined) throw new Error(`invalid provider/dtype binding: ${provider}/${dtype}`);
  return binding.batchCompositionDependent;
}

/* ------------------------------------------------------------------------- */
/* Canonical form and comparison                                              */
/* ------------------------------------------------------------------------- */

/**
 * Key-sorted JSON, UTF-8, no insignificant whitespace (§3.5.1).
 *
 * Sorting is applied recursively so `sessionOptions`' nested objects are canonical too —
 * otherwise two semantically identical cores could serialise differently purely by
 * construction order, and the exact-string comparison would report a mismatch that is not
 * one.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function canonicalComparedCore(core: ComparedCore): string {
  return canonicalize(core);
}

/**
 * **Comparison is exact string equality on the canonical form.**
 *
 * A SHA-256 of that string may be carried in logs for brevity, but the hash is never the
 * comparison: a hash mismatch and a field mismatch must stay distinguishable when
 * diagnosing a parity failure (§3.5.1).
 */
export function comparedCoresEqual(a: ComparedCore, b: ComparedCore): boolean {
  return canonicalComparedCore(a) === canonicalComparedCore(b);
}

/** Diagnostic only — never the comparison. */
export function comparedCoreDigest(core: ComparedCore): string {
  return `sha256:${createHash('sha256').update(canonicalComparedCore(core), 'utf8').digest('hex')}`;
}

/* ------------------------------------------------------------------------- */
/* Profile follow — §4.4's guard, re-expressed as membership + attribution     */
/* ------------------------------------------------------------------------- */

/**
 * The compared-core keys a **binding** legitimately determines. Everything else must be equal
 * for a client to follow its broker onto a different binding.
 *
 * **This list is an exemption from the residue comparison, and it applies only on the path
 * where the binding changed.** {@link profileFollowVerdict} reaches the residue comparison
 * only after establishing that the served binding differs from the expected one; on an
 * unchanged binding every key here is still covered, by exact equality. Read as an
 * unconditional "these four are never compared", this list would be a hole.
 *
 * Read off `worker.ts`'s own construction of the core (`:663-691`) rather than chosen: of the
 * eighteen keys, exactly these four move when `requested` changes and every other input to
 * `buildComparedCore` is binding-independent.
 *
 *   - `executionProvider`, `dtype` — the binding itself.
 *   - `batchCompositionDependent` — derived from {@link PROFILE_BINDINGS}, never a caller input.
 *   - `modelArtifactManifest` — `closureDigest(artifactBase, modelClosureFor(requested))`, and
 *     B1 established it *must* vary: q8 loads `onnx/model_quantized.onnx`, fp16 loads
 *     `onnx/model_fp16.onnx`.
 *
 * `tokenizerArtifactManifest` is deliberately **not** here — it is binding-independent
 * (`MODEL_CLOSURE_FOR_BINDING`'s own note: *"putting it in a per-binding table would invite a
 * future edit to make it vary when nothing about the tokenizer does"*), so a peer serving a
 * different tokenizer is still refused across a follow.
 *
 * **A key added to the compared core lands in the residue by default**, because
 * {@link bindingIndependentCore} iterates {@link COMPARED_CORE_KEYS} and skips only this list.
 * The safe direction: a new field must be *equal* until someone deliberately classifies it as
 * binding-determined, so growing the core cannot silently widen what a follow admits.
 */
export const BINDING_DETERMINED_CORE_KEYS = [
  'batchCompositionDependent', 'dtype', 'executionProvider', 'modelArtifactManifest',
] as const;

/**
 * The canonical form of everything a binding does **not** determine.
 *
 * Iterates {@link COMPARED_CORE_KEYS} rather than `Object.keys(core)` on purpose: the key set
 * is already proven exact upstream (`parseHealthObject` rejects on
 * {@link hasExactComparedCoreKeys} before a client sees the object), and reading from the
 * fixed list means an unexpected property on a wire object can neither enter the comparison
 * nor displace a real one.
 */
function bindingIndependentCore(core: OnnxComparedCore): string {
  const skip = BINDING_DETERMINED_CORE_KEYS as readonly string[];
  const residue: Record<string, unknown> = {};
  for (const key of COMPARED_CORE_KEYS) {
    if (skip.includes(key)) continue;
    residue[key] = (core as unknown as Record<string, unknown>)[key];
  }
  return canonicalize(residue);
}

/** Why a served profile is not one this client may follow onto. */
export type ProfileFollowRefusal =
  | 'mode_mismatch'
  /** The two sides do not agree on what the fields *mean*. Checked first, for that reason. */
  | 'profile_version'
  /**
   * The binding did not change, and the cores are still unequal.
   *
   * **The refusal that keeps this guard from being a widening.** Nothing licenses a difference
   * here: on one binding the closure, the model, the prefixes and every other field are fixed,
   * so Stage A's exact-equality rule stands unaltered. Without this clause a peer serving
   * *different model bytes on the same binding* — an unequal `modelArtifactManifest`, which is
   * exempt from the residue comparison — would be admitted, which is exactly the silent mixing
   * §4.4 exists to prevent.
   */
  | 'same_binding_core'
  /** The served `(executionProvider, dtype)` pair is absent from {@link PROFILE_BINDINGS}. */
  | 'untabled_binding'
  /** The peer declared a `batchCompositionDependent` its binding's table row does not carry. */
  | 'batch_composition'
  /** Some field a binding does not determine differs — a different model, prefix, tokenizer… */
  | 'binding_independent_core';

export type ProfileFollowVerdict =
  /** Exact-equal — Stage A's only accepting case. No change, and no event. */
  | { readonly status: 'identical' }
  /** A different but admissible binding of the same profile. The client follows onto it. */
  | { readonly status: 'follow'; readonly binding: ProfileBinding }
  | { readonly status: 'refused'; readonly reason: ProfileFollowRefusal };

/**
 * §4.4's send gate, decided against a peer's published `executionProfile`.
 *
 * ## What changed, and what did not
 *
 * Stage A's gate was `comparedCoresEqual(served, expected)` — *"exact-equal or refuse"*. Its
 * **purpose** is unchanged and is the reason this function is careful: §4.4 exists so vectors
 * from two different embedding configurations can never land in one index. What changes is the
 * mechanism, from *equality with the client's expectation* to *membership in the binding table
 * plus equality of everything the binding does not determine* — **and only when the binding
 * actually changes** — with the served binding then carried forward and attributed, rather
 * than assumed to equal the expectation.
 *
 * That last qualifier is what makes this a re-expression rather than a loosening. Where the
 * binding is unchanged — which is every peer this broker has served to date — the admitted set
 * is byte-for-byte the Stage-A set, because step 2 below admits nothing but exact equality.
 *
 * ## Why the change was forced
 *
 * §4.10's replacement gate latches a GPU broker onto CPU after a second GPU worker death, and
 * B1 proved that path on real hardware (gen 1 `webgpu/fp16` → gen 2 `webgpu/fp16` → gen 3
 * `cpu/q8`). Under exact equality every already-connected client built against `webgpu/fp16`
 * is then `refused_profile` on **every** re-handshake until its process restarts — so the CPU
 * fallback would rescue only clients constructed after the latch, and Phase D would inherit
 * that. Measured at B1; it is why this is a mechanism change and not a tolerance.
 *
 * ## The five refusals, in the order they are asked, because the order carries meaning
 *
 * 1. **`profile_version`** first. The version is what makes the *other* seventeen fields
 *    comparable at all (§3.5.1: a newly discovered output-affecting fact takes a new
 *    `profileVersion` rather than being smuggled into a descriptive string). Comparing fields
 *    across versions would be comparing two vocabularies.
 * 2. **`same_binding_core`** next, and its position is what bounds the whole relaxation.
 *    Every exemption below is justified *by* a binding change; asked after them, an unchanged
 *    binding would inherit exemptions nothing licenses. So: binding unchanged and cores
 *    unequal ⇒ refuse, exactly as Stage A did.
 * 3. **`untabled_binding`**, before anything reads the table: this is what stops a peer naming
 *    `webgpu/q8` — two individually valid members, not a pair this broker runs — and it is
 *    also what makes step 4 total, since `batchCompositionDependentFor` throws on an untabled
 *    pair rather than returning a default.
 * 4. **`batch_composition`**. The field is a *constant characterization of the binding*, so a
 *    peer that declares it freely is declaring something it does not get to decide. Checking
 *    it against this side's table is what keeps `PROFILE_BINDINGS` the single authority across
 *    the follow, rather than letting the peer's claim ride in on the binding's coat-tails.
 * 5. **`binding_independent_core`** last, over everything else at once.
 *
 * ## The residual, stated rather than hidden
 *
 * `modelArtifactManifest` is unverified **across a binding change, and only there.** On an
 * unchanged binding it is fully checked, because step 2 admits nothing but exact equality.
 *
 * Across a change there is nothing here to check it against: the client has no models root and
 * never computed a closure digest for the binding it is following onto, so refusing on that
 * basis would refuse every follow. What establishes it is worker-side and unchanged:
 * `worker.ts:669` digests `closureDigest(artifactBase, modelClosureFor(requested))` — per
 * binding, throwing on an untabled one — and `worker-host.ts:1353` refuses a worker whose
 * reported binding is not the one it requested. So the property still holds; it is established
 * one hop away, and a reader should know which hop. A client that later wants to verify it
 * itself needs a models root in its config, which is Phase-D wiring rather than a gate that
 * can be added here.
 *
 * @param expected the client's construction-time expectation (§3.5.1)
 * @param served the peer's published `executionProfile`, already key-exact by
 *   `parseHealthObject`
 */
export function profileFollowVerdict(expected: ComparedCore, served: ComparedCore,
  mode: 'gpu' | 'cpu_only' = 'gpu'): ProfileFollowVerdict {
  // Before equality: an identically CPU-configured client with NO resolved mode
  // still defaults GPU, never infers CPU-only from a peer or an expected profile.
  if ((served.executionProvider === 'cpu') !== (mode === 'cpu_only')
    || (expected.executionProvider === 'cpu') !== (mode === 'cpu_only')) {
    return { status: 'refused', reason: 'mode_mismatch' };
  }
  if (comparedCoresEqual(expected, served)) return { status: 'identical' };

  // 1. Versions first: they are what makes the other seventeen fields comparable at all.
  if (served.profileVersion !== expected.profileVersion) {
    return { status: 'refused', reason: 'profile_version' };
  }

  // v3 has one admitted engine binding. No follow to another build, shape or space.
  if (served.profileVersion === '3' || expected.profileVersion === '3') {
    return { status: 'refused', reason: 'same_binding_core' };
  }

  // 2. **Did the binding even change?** If not, Stage A's rule is untouched — the cores are
  //    already known unequal, and on one binding nothing licenses that. Asked here, before any
  //    field is exempted, because the exemptions below are justified *by* a binding change and
  //    are unjustified without one. See `same_binding_core`.
  if (served.executionProvider === expected.executionProvider && served.dtype === expected.dtype) {
    return { status: 'refused', reason: 'same_binding_core' };
  }

  // 3. Tabled, before anything reads the table — this is what makes step 4 total.
  if (!isValidProviderDtype(served.executionProvider, served.dtype)) {
    return { status: 'refused', reason: 'untabled_binding' };
  }

  // 4. The characterization is this side's table's to state, not the peer's to declare.
  if (served.batchCompositionDependent
    !== batchCompositionDependentFor(served.executionProvider, served.dtype)) {
    return { status: 'refused', reason: 'batch_composition' };
  }

  // 5. Everything a binding does not determine, at once.
  if (bindingIndependentCore(expected) !== bindingIndependentCore(served)) {
    return { status: 'refused', reason: 'binding_independent_core' };
  }

  return {
    status: 'follow',
    binding: { executionProvider: served.executionProvider, dtype: served.dtype },
  };
}

/** Strict shape check: exactly the expected keys, no others (§3.5.1). */
export function hasExactComparedCoreKeys(value: object): boolean {
  if ((value as { profileVersion?: unknown }).profileVersion === '3') return isLlamaComparedCore(value);
  if ((value as { profileVersion?: unknown }).profileVersion !== '2') return false;
  const keys = Object.keys(value).sort();
  return keys.length === COMPARED_CORE_KEYS.length && keys.every((k, i) => k === COMPARED_CORE_KEYS[i]);
}

/* ------------------------------------------------------------------------- */
/* Artifact-closure digests                                                   */
/* ------------------------------------------------------------------------- */

const UTF8 = new TextEncoder();

/**
 * Ordinal **UTF-8 byte** order — which is what §3.5.1 pins, and not what `.sort()` gives.
 *
 * JavaScript's default comparator orders by UTF-16 **code unit**, and the two disagree for
 * any pair straddling the surrogate range: a supplementary character (U+10000 and above)
 * encodes as a lead surrogate `0xD800`–`0xDBFF` in UTF-16 but as a `0xF0`-or-higher lead byte
 * in UTF-8, so it sorts *before* U+E000–U+FFFF under `.sort()` and *after* it under byte
 * order. The current model closure is pure ASCII, where the two orders coincide exactly — so
 * this changes no landed digest and does not invalidate A1 (asserted in
 * `embedding-broker-execution-profile.test.ts`). It is the divergence a closure containing one
 * non-ASCII filename would silently introduce: two hosts agreeing on every byte of every file
 * would compute two different manifest roots, and the profile comparison would refuse a peer
 * that is in fact identical.
 *
 * The previous "ordinal" test could not detect this. It distinguished default sort from
 * *locale* sort using ASCII names, which is a different axis: `localeCompare` differs from
 * both, so passing it says nothing about UTF-16 versus UTF-8.
 */
function compareUtf8Bytes(a: string, b: string): number {
  const left = UTF8.encode(a);
  const right = UTF8.encode(b);
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i += 1) {
    const delta = left[i]! - right[i]!;
    if (delta !== 0) return delta;
  }
  return left.length - right.length;
}

/**
 * Manifest-root digest over an artifact **closure**:
 * sorted logical-relative paths → per-file SHA-256 → one manifest-root SHA-256.
 *
 * Never one file. A single ONNX hash does not bind the tokenizer vocabulary, `config.json`,
 * special-token maps, or external model data — each of which changes output while leaving a
 * single-file digest unmoved (§3.5.1).
 *
 * Relative paths are normalised to POSIX separators so a digest computed on Windows equals
 * one computed on Linux for the same closure; otherwise the platform would silently become
 * part of the identity.
 */
export function closureDigest(baseDirectory: string, relativePaths: readonly string[]): string {
  const lines = [...relativePaths]
    .map((p) => p.split(sep).join(posix.sep))
    .sort(compareUtf8Bytes)
    .map((rel) => {
      const abs = join(baseDirectory, rel.split(posix.sep).join(sep));
      const hash = createHash('sha256').update(readFileSync(abs)).digest('hex');
      return `${rel}:${hash}`;
    });
  return `sha256:${createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex')}`;
}

/** Enumerate a closure's members relative to its base, sorted, POSIX-separated. */
export function enumerateClosure(baseDirectory: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const abs = join(dir, entry);
      const rel = prefix ? `${prefix}${posix.sep}${entry}` : entry;
      if (statSync(abs).isDirectory()) walk(abs, rel);
      else out.push(rel);
    }
  };
  walk(baseDirectory, '');
  // This sort, not the per-directory one above, is what fixes the enumerated order: the walk's
  // `readdirSync(...).sort()` only decides traversal order and is fully re-sorted here.
  return out.sort(compareUtf8Bytes);
}

/* ------------------------------------------------------------------------- */
/* Native inference build — MANIFEST-resolved, never load-resolved            */
/* ------------------------------------------------------------------------- */

const NODE_PLATFORM_SEGMENTS: Readonly<Record<string, OsName>> = { win32: 'windows', linux: 'linux', darwin: 'macos' };

export function osNameFor(platform: string = process.platform): OsName | null {
  return NODE_PLATFORM_SEGMENTS[platform] ?? null;
}

export function archNameFor(arch: string = process.arch): ArchName | null {
  return arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : null;
}

/**
 * Resolve the native build from the **filesystem only** (§3.5.1).
 *
 * Deliberate constraints, each of which the census or the client-safety rule requires:
 *   - `node:fs` / `node:path` only. **Never** `require.resolve` or `import.meta.resolve`
 *     with a governed specifier, and never an import through a constructed string — the
 *     landed census fails closed on unanalyzable specifiers.
 *   - ABI comes from the selected manifest's `binary.napi_versions`, and the artifact from
 *     `bin/napi-v<abi>/<node-platform>/<node-arch>/onnxruntime_binding.node`.
 *   - **Ambiguity is not a guess.** Multiple applicable package copies or prebuilds, or no
 *     unique ABI/artifact, yields `not_applicable` with the reason recorded.
 *
 * This identifies the single manifest selection visible on disk. It **does not establish
 * which native bytes the runtime actually loaded** — `load_resolved` is deferred to Stage B.
 */
export function resolveNativeInferenceBuild(startDirectory: string): NativeInferenceBuild {
  const ambiguous: NativeInferenceBuild = { resolution: 'not_applicable', reason: 'ambiguous_manifest_resolution' };
  const os = osNameFor();
  const arch = archNameFor();
  if (os === null || arch === null) return ambiguous;

  // Enumerate ancestor node_modules/onnxruntime-node/package.json candidates.
  const candidates: string[] = [];
  let dir = startDirectory;
  for (let hop = 0; hop < 12; hop += 1) {
    const manifest = join(dir, 'node_modules', 'onnxruntime-node', 'package.json');
    if (existsSync(manifest)) candidates.push(manifest);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Exactly one applicable package, or it is ambiguity rather than a choice.
  const unique = [...new Set(candidates)];
  if (unique.length !== 1) return ambiguous;

  let parsed: { version?: unknown; binary?: { napi_versions?: unknown } };
  try {
    parsed = JSON.parse(readFileSync(unique[0]!, 'utf8')) as typeof parsed;
  } catch {
    return ambiguous;
  }

  const packageVersion = typeof parsed.version === 'string' ? parsed.version : null;
  const abis = parsed.binary?.napi_versions;
  if (packageVersion === null || !Array.isArray(abis)) return ambiguous;

  const packageRoot = dirname(unique[0]!);
  const nodePlatform = process.platform;
  const applicable = abis
    .filter((a): a is number => typeof a === 'number')
    .map((abi) => ({ abi, rel: posix.join('bin', `napi-v${abi}`, nodePlatform, process.arch, 'onnxruntime_binding.node') }))
    .filter(({ rel }) => existsSync(join(packageRoot, rel.split(posix.sep).join(sep))));

  if (applicable.length !== 1) return ambiguous;

  return {
    resolution: 'manifest_resolved',
    package: 'onnxruntime-node',
    packageVersion,
    // Retains the package's physical platform segment; carries no absolute private path.
    artifactRelativePath: applicable[0]!.rel,
    os,
    arch,
    abi: applicable[0]!.abi,
  };
}

/* ------------------------------------------------------------------------- */
/* LOAD-resolved native identity — B1 (§3.5.1 Stage-B obligation, §13.5.1)     */
/* ------------------------------------------------------------------------- */

/**
 * The loader's own list of mapped shared objects, or `null` if this runtime will not give it.
 *
 * **`process.report.getReport()` — a runtime API, so this needs no new source surface and no
 * governed import.** §3.5.1 requires `load_resolved` be established "through §7.2b's
 * `worker.ts` / `execution-profile.ts` introspection pair, or stop and revise if that pair
 * cannot observe it". It can: measured on Bun 1.3.14 (probe
 * `stage-b/harness/b1/probe-load-resolved.ts`, run `b1gpu-20260905-013744`), `sharedObjects`
 * goes from 38 entries before the governed import to **57** after a CPU/q8 load and **83**
 * after a WebGPU/fp16 load, with `onnxruntime_binding.node` and `onnxruntime.dll` present only
 * in the after-set.
 *
 * That before/after pairing is the **calibration**, and it is why this is a load observation
 * rather than a restatement of the filesystem: an instrument returning the same set both times
 * would be reading something static, and its agreement with the manifest would be vacuous. The
 * probe also carries a negative needle that must never match, so the matcher is not
 * always-true. `process.moduleLoadList` and `require.cache` were measured **unavailable** under
 * this runtime (0 entries, absent) and are deliberately not used as substitutes — a neighbouring
 * measurement published under this name would be exactly the relabelling §13.5.1 forbids.
 */
function loadedSharedObjects(): string[] | null {
  try {
    const report = (process as unknown as { report?: { getReport?: () => unknown } }).report;
    if (report === undefined || typeof report.getReport !== 'function') return null;
    const raw = report.getReport();
    const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { sharedObjects?: unknown };
    const objects = parsed.sharedObjects;
    if (!Array.isArray(objects)) return null;
    const strings = objects.filter((o): o is string => typeof o === 'string');
    return strings.length === 0 ? null : strings;
  } catch {
    return null;
  }
}

/** The one mapped path whose basename matches, or `null` unless there is exactly one. */
function uniqueMappedPath(objects: readonly string[], basename: string, platform: string): string | null {
  const fold = (value: string): string => platform === 'linux' ? value : value.toLowerCase();
  const wanted = fold(basename);
  const separators = platform === 'win32' ? ['\\', '/'] : ['/'];
  // The loader can list one module more than once; distinct PATHS are what constitute
  // ambiguity, so de-duplicate before counting. (Measured: the binding appears twice.)
  const hits = [...new Set(
    objects.filter(o => separators.some(separator => fold(o).endsWith(`${separator}${wanted}`))),
  )];
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * Relative to the **onnxruntime-node package root**, POSIX-separated — never an absolute
 * private path (§3.5.1).
 *
 * **The root is the ORT package, not the SAMS package, and getting that wrong made the
 * cross-check meaningless.** `resolveNativeInferenceBuild` composes its
 * `artifactRelativePath` as `bin/napi-v<abi>/<platform>/<arch>/onnxruntime_binding.node` —
 * relative to the ORT package. A first version of this function relativised against the SAMS
 * package root instead, yielding
 * `node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node`, so
 * `manifestAgrees` compared two strings that describe the same file from different roots and
 * could never be equal. Measured `false` on BOTH bindings — an instrument that discriminates
 * (it is not vacuously true) but is aimed at the wrong proposition, which is the failure mode
 * a calibration control does not catch because control and measurement share the defect.
 *
 * Anchoring on the `node_modules/onnxruntime-node/` segment rather than on a caller-supplied
 * root is what makes the two observations commensurable by construction: both now name the
 * artifact the same way, so equality means agreement rather than coincidence of formatting.
 */
function ortPackageRelative(absolute: string, platform: string): string | null {
  const normalized = platform === 'win32' ? absolute.split('\\').join(posix.sep) : absolute;
  const marker = 'node_modules/onnxruntime-node/';
  const at = (platform === 'linux' ? normalized : normalized.toLowerCase()).lastIndexOf(marker);
  if (at < 0) return null;
  const rel = normalized.slice(at + marker.length);
  return rel.length === 0 ? null : rel;
}

function fileBytes(path: string): number | null {
  try {
    const s = statSync(path);
    return s.isFile() ? s.size : null;
  } catch {
    return null;
  }
}

/**
 * Establish which native bytes the runtime **actually loaded**, or say honestly that it could
 * not be established.
 *
 * This is the Stage-B obligation `resolveNativeInferenceBuild`'s note defers: *"This identifies
 * the single manifest selection visible on disk. It does not establish which native bytes the
 * runtime actually loaded — `load_resolved` is deferred to Stage B."*
 *
 * **It must be called AFTER the model has loaded.** Before the governed import the loader has
 * mapped no ORT at all, so an early call yields `not_applicable`, not a wrong answer — the
 * failure direction is the safe one, and `worker.ts` calls it after warmup.
 *
 * **Ambiguity is not a guess**, exactly as on the manifest path: more than one distinct mapped
 * binding, a path outside the package root, or an unreadable size all yield `not_applicable`
 * rather than a chosen candidate.
 *
 * **Takes no package root.** Paths are anchored on the `node_modules/onnxruntime-node/` segment
 * inside the mapped path itself (see {@link ortPackageRelative}), which is what makes the
 * result directly comparable to the manifest observation rather than merely similar to it.
 *
 * @param manifest the manifest observation to cross-check against
 */
export interface LoadedNativeView {
  readonly platform?: string;
  readonly arch?: string;
  readonly sharedObjects?: readonly string[] | null;
  readonly fileBytes?: (path: string) => number | null;
}

export function resolveLoadedNativeInferenceBuild(
  manifest: NativeInferenceBuild,
  view: LoadedNativeView = {},
): NativeInferenceBuild {
  const unavailable: NativeInferenceBuild = {
    resolution: 'not_applicable', reason: 'loader_view_unavailable',
  };

  const platform = view.platform ?? process.platform;
  const bytesOf = view.fileBytes ?? fileBytes;
  const objects = view.sharedObjects === undefined ? loadedSharedObjects() : view.sharedObjects;
  if (objects === null) return unavailable;

  const bindingAbs = uniqueMappedPath(objects, 'onnxruntime_binding.node', platform);
  if (bindingAbs === null) return unavailable;

  // The platform's native runtime library, alongside the binding.
  const libraryName = platform === 'win32' ? 'onnxruntime.dll'
    : platform === 'darwin' ? 'libonnxruntime.dylib'
    : platform === 'linux' ? 'libonnxruntime.so.1' : 'libonnxruntime.so';
  const libraryAbs = uniqueMappedPath(objects, libraryName, platform);
  if (libraryAbs === null) return unavailable;

  const artifactRelativePath = ortPackageRelative(bindingAbs, platform);
  const runtimeLibraryRelativePath = ortPackageRelative(libraryAbs, platform);
  if (artifactRelativePath === null || runtimeLibraryRelativePath === null) return unavailable;

  const artifactBytes = bytesOf(bindingAbs);
  const runtimeLibraryBytes = bytesOf(libraryAbs);
  if (artifactBytes === null || runtimeLibraryBytes === null) return unavailable;

  const os = osNameFor(platform);
  const arch = archNameFor(view.arch ?? process.arch);
  if (os === null || arch === null) return unavailable;

  // The ABI and version come from the manifest observation, which is the only place they are
  // stated. If the manifest could not resolve, the loaded identity is still reported — with
  // `manifestAgrees: false`, because no agreement was established, not because one was refuted.
  const manifestResolved = manifest.resolution === 'manifest_resolved' ? manifest : null;
  const abiMatch = /napi-v(\d+)/.exec(artifactRelativePath);
  const abi = manifestResolved?.abi ?? (abiMatch === null ? null : Number(abiMatch[1]));
  if (abi === null || !Number.isInteger(abi)) return unavailable;

  return {
    resolution: 'load_resolved',
    package: 'onnxruntime-node',
    packageVersion: manifestResolved?.packageVersion ?? 'unknown',
    artifactRelativePath,
    artifactBytes,
    runtimeLibraryRelativePath,
    runtimeLibraryBytes,
    // Exact string equality against the manifest's own relative path. A mismatch is the case
    // the manifest observation structurally cannot see, and it is published rather than healed.
    manifestAgrees: manifestResolved !== null
      && manifestResolved.artifactRelativePath === artifactRelativePath,
    os,
    arch,
    abi,
  };
}

/* ------------------------------------------------------------------------- */
/* Post-load runtime facts (§3.5.1 Rev-42 amendment; freeze row 4)            */
/* ------------------------------------------------------------------------- */

/**
 * What the worker publishes with READY: facts **bound to vectors, not compared pre-flight**.
 *
 * `hostLogicalProcessors` joins `nativeInferenceBuild` here rather than in the compared core,
 * and §3.5.1 is explicit about why: it *"describes the realized host environment, not a
 * requested session-option policy."* The core carries the **declared policy**
 * (`intraOpNumThreads: { mode: 'runtime_default' }` on both bindings), and a client cannot
 * know a host's processor count before it reaches that host — so putting it in the pre-flight
 * string would make the guard unimplementable in exactly the way Rev 24's
 * `webgpuRuntimeVersion` was.
 *
 * What it is *for*: `NUMBER_OF_PROCESSORS` is one of `launch.ts`'s six allowlisted keys and
 * ORT's default intra-op thread count derives from it, so the spawned worker and the
 * in-process baseline can differ on a fact neither declares. Freeze row 4 withdrew the
 * explicit `intraOpNumThreads = 1` pin as over-formalization and replaced it with this:
 * *"its influence is not silent … the parity arm compares the values exactly and records
 * both. Missing, malformed, or unequal facts invalidate the parity arm."* Publishing the
 * value makes a host-environment difference **visible** without pretending to control a
 * hidden runtime default.
 */
export interface WorkerRuntimeFacts {
  readonly nativeInferenceBuild: NativeInferenceBuild | {
    readonly resolution: 'manifest_resolved'; readonly package: 'llama.cpp'; readonly build: string;
    readonly binarySha256: string; readonly device: 'CUDA0'; readonly fullOffload: true;
  };
  /** OS-selected positive observation: Windows NUMBER_OF_PROCESSORS; Linux
   * os.cpus().length. Neither asserts affinity or the actual ORT thread count. */
  readonly hostLogicalProcessors: number;
}
export interface OnnxWorkerRuntimeFacts {
  readonly nativeInferenceBuild: NativeInferenceBuild;
  readonly hostLogicalProcessors: number;
}

/**
 * The strict predicate both sides use for {@link WorkerRuntimeFacts.hostLogicalProcessors}.
 *
 * `Number.isInteger` alone would accept `0` and negatives; `> 0` alone would accept `2.5` and
 * `Infinity`. A processor count is a positive integer or it is not the fact, and the two
 * halves reject different things — which is why both are here rather than one standing in for
 * the other.
 */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Read the process-visible logical-processor count, or `null`.
 *
 * **`null` rather than a fallback, and the distinction is the point.** `os.cpus().length` and
 * `os.availableParallelism()` are *different facts* about the same machine: they read the OS,
 * while ORT's default derives from the **environment variable**, which `launch.ts` allowlists
 * precisely so the child sees the parent's value. Substituting one for the other would
 * publish a number under the name of a fact it is not, and the parity arm comparing two such
 * numbers could agree while the value ORT actually used differed. Absence is not zero and is
 * not a neighbouring measurement.
 *
 * `Number.parseInt` is deliberately **not** used: it accepts `"8cores"` and `"8.9"` and
 * yields `8` for both. The exact-digits guard is what makes a malformed value malformed.
 */
export function readHostLogicalProcessors(
  source: Readonly<Record<string, string | undefined>> = process.env,
): number | null {
  const raw = source.NUMBER_OF_PROCESSORS;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return null;
  const parsed = Number(raw);
  return isPositiveInteger(parsed) ? parsed : null;
}

/** Read the fact this OS defines, never a cross-OS fallback. */
export function readHostLogicalProcessorsFor(os: OsName,
  environment: Readonly<Record<string, string | undefined>>, enumerateLogicalCpus: () => number): number | null {
  if (os !== 'linux') return readHostLogicalProcessors(environment);
  try { const count = enumerateLogicalCpus(); return isPositiveInteger(count) ? count : null; }
  catch { return null; }
}

/** Read a dependency version from a package manifest without resolving the package. */
export function readDependencyVersion(packageJsonPath: string, field: 'version'): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    const v = (parsed as Record<string, unknown>)[field];
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* Stage-A construction helper                                                */
/* ------------------------------------------------------------------------- */

export const RUNTIME_DEFAULT_SESSION_OPTIONS: SessionOptionsPolicy = {
  graphOptimizationLevel: { mode: 'runtime_default' },
  intraOpNumThreads: { mode: 'runtime_default' },
};

export interface BuildComparedCoreInput {
  readonly model: string;
  readonly modelArtifactManifest: string;
  readonly tokenizerArtifactManifest: string;
  readonly queryPrefix: string;
  readonly documentPrefix: string;
  readonly pooling: string;
  readonly normalize: boolean;
  readonly dimensions: number;
  readonly dtype: Dtype;
  readonly executionProvider: ExecutionProvider;
  readonly sessionOptions?: SessionOptionsPolicy;
  readonly transformersVersion: string;
  readonly onnxruntimeVersion: string;
  readonly os: OsName;
  readonly arch: ArchName;
}

export function buildComparedCore(input: BuildComparedCoreInput): OnnxComparedCore {
  // `batchCompositionDependentFor` throws on an unbound pair, so this call is what rejects
  // an invalid binding. It is stated explicitly rather than left implicit because the
  // rejection is a contract of this function, not a side effect of a lookup.
  if (input.executionProvider === 'llamacpp-cuda' || input.dtype === 'q8_0') throw new Error('engine binding needs profile v3');
  const batchCompositionDependent = batchCompositionDependentFor(input.executionProvider, input.dtype);
  return {
    profileVersion: '2',
    model: input.model,
    modelArtifactManifest: input.modelArtifactManifest,
    tokenizerArtifactManifest: input.tokenizerArtifactManifest,
    queryPrefix: input.queryPrefix,
    documentPrefix: input.documentPrefix,
    truncation: 'js-substring-utf16-2048',
    batchCompositionDependent,
    pooling: input.pooling,
    normalize: input.normalize,
    dimensions: input.dimensions,
    dtype: input.dtype,
    executionProvider: input.executionProvider,
    sessionOptions: input.sessionOptions ?? RUNTIME_DEFAULT_SESSION_OPTIONS,
    transformersVersion: input.transformersVersion,
    onnxruntimeVersion: input.onnxruntimeVersion,
    os: input.os,
    arch: input.arch,
  };
}
