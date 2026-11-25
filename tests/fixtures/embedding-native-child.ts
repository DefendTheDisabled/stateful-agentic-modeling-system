/**
 * CP-062 §7.3 / §12.6 — paired privacy child fixture.
 *
 * This module is BOTH:
 *   1. a library of shared constants imported by
 *      `tests/integration/embedding-native-child.test.ts`, and
 *   2. a child entrypoint executed in a spawned process (`import.meta.main`).
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHY THE PARENT, NOT THE CHILD, DECIDES WHETHER A LEAK OCCURRED
 * ────────────────────────────────────────────────────────────────────────────
 * Three separate in-process capture instruments were built and all three
 * produced FALSE NEGATIVES on a leak that was demonstrably occurring:
 *
 *   - intercepting `console.error` and serialising its arguments threw
 *     ("JSON.stringify cannot serialize BigInt") on the tensor payload — the
 *     interceptor died on the exact object it existed to detect;
 *   - intercepting `process.stderr.write` captured ZERO bytes, because in Bun
 *     `console.error` writes to fd 2 natively and bypasses the JS property;
 *   - both reported "no leak" while the dump was plainly visible on the
 *     terminal.
 *
 * A privacy proof whose instrument can fail silently in the SAFE direction is
 * worthless. So the child NEVER inspects its own output. It emits only control
 * facts (did the seam run, what log levels were observed), and the parent
 * asserts over the child's RAW captured stdout/stderr bytes and the raw log
 * files. This is exactly what §7.3 prescribes and the reason it prescribes it.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHY THE SEAM REPORTS ON A DIFFERENT CHANNEL THAN THE LEAK
 * ────────────────────────────────────────────────────────────────────────────
 * The guarded child proves a NEGATIVE (no leak phrase, no marker). A negative
 * is vacuous unless the bundled error path actually executed — a guarded child
 * that never reached `sessionRun` would "pass" while proving nothing.
 *
 * The seam therefore writes `SEAM_EXECUTED_TOKEN` to **stdout**, while the leak
 * travels the library logger to **stderr**. The parent requires the seam token
 * to be present AND the leak markers to be absent. One channel establishes that
 * the instrument was aimed at something; the other establishes what it saw.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * MODEL CACHE — NO ISOLATION DEVIATION
 * ────────────────────────────────────────────────────────────────────────────
 * `buildCurrentIsolatedChildEnvironment` redirects XDG_CACHE_HOME into the
 * supervised run root, so a child would otherwise face an EMPTY model cache and
 * download ~131 MB of ONNX per run. `XDG_CACHE_HOME` is a PROTECTED_ENV_KEY and
 * `SAFE_INHERITED_ENV_KEYS` has no passthrough, so it can be neither overridden
 * through the harness metadata channel nor inherited — and MUST NOT be, since
 * §10.5 makes every harness file an explicit non-edit.
 *
 * The parent therefore COPIES the four files a CPU/q8 run needs into the
 * isolated `XDG_CACHE_HOME` before spawning (see the parent test's
 * `stageModelCache`). This child consequently needs no override of any kind:
 * it resolves the model cache from the ordinary isolated XDG_CACHE_HOME by the
 * exact rule `write/embedding.ts` uses, so it reads and writes only inside the
 * one supervised marked root. Copying rather than linking means any write the
 * runtime might make lands on the copy, never on the real cache, which §10.7
 * requires to remain untouched.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

// ─── Public contract shared with the parent test ────────────────────────────

export const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';

/** Child → parent structured control channel (stdout). */
export const RESULT_PREFIX = 'SAMS_CHILD_RESULT ';

/** Written to stdout by the seam. Proves the bundled catch path was reached. */
export const SEAM_EXECUTED_TOKEN = 'SAMS_CHILD_SEAM_EXECUTED';

/** The known Transformers.js leak phrase (bundled `dist/transformers.node.mjs`). */
export const LEAK_PHRASE = 'Inputs given to model';

/** Unique synthetic marker carried by the seam's rejection. */
export const LEAK_MARKER = 'SYNTHETIC-LEAK-MARKER-7f3a91d6';

/**
 * Distinct secret sentinels, one per §7.3 injection point. Each is asserted
 * absent from every captured channel in the guarded and census children, in
 * plaintext AND as a deterministic hash (a hash of user content is itself a
 * forbidden derived value under §7.1).
 */
