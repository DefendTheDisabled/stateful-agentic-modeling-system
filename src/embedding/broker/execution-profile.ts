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
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';

/* ------------------------------------------------------------------------- */
/* Types                                                                      */
/* ------------------------------------------------------------------------- */

export type DeclaredPolicy<T> = { readonly mode: 'runtime_default' } | { readonly mode: 'explicit'; readonly value: T };

export type GraphOptimizationLevel = 'disabled' | 'basic' | 'extended' | 'all';

export interface SessionOptionsPolicy {
  readonly graphOptimizationLevel: DeclaredPolicy<GraphOptimizationLevel>;
  readonly intraOpNumThreads: DeclaredPolicy<number>;
}

export type ExecutionProvider = 'cpu' | 'webgpu';
export type Dtype = 'fp16' | 'q8';
export type OsName = 'windows' | 'linux' | 'macos';
export type ArchName = 'x64' | 'arm64';

/** The compared core — exactly these keys, no others. Unknown or missing keys are a hard
 *  rejection (§3.5.1). */
export interface ComparedCore {
  readonly profileVersion: '1';
  readonly model: string;
  readonly modelArtifactManifest: string;
  readonly tokenizerArtifactManifest: string;
  readonly queryPrefix: string;
  readonly documentPrefix: string;
  readonly truncation: 'js-substring-utf16-2048';
  readonly pooling: string;
  readonly normalize: boolean;
  readonly dimensions: number;
  readonly dtype: Dtype;
  readonly executionProvider: ExecutionProvider;
  readonly sessionOptions: SessionOptionsPolicy;
  readonly transformersVersion: string;
  readonly onnxruntimeVersion: string;
  readonly os: OsName;
  readonly arch: ArchName;
}

export const COMPARED_CORE_KEYS = [
  'arch', 'dimensions', 'documentPrefix', 'dtype', 'executionProvider', 'model',
  'modelArtifactManifest', 'normalize', 'onnxruntimeVersion', 'os', 'pooling',
  'profileVersion', 'queryPrefix', 'sessionOptions', 'tokenizerArtifactManifest',
  'transformersVersion', 'truncation',
] as const;

/** Published with READY, bound to vectors, **not** compared pre-flight (§3.5.1). */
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
  | { readonly resolution: 'not_applicable'; readonly reason: 'ambiguous_manifest_resolution' };

/* ------------------------------------------------------------------------- */
/* Provider / dtype binding                                                   */
/* ------------------------------------------------------------------------- */

/** V1 accepts exactly two pairs, matching what `embedding.ts` loads today. Every other
 *  pair rejects — DML and CUDA remain in-process fallbacks and are not broker profiles. */
export function isValidProviderDtype(provider: ExecutionProvider, dtype: Dtype): boolean {
  return (provider === 'cpu' && dtype === 'q8') || (provider === 'webgpu' && dtype === 'fp16');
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

/** Strict shape check: exactly the expected keys, no others (§3.5.1). */
export function hasExactComparedCoreKeys(value: object): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === COMPARED_CORE_KEYS.length && keys.every((k, i) => k === COMPARED_CORE_KEYS[i]);
}

/* ------------------------------------------------------------------------- */
/* Artifact-closure digests                                                   */
/* ------------------------------------------------------------------------- */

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
    .sort()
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
  return out.sort();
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

export function buildComparedCore(input: BuildComparedCoreInput): ComparedCore {
  if (!isValidProviderDtype(input.executionProvider, input.dtype)) {
    throw new Error(`invalid provider/dtype binding: ${input.executionProvider}/${input.dtype}`);
  }
  return {
    profileVersion: '1',
    model: input.model,
    modelArtifactManifest: input.modelArtifactManifest,
    tokenizerArtifactManifest: input.tokenizerArtifactManifest,
    queryPrefix: input.queryPrefix,
    documentPrefix: input.documentPrefix,
    truncation: 'js-substring-utf16-2048',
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