export const SENTINELS = {
  inputText: 'SENTINEL-INPUT-4a91f7c2',
  errorName: 'SENTINEL-NAME-b83d15e0',
  errorMessage: 'SENTINEL-MSG-6c2e94af',
  causeMessage: 'SENTINEL-CAUSE-1f7b30d5',
  hostileGetter: 'SENTINEL-HOSTILE-9e4c82b1',
  fakeCachePath: 'X:\\SENTINEL-CACHE-5d0a63f4\\models',
} as const;

export type SentinelKey = keyof typeof SENTINELS;

/** Deterministic hash of a sentinel — forbidden as a derived value (§7.1). */
export function sentinelHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Tensor/token markers that must never appear through the guarded path (§12.6). */
export const FORBIDDEN_TENSOR_MARKERS = [
  'BigInt64Array',
  'Float32Array',
  'input_ids',
  'attention_mask',
  'token_type_ids',
] as const;

export type ChildMode =
  | 'positive' | 'guarded' | 'census' | 'census-fallback' | 'census-setup-failure'
  | 'census-warmup-failure' | 'census-factory-preflight' | 'heartbeat';

export interface ChildResult {
  mode: ChildMode;
  ok: boolean;
  /** Set when the child failed structurally (not a privacy outcome). */
  error?: string;
  [key: string]: unknown;
}

// ─── Synthetic error carrying every sentinel injection point ────────────────

/**
 * Builds the rejection thrown from inside the real session run.
 *
 * Sentinels are placed in `name`, `message`, a nested `cause`, and a hostile
 * throwing getter, per §7.3. Template-stringifying an Error (which the bundled
 * catch does) yields `name: message`, so the positive control proves the
 * capture harness sees BOTH; the guarded child proves neither survives.
 */
function buildSyntheticError(): Error {
  const cause = new Error(`synthetic cause ${SENTINELS.causeMessage}`);
  const error = new Error(
    `synthetic session failure ${LEAK_MARKER} ${SENTINELS.errorMessage}`,
    { cause },
  );
  error.name = `SyntheticError_${SENTINELS.errorName}`;
  // Hostile getter: any consumer that enumerates/serialises this object throws.
  // The classifier (§6.8) reads only name/message/cause under guarded
  // Reflect.get, so it must never touch this property.
  Object.defineProperty(error, 'hostileField', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter ${SENTINELS.hostileGetter}`);
    },
  });
  return error;
}

/**
 * Replaces ONLY the real session run result, which is the narrowest seam that
 * reaches the bundled execution/error-catch boundary (§7.3: "The seam may
 * replace only the real session run result needed to force the bundled catch").
 *
 * It does NOT replace the public package logger, the catch block, or any
 * `src/...` module, and it does not make a mock-only path pass: the pipeline,
 * tokenizer, tensors and `sessionRun` are all the real bundled implementations.
 */
function installSessionSeam(pipeline: unknown): number {
  const sessions = (pipeline as { model?: { sessions?: Record<string, { run?: unknown }> } })
    ?.model?.sessions;
  if (!sessions) return 0;
  let installed = 0;
  for (const key of Object.keys(sessions)) {
    const session = sessions[key];
    if (!session) continue;
    session.run = async () => {
      // Separate channel from the leak: proves the bundled catch was reached.
      console.log(SEAM_EXECUTED_TOKEN);
      throw buildSyntheticError();
    };
    installed += 1;
  }
  return installed;
}

function emit(result: ChildResult): void {
  console.log(RESULT_PREFIX + JSON.stringify(result));
}

/**
 * Resolves the model cache from the isolated XDG root by the exact rule
 * `write/embedding.ts` uses, so the positive control (which never imports SAMS)
 * still lands on the same directory the parent staged.
 */
function isolatedModelCacheDir(): string {
  const base = process.env.XDG_CACHE_HOME;
  if (!base) throw new Error('XDG_CACHE_HOME was not established by the test isolation preload');
  return join(base, process.platform === 'win32' ? 'ACF' : 'acf', 'sams', 'models');
}

// ─── Mode 1: positive control ───────────────────────────────────────────────

/**
 * Imports ONLY the public package export — never `@huggingface/transformers/src/...`,
 * which §11.3 item 25 makes a hard failure — sets the bound module instance to
 * ERROR, and forces the bundled catch.
 *
 * ERROR is the decisive level: the bundled gate is `env.logLevel <= LogLevel.ERROR`,
 * so ERROR (40) satisfies `40 <= 40` and emits. This is also precisely the level
 * pre-CP SAMS used, which is why the leak was reachable in production.
 *
 * Expected parent-side outcome: the leak phrase AND the marker ARE present.
 * This child demonstrates the harness can see the bundled leak; without it, a
 * clean guarded child would prove nothing.
 */
async function runPositive(): Promise<ChildResult> {
  const hf = await import('@huggingface/transformers');
  const env = hf.env as unknown as Record<string, unknown>;
  env.cacheDir = isolatedModelCacheDir();
  env.logLevel = hf.LogLevel.ERROR;

  const pipeline = await hf.pipeline('feature-extraction', MODEL_ID, {
    dtype: 'q8',
    device: 'cpu',
  });
  const seams = installSessionSeam(pipeline);

  let threwName: string | null = null;
  try {
    await (pipeline as unknown as (t: string, o: unknown) => Promise<unknown>)(
      `search_document: ${SENTINELS.inputText}`,
      { pooling: 'mean', normalize: true },
    );
  } catch (error) {
    threwName = error instanceof Error ? error.name : 'non-error';
  }

  return {
    mode: 'positive',
    ok: seams > 0 && threwName !== null,
    seamsInstalled: seams,
    threwName,
    envLogLevel: env.logLevel as number,
  };
}

// ─── Mode 2: guarded child ──────────────────────────────────────────────────

/**
 * Drives the SAME bundled path through the SAMS public provider, mutates the
 * exact bound module object to ERROR immediately before the operation, and
 * proves the guard re-asserts NONE and ORT `'fatal'` before invoking pipe.
 *
 * Expected parent-side outcome: the seam token IS present (the bundled catch
 * ran) and NEITHER the leak phrase NOR the marker NOR any sentinel appears.
 */
async function runGuarded(): Promise<ChildResult> {
  const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');
  const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');

  // Warm up through the public path so a concrete pipeline exists and the
  // guard has bound the module identities.
  const warm = await provider.embedDocument('warmup text');

  const pipeline = (provider as unknown as { pipeline: unknown }).pipeline;
  const seams = installSessionSeam(pipeline);

  // Mutate the exact bound module object to ERROR immediately before the
  // operation (§7.3 guarded-child requirement / §12.5 item 6).
  const hf = await import('@huggingface/transformers');
  const env = hf.env as unknown as Record<string, unknown>;
  env.logLevel = hf.LogLevel.ERROR;
  const mutatedTo = env.logLevel as number;

  const result = await provider.embedDocument(`${SENTINELS.inputText}`);

  // Read back what the guard left behind.
  const ort = await import('onnxruntime-node');
  const ortEnv = (ort as unknown as { env: Record<string, unknown> }).env;

  return {
    mode: 'guarded',
    ok: seams > 0 && warm !== null && result === null,
    warmupProducedVector: warm !== null,
    seamsInstalled: seams,
    mutatedTo,
    hfLogLevelAfter: env.logLevel as number,
    logLevelNone: hf.LogLevel.NONE,
    ortLogLevelAfter: ortEnv.logLevel as string,
    embedReturnedNull: result === null,
  };
}

// ─── Mode 3: diagnostic census ──────────────────────────────────────────────

/**
 * Drives SAMS diagnostic sites from the §7.2 census with sentinels present
 * everywhere, so the parent can assert that the SAMS debug log contains only
 * typed/allowlisted content.
 *
 * Runs two scenarios:
 *   (a) a NO-MODEL scenario with a sentinel-bearing cache path and an
 *       unreachable device chain, which reaches the cache-configured,
 *       device-unavailable and all-devices-unavailable sites without loading
 *       anything — this is how the fake-cache-path sentinel is exercised;
 *   (b) a real-model scenario driving inference-side sites: breaker-open,
 *       malformed output, inference error, batch clamp and batch error.
 */
async function runCensus(): Promise<ChildResult> {
  const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');

  // Real-model scenario driving inference-side diagnostics. The device-chain
  // exhaustion and fake-cache-path sentinel run in their own child
  // ('census-fallback'), because a failed binding in this realm would leave the
  // guard's logging ownership bound to a sentinel cache path and contaminate
  // every later scenario here.
  //
  // ORDER IS LOAD-BEARING (AUDIT FINDING MF-08). The circuit breaker opens
  // after three consecutive failures, and once open every later call returns at
  // P-12/P-20 BEFORE reaching `pipe`. The previous ordering ran the scalar
  // error loop first, so the batch call could never reach P-22 — the audit's
  // "site 18" omission was an ordering consequence, not a missing scenario.
  // Every scenario that must reach `pipe` therefore runs before the loop that
  // opens the breaker, and the breaker-opening loop runs last.
  const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
  const warm = await provider.embedDocument('warmup text');

  const pipeline = (provider as unknown as { pipeline: unknown }).pipeline;
  const sessions = (pipeline as { model?: { sessions?: Record<string, { run?: unknown }> } })
    ?.model?.sessions ?? {};

  // THE BREAKER BUDGET IS THE BINDING CONSTRAINT. Each provider instance opens
  // its breaker after three consecutive failures, and §6.10 states failures are
  // NOT aggregated across instances. Only three `pipe`-reaching failure
  // scenarios therefore fit per provider, so the census is split across two.
  // Provider A spends its three on P-15/P-22/P-17 and then exercises the two
  // breaker-open sites; provider B gets a fresh budget for P-16 and P-18.

  // P-19 batch size clamped — more than EMBEDDING_MAX_BATCH_SIZE (128), while
  // the model still works and no failure has been recorded.
  const clampProbe = await provider.embedDocumentBatch(
    Array.from({ length: 130 }, () => 'batch clamp probe'),
  );

  // P-15 scalar timeout (failure 1) — a seam that settles at ~600ms outruns the
  // 200ms query budget, so the public timer wins. It SETTLES rather than
  // hanging: a never-settling seam would retain realm ownership permanently
  // (§6.6) and block every later scenario in this child.
  for (const key of Object.keys(sessions)) {
    sessions[key]!.run = () => new Promise(resolve => setTimeout(() => resolve({}), 600));
  }
  const timedOut = await provider.embedQuery(`${SENTINELS.inputText}`);
  // Let the opaque promise settle so the token releases before continuing.
  await new Promise(resolve => setTimeout(resolve, 900));

  // P-22 batch inference error (failure 2) — reaches `pipe` only while the
  // breaker is still closed. That reachability, not a missing scenario, is what
  // the audit recorded as the "site 18" omission.
  installSessionSeam(pipeline);
  const batchResult = await provider.embedDocumentBatch(
    Array.from({ length: 3 }, () => `${SENTINELS.inputText}`),
  );

  // P-17 malformed pipeline output (failure 3, opening the breaker) — the
  // pipeline must RESOLVE something unusable rather than reject. A session-level
  // seam cannot produce this: `{}` from `session.run` rejects inside the bundled
  // path, which is exactly why the deleted `fired` array's `malformed_output`
  // claim was false. Swapping the pipeline itself is what reaches P-17.
  const realPipeline = (provider as unknown as { pipeline: unknown }).pipeline;
  (provider as unknown as { pipeline: unknown }).pipeline = async () => ({});
  const malformed = await provider.embedDocument(`${SENTINELS.inputText}`);

  // P-12 scalar breaker open and P-20 batch breaker open — both now return
  // before reaching `pipe`.
  const afterBreakerScalar = await provider.embedQuery('after breaker');
  // TWO items, not one. `embedDocumentBatch` short-circuits a single-item batch
  // to `embedDocument` at embedding.ts:861, before the batch breaker check at
  // :881 — so a one-item probe reaches P-12 and can never reach P-20.
  const afterBreakerBatch = await provider.embedDocumentBatch(['after breaker', 'second item']);
  (provider as unknown as { pipeline: unknown }).pipeline = realPipeline;

  // Provider B — a fresh breaker budget for the two remaining reachable sites.
  const providerB = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
  const warmB = await providerB.embedDocument('warmup text');
  const pipelineB = (providerB as unknown as { pipeline: unknown }).pipeline;

  // P-16 scalar inference rejection (failure 1).
  installSessionSeam(pipelineB);
  const scalarResults: Array<string> = [];
  scalarResults.push(await providerB.embedQuery(`${SENTINELS.inputText}`) === null ? 'null' : 'vector');

  // P-18 synchronous scalar failure (failure 2) — a pipeline that throws
  // SYNCHRONOUSLY rather than returning a rejected promise. This is the path
  // the Round-1 MF-14 outer `catch` exists to classify.
  (providerB as unknown as { pipeline: unknown }).pipeline = () => {
    throw new Error(`synchronous pipeline failure ${SENTINELS.errorMessage}`);
  };
  const syncFailure = await providerB.embedQuery(`${SENTINELS.inputText}`);

  // P-08 (warmup failure) IS reachable, and is covered by the dedicated
  // 'census-warmup-failure' child below. This comment previously claimed the
  // opposite as "established rather than assumed", and that claim was FALSE.
  //
  // What was actually established: `hf.pipeline = ...` throws, because a module
  // namespace exotic object is read-only; and sessions are not shared between
  // providers. Both true. What was WRONG was generalising from those two
  // negatives to "no injection point exists" — a conclusion neither probe
  // supports. `FeatureExtractionPipeline` is a separate export whose
  // `prototype._call` is writable and configurable, and patching it fails
  // warmup precisely, because the factory never calls `_call` and warmup does.
  //
  // The lesson is about the CLAIM, not the seam: "two probes failed" and
  // "unreachable" are different statements, and reporting the second from the
  // first cost three dispatches.

  // P-14 scalar preflight ownership failure. §6.4 step 1 compares the CURRENT
  // module objects against the ones bound to the guard; both are the same live
  // namespace, so a mismatch cannot arise naturally in-process. Rebinding the
  // guard to impostor objects creates one, and the next scalar call fails
  // closed before invoking any factory or pipe — which is the contract.
  const { getEmbeddingRealmGuard } = await import('../../src/write/embedding-process-guard.js');
  const guard = getEmbeddingRealmGuard();
  const impostorEnv: Record<string, unknown> = { logLevel: 30 };
  guard.bindLoggingOwnership({
    transformers: { env: impostorEnv, LogLevel: Object.freeze({ NONE: 50 }) },
    transformersEnv: impostorEnv,
    logLevelNone: 50,
    ort: { env: { logLevel: 'fatal' } },
    ortEnv: { logLevel: 'fatal' },
  });
  const ownershipFailed = await providerB.embedQuery(`${SENTINELS.inputText}`);

  return {
    mode: 'census',
    ok: warm !== null && warmB !== null,
    warmupProducedVector: warm !== null,
    clampProbeLength: Array.isArray(clampProbe) ? clampProbe.length : -1,
    timedOutReturnedNull: timedOut === null,
    malformedReturnedNull: malformed === null,
    afterBreakerScalarNull: afterBreakerScalar === null,
    afterBreakerBatchNull: Array.isArray(afterBreakerBatch) && afterBreakerBatch.every(v => v === null),
    syncFailureReturnedNull: syncFailure === null,
    scalarResults,
    batchAllNull: Array.isArray(batchResult) && batchResult.every(v => v === null),
    batchLength: Array.isArray(batchResult) ? batchResult.length : -1,
  };
}

// ─── Mode 4: device-chain exhaustion with a sentinel-bearing cache path ─────

/**
 * Exercises the construction-side diagnostic sites — cache configured, device
 * unavailable/next, all devices unavailable — with a cache path that CONTAINS a
 * secret sentinel, so the parent can prove the resolved path never reaches a
 * diagnostic payload (§7.2 site 2 requires `cacheDir` removed completely).
 *
 * Runs in its own child deliberately, and mutates NO environment variable.
 *
 * Two earlier attempts were both wrong, and the reasons are worth keeping:
 *   - setting `hf.env.cacheDir` before the first provider was silently
 *     defeated, because `bindLoggingOwnership` re-resolves `cacheDir` from
 *     XDG_CACHE_HOME and overwrote the sentinel; the provider then loaded
 *     normally and the scenario tested nothing;
 *   - assigning `process.env.XDG_CACHE_HOME` fixed that but violated CP-061's
 *     T-30 environment guard, which AST-scans every file under `tests/` for
 *     mutation of a protected key. That guard is correct and is not to be
 *     worked around.
 *
 * The mechanism that works without either: `bindLoggingOwnership` binds exactly
 * ONCE per realm (`if (guard.isLoggingOwnershipBound()) return;`). So a first
 * provider binds against the real staged cache and succeeds; poisoning
 * `hf.env.cacheDir` afterwards is then NOT overwritten, and a second provider
 * fails construction with the sentinel path in place.
 *
 * `allowRemoteModels = false` plus a nonexistent drive guarantees a fast,
 * deterministic, network-free failure rather than a 131 MB download attempt.
 */
async function runCensusFallback(): Promise<ChildResult> {
  const hf = await import('@huggingface/transformers');
  const env = hf.env as unknown as Record<string, unknown>;
  const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');

  // First provider binds logging ownership against the real staged cache.
  const bound = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
  const boundResult = await bound.embedDocument('binding warmup');

  // Ownership is now bound, so this assignment survives into the next
  // construction instead of being re-resolved over.
  env.cacheDir = SENTINELS.fakeCachePath;
  env.allowRemoteModels = false;

  // 'cuda' rather than 'cpu' deliberately. On win32 `getDeviceChain()` emits
  // P-01 (the retained-static CUDA notice) and returns a MULTI-device chain
  // ['webgpu','dml','cpu'], so each failing device also emits P-05
  // ("trying next") before the exhausted chain reaches P-06. A single-device
  // 'cpu' chain has no next device and can reach neither.
  const doomed = new NomicEmbeddingProvider('cuda');
  const result = await doomed.embedDocument(`${SENTINELS.inputText}`);

  const resolvedCacheDir = String(env.cacheDir ?? '');
  return {
    mode: 'census-fallback',
    ok: boundResult !== null && result === null,
    bindingWarmupProducedVector: boundResult !== null,
    returnedNull: result === null,
    // Confirms the sentinel really was in place while the failure diagnostics
    // fired — without this, an absent sentinel below would prove nothing.
    resolvedCacheDirCarriedSentinel: resolvedCacheDir.includes('SENTINEL-CACHE'),
  };
}

// ─── Mode 5: opt-in CPU heartbeat observation (§12.8, MF-11) ────────────────

/**
 * Records event-loop heartbeat gaps around REAL CPU construction, warmup and
 * inference (§12.8, §10.3's eighth active surface).
 *
 * This is OBSERVATION ONLY. §12.8 is explicit that it "demonstrates observed
 * scheduling only and cannot prove cancellation/timer guarantees", and §10.3
 * adds "no cancellation assertion". So this reports what it saw and asserts
 * nothing about what a timer WILL do — §16.1 criterion 27.
 *
 * Mechanism: a short interval samples wall-clock deltas. Native ORT work blocks
 * the JavaScript event loop, so a blocked interval shows up as a gap larger
 * than its period. Gaps are reported as bounded integers only — no content, no
 * absolute timestamps beyond durations.
 */
async function runHeartbeat(): Promise<ChildResult> {
  const period = 10;
  const gaps: number[] = [];
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    gaps.push(now - last);
    last = now;
  }, period);
  // Never hold the process open on the observer itself.
  (timer as unknown as { unref?: () => void }).unref?.();

  const phases: string[] = [];
  let dimensions = -1;
  try {
    const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');
    const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');

    // Construction + warmup happen inside the first public call.
    const warm = await provider.embedDocument('heartbeat warmup');
    if (warm !== null) { phases.push('construction', 'warmup'); dimensions = warm.length; }

    const inferred = await provider.embedQuery('heartbeat inference');
    if (inferred !== null) phases.push('inference');
  } finally {
    clearInterval(timer as unknown as ReturnType<typeof setInterval>);
  }

  const maxGap = gaps.length > 0 ? Math.max(...gaps) : 0;
  const overPeriod = gaps.filter(gap => gap > period * 4).length;

  return {
    mode: 'heartbeat',
    // The probe is meaningful only if real work actually ran.
    ok: phases.length === 3 && dimensions === 768,
    phasesCompleted: phases,
    dimensions,
    samplePeriodMs: period,
    sampleCount: gaps.length,
    // Reported, never bounded by an assertion: §12.8 forbids a timer guarantee.
    observedMaxGapMs: maxGap,
    observedGapsOverFourPeriods: overPeriod,
  };
}

// ─── Mode 5: logging-setup failure (P-03) ───────────────────────────────────

/**
 * Drives P-03 (`embedding_logging_setup_failed`), which fires from the catch
 * around the provider's Transformers-env configuration.
 *
 * Needs its OWN realm: `bindLoggingOwnership` binds once per realm, so the
 * failure has to happen before any successful bind. Poisoning `hf.env.cacheDir`
 * with a throwing setter is the injection point — `hf.env` is an ordinary
 * object whose properties are configurable, unlike the module namespace itself,
 * where assignment throws regardless of what its descriptor claims.
 *
 * The sentinel rides in the thrown error so the parent can prove the caught
 * object never reaches the payload: §7.2 P-03 permits the opaque operation ID
 * and nothing else.
 */
async function runCensusSetupFailure(): Promise<ChildResult> {
  const hf = await import('@huggingface/transformers');
  const env = hf.env as unknown as Record<string, unknown>;

  // Forbid remote fetches first: with `cacheDir` poisoned the resolver would
  // otherwise fall back to a default path and attempt a ~131 MB download.
  env.allowRemoteModels = false;

  let setterFired = false;
  Object.defineProperty(env, 'cacheDir', {
    configurable: true,
    get: () => undefined,
    set: () => {
      setterFired = true;
      throw new Error(`cacheDir setup failure ${SENTINELS.errorMessage}`);
    },
  });

  // AUDIT N-03 DEMONSTRATION. Capture this realm's diagnostic trace so the
  // parent can ASSERT that no factory attempt followed the setup failure,
  // rather than reasoning it from the preflight path.
  //
  // The factory itself is not directly countable: `hf.pipeline` is a module
  // namespace binding and assignment to it throws regardless of what its
  // descriptor reports. The trace is the same evidence the auditor used to
  // establish the defect - it observed `embedding_all_devices_unavailable`
  // after the setup failure, which only a factory attempt produces.
  //
  // The auditor also observed `embedding_pipeline_unavailable`, but that event
  // does NOT carry the same meaning: a correctly blocked preflight returns no
  // pipeline and the scalar path emits it legitimately. The parent oracle
  // therefore excludes it from its absence set, and that exclusion was
  // adjudicated correct; this comment previously ascribed factory-attempt
  // meaning to both events, which is false of the second.
  const { samsDebug } = await import('../../src/core/debug.js');
  const observedEvents: string[] = [];
  const originalWarn = samsDebug.warn;
  const originalInfo = samsDebug.info;
  samsDebug.warn = (component: string, event: string, payload?: Record<string, unknown>) => {
    observedEvents.push(event);
    originalWarn(component, event, payload);
  };
  samsDebug.info = (component: string, event: string, payload?: Record<string, unknown>) => {
    observedEvents.push(event);
    originalInfo(component, event, payload);
  };

  const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');
  const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
  const result = await provider.embedDocument(`${SENTINELS.inputText}`);

  samsDebug.warn = originalWarn;
  samsDebug.info = originalInfo;

  return {
    mode: 'census-setup-failure',
    observedEvents,
    // Non-vacuity: the poisoned setter must actually have been reached,
    // otherwise P-03 could not have fired and an absent sentinel proves nothing.
    ok: setterFired,
    setterFired,
    returnedNull: result === null,
  };
}

// ─── Mode 6: warmup failure (P-08) and synchronous-throw cleanup (MF-10) ────

/**
 * Drives P-08 (`embedding_warmup_failed`) and, in the same run, demonstrates
 * MF-10's remaining half — that a SYNCHRONOUS warmup throw no longer strands a
 * registered generation.
 *
 * My round-7 ledger called P-08 "established unreachable". That was FALSE, and
 * the error is worth stating precisely: I probed the module NAMESPACE binding
 * (`hf.pipeline = ...`, which genuinely throws on a module namespace exotic
 * object) and generalised from it to the whole package. The re-auditor probed
 * the exported pipeline CLASS instead. `FeatureExtractionPipeline.prototype._call`
 * is `writable: true, configurable: true` — verified again here before use.
 *
 * Why patching upfront is sound: the factory does not invoke `_call`; only the
 * warmup call does. So construction still succeeds normally and the seam fires
 * exactly at warmup, which is the site P-08 reports.
 *
 * The throw is SYNCHRONOUS deliberately. That is the path R-03's
 * `invokeObservable` fixed: before it, a synchronous warmup throw escaped
 * `observeSettlement` entirely and left the generation registered at
 * `registerGeneration` with no cleanup. The generation map is captured after
 * the failure so the parent can assert that remainder closed.
 */
async function runCensusWarmupFailure(): Promise<ChildResult> {
  const hf = await import('@huggingface/transformers');
  const pipelineClass = (hf as unknown as {
    FeatureExtractionPipeline?: { prototype: Record<string, unknown> };
  }).FeatureExtractionPipeline;
  if (pipelineClass === undefined) {
    return { mode: 'census-warmup-failure', ok: false, error: 'FeatureExtractionPipeline export missing' };
  }

  const original = pipelineClass.prototype._call;
  let seamFired = false;
  pipelineClass.prototype._call = function syntheticWarmupFailure(): never {
    seamFired = true;
    throw new Error(`synchronous warmup failure ${SENTINELS.errorMessage}`);
  };

  let result: unknown = 'not-run';
  let generations: unknown[] = [];
  try {
    const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');
    const { getEmbeddingRealmGuard } = await import('../../src/write/embedding-process-guard.js');
    const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
    result = await provider.embedDocument(`${SENTINELS.inputText}`);
    generations = getEmbeddingRealmGuard().describeGenerations() as unknown[];
  } finally {
    pipelineClass.prototype._call = original;
  }

  const warming = generations.filter(
    record => (record as { state?: string }).state === 'warming',
  );

  return {
    mode: 'census-warmup-failure',
    // Non-vacuity: the seam must actually have run, or an absent P-08 and an
    // empty generation map would both be meaningless.
    ok: seamFired && result === null,
    seamFired,
    returnedNull: result === null,
    // MF-10: no generation may be stranded in `warming` after a synchronous
    // warmup throw. Reported as a count so the parent asserts a number rather
    // than trusting a boolean the child computed about itself.
    warmingGenerationsRemaining: warming.length,
    totalGenerationsRemaining: generations.length,
  };
}

// ─── Mode 7: factory preflight ownership failure (P-04) ─────────────────────

/**
 * Drives P-04 — the FACTORY preflight ownership failure at `embedding.ts:337`.
 *
 * P-04, P-07 and P-14 share the event id `embedding_logging_ownership_failed`,
 * so coverage-by-event-id cannot distinguish them. They ARE separable by the
 * `generation` field: the factory and warmup preflights carry it, the scalar
 * preflight (P-14) does not. That field is therefore what this proves.
 *
 * Needs its own realm: `bindLoggingOwnership` binds once per realm, so the
 * impostor modules must be bound BEFORE any provider constructs. The census
 * child rebinds only after provider B is fully built, which is exactly why only
 * P-14 fired there.
 *
 * Sequence: bind impostors → construct → `embedDocument` → the provider's own
 * bind early-returns (already bound) → `openGeneration` creates the generation
 * → the factory preflight compares the REAL resident modules against the bound
 * impostors, mismatches, and emits P-04 with that generation.
 */
async function runCensusFactoryPreflight(): Promise<ChildResult> {
  const { getEmbeddingRealmGuard } = await import('../../src/write/embedding-process-guard.js');
  const guard = getEmbeddingRealmGuard();
  guard.configure();

  const impostorEnv: Record<string, unknown> = { logLevel: 30 };
  guard.bindLoggingOwnership({
    transformers: { env: impostorEnv, LogLevel: Object.freeze({ NONE: 50 }) },
    transformersEnv: impostorEnv,
    logLevelNone: 50,
    ort: { env: { logLevel: 'fatal' } },
    ortEnv: { logLevel: 'fatal' },
  });

  const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');
  const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
  const result = await provider.embedDocument(`${SENTINELS.inputText}`);

  return {
    mode: 'census-factory-preflight',
    // Non-vacuity: the binding must actually be in place, or the preflight
    // would pass and P-04 would never fire.
    ok: guard.isLoggingOwnershipBound() && result === null,
    ownershipBound: guard.isLoggingOwnershipBound(),
    returnedNull: result === null,
  };
}

// ─── Entrypoint ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const mode = process.env.SAMS_CHILD_MODE as ChildMode | undefined;
  try {
    // No cache override of any kind: every mode resolves the model cache from
    // the isolated XDG_CACHE_HOME the parent staged. See the header note.
    let result: ChildResult;
    if (mode === 'positive') result = await runPositive();
    else if (mode === 'guarded') result = await runGuarded();
    else if (mode === 'census') result = await runCensus();
    else if (mode === 'census-fallback') result = await runCensusFallback();
    else if (mode === 'census-setup-failure') result = await runCensusSetupFailure();
    else if (mode === 'census-warmup-failure') result = await runCensusWarmupFailure();
    else if (mode === 'census-factory-preflight') result = await runCensusFactoryPreflight();
    else if (mode === 'heartbeat') result = await runHeartbeat();
    else throw new Error(`unknown SAMS_CHILD_MODE: ${String(mode)}`);
    emit(result);
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    // Structural failure. Deliberately reports only the error's constructor
    // name — never its message, which could carry a sentinel and would make
    // the child itself a leak channel.
    emit({
      mode: (mode ?? 'positive') as ChildMode,
      ok: false,
      error: error instanceof Error ? error.constructor.name : 'unknown',
    });
    process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
