/**
 * Tests — CP-063 Phase D pass 2: the production composition, the factory flag, and the config.
 *
 * Authored: Partner-Opus 2026-09-05.
 *
 * Three properties, each with its own confusable negative:
 *
 *   1. **The restated profile facts match `worker.ts`.** The client reconstructs the worker's
 *      compared core from the filesystem; a divergence is refused by §4.4 rather than served
 *      wrongly, so it presents as *a broker that connects and serves nothing* — no bad vector,
 *      no obvious cause. `production.ts` says in its own docstring that these literals are
 *      pinned here rather than trusted, so this group is what makes that claim true.
 *   2. **Composition is total.** `composeProductionBroker` returns refusals and never throws,
 *      because it runs inside a synchronous plugin-initialization path where an exception is
 *      not "the broker is unavailable" but "SAMS did not start".
 *   3. **The config keys are validated by the BROKER's vocabulary.** The defect this guards is
 *      specific and easy to write: validating with a copy of `mergeEmbeddingDevice`, whose list
 *      has five members where the broker has two.
 *
 * Run:
 *   bun run test -- tests/integration/embedding-broker-production.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { composeProductionBroker, type BrokerCompositionRefusal } from '../../src/embedding/broker/production.js';
import {
  bindingForProvider,
  modelClosureFor,
  type ExecutionProvider,
} from '../../src/embedding/broker/execution-profile.js';
import {
  createEmbeddingProvider,
  InProcessEmbeddingProvider,
  UnavailableEmbeddingProvider,
  refusedEmbeddingProviderPair,
} from '../../src/write/embedding.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { resolveConfig } from '../../src/plugin/config.js';
import {
  FROZEN_TOAST_PAYLOADS,
  getEmbeddingAvailability,
  getSemanticUnavailableInfo,
  registerToastAdapter,
  resetEmbeddingHealthForTests,
} from '../../src/core/embedding-health.js';
import { embeddingRecoveryClass, type EmbeddingStartRefusalCause } from '../../src/types.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WORKER_SOURCE = readFileSync(
  join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts'), 'utf8');
const PRODUCTION_SOURCE = readFileSync(
  join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'production.ts'), 'utf8');

/* ------------------------------------------------------------------------- */
/* 1 — the restated profile facts                                             */
/* ------------------------------------------------------------------------- */

/** Extract a `const NAME = [...]` array literal's string members. */
function arrayLiteral(source: string, name: string): string[] | null {
  const match = new RegExp(`const ${name} = \\[([^\\]]*)\\]`, 'u').exec(source);
  if (match === null) return null;
  return [...match[1]!.matchAll(/'([^']*)'/gu)].map((m) => m[1]!);
}

/** Extract a `key: 'value'` or `const NAME = 'value'` string literal. */
function stringLiteral(source: string, pattern: RegExp): string | null {
  const match = pattern.exec(source);
  return match === null ? null : match[1]!;
}

describe('CP-063 Phase D — the client restates the worker profile facts exactly', () => {
  test('CALIBRATION — the extractors discriminate rather than answering the same for anything', () => {
    // Before any equality below is believed: an extractor that returned a constant, or null
    // for everything, would make every comparison in this group vacuous. Both directions.
    expect(arrayLiteral("const X = ['a', 'b'];", 'X')).toEqual(['a', 'b']);
    expect(arrayLiteral("const X = ['a'];", 'MISSING')).toBeNull();
    expect(stringLiteral("const Y = 'hello';", /const Y = '([^']*)'/u)).toBe('hello');
    expect(stringLiteral("const Y = 'hello';", /const NOPE = '([^']*)'/u)).toBeNull();
  });

  test('the tokenizer closure is identical in worker.ts and production.ts', () => {
    const fromWorker = arrayLiteral(WORKER_SOURCE, 'TOKENIZER_CLOSURE');
    const fromProduction = arrayLiteral(PRODUCTION_SOURCE, 'TOKENIZER_CLOSURE');

    // NON-VACUITY: a regex that matched nothing would make the comparison trivially true
    // against two nulls, which is the failure this pattern exists to avoid.
    expect(fromWorker).not.toBeNull();
    expect(fromProduction).not.toBeNull();
    // And it must be the real closure, not an empty match.
    expect(fromWorker!.length).toBeGreaterThan(0);

    expect(fromProduction).toEqual(fromWorker);
  });

  test('the prefixes, pooling and normalize are identical in worker.ts and production.ts', () => {
    // CP106 single-homes task prefixes rather than comparing two inline copies.
    for (const source of [WORKER_SOURCE, PRODUCTION_SOURCE]) {
      expect(source).toContain("from '../text-preparation.js'");
      expect(source).toMatch(/queryPrefix: QUERY_PREFIX/u);
      expect(source).toMatch(/documentPrefix: DOCUMENT_PREFIX/u);
    }
    // `worker.ts` writes these inline in its `buildComparedCore({...})` call; `production.ts`
    // hoists them to named constants. Two shapes, one contract.
    const pairs: ReadonlyArray<readonly [string, RegExp, RegExp]> = [
      ['pooling', /pooling: '([^']*)'/u, /const POOLING = '([^']*)'/u],
    ];

    for (const [field, workerPattern, productionPattern] of pairs) {
      const fromWorker = stringLiteral(WORKER_SOURCE, workerPattern);
      const fromProduction = stringLiteral(PRODUCTION_SOURCE, productionPattern);
      // Both asserted present before being compared, per field, so one missing literal cannot
      // hide behind another field's success.
      expect({ field, found: fromWorker !== null }).toEqual({ field, found: true });
      expect({ field, found: fromProduction !== null }).toEqual({ field, found: true });
      expect({ field, value: fromProduction }).toEqual({ field, value: fromWorker });
    }

    // `normalize` is a boolean, so it is checked as a presence rather than parsed as a string.
    expect(/normalize: true/u.test(WORKER_SOURCE)).toBe(true);
    expect(/const NORMALIZE = true/u.test(PRODUCTION_SOURCE)).toBe(true);
  });

  test('the model closure is NOT restated — both sides call modelClosureFor', () => {
    // The deliberate asymmetry: the model closure is per binding (B1), so a copy would be a
    // second thing to change. A restatement appearing here would be a regression, and the
    // positive half proves both files really do call the shared helper.
    expect(WORKER_SOURCE.includes('modelClosureFor(')).toBe(true);
    expect(PRODUCTION_SOURCE.includes('modelClosureFor(')).toBe(true);
    expect(PRODUCTION_SOURCE.includes('model_quantized.onnx')).toBe(false);
    expect(PRODUCTION_SOURCE.includes('model_fp16.onnx')).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* Fixture — a guaranteed-empty model cache, for the "first run" refusal      */
/* ------------------------------------------------------------------------- */

/**
 * Run `run` against a fixture-owned, guaranteed-**empty** model-cache root, passed in.
 *
 * ## Why the root is injected rather than imposed through the environment
 *
 * The composition resolves its model-cache root from `XDG_CACHE_HOME` when no caller supplies
 * one, and this suite's isolation harness gives the whole test PROCESS one value of that key
 * for its entire run. That is fine while this file runs alone, but
 * `embedding-broker-parity.test.ts` runs a real worker that downloads the model closure into
 * that SAME shared cache — after which every arm below expecting `model_artifacts_absent`
 * would find artifacts and get `ok: true` instead, for a reason entirely outside the code
 * under test rather than a property of it.
 *
 * An earlier revision of this fixture solved that by **assigning `process.env.XDG_CACHE_HOME`**
 * and restoring it afterward. It worked, and it was still wrong: `XDG_CACHE_HOME` is a
 * `PROTECTED_ENV_KEYS` member, and CP-061's `state-management-transition` arm — *"tests use DI
 * rather than mutating protected process.env values"* — scans every file under `tests/` and
 * failed on this one. That arm is not a formality about tidiness. A test process that rewrites
 * a protected key is one ordering accident away from a *sibling* test resolving a real user
 * path, and the guard exists because restoring a value in `finally` does not help anything
 * that read it in between.
 *
 * The repair is the injection point the guard exists to require: `ProductionBrokerOptions`
 * takes an optional `modelsRoot`, `createEmbeddingProvider` forwards one, and this fixture
 * hands each arm a root **it** owns. Production supplies neither and resolves as before.
 *
 * The directory is created directly under the OS temp root via `mkdtempSync`; it is never the
 * shared isolation root, the repository, or `.state\`. Removed by exact path.
 */
function withEmptyModelCache<T>(run: (modelsRoot: string) => T): T {
  const emptyCacheRoot = mkdtempSync(join(tmpdir(), 'sams-empty-model-cache-'));
  try {
    // The fixture's own precondition, asserted rather than assumed. An arm expecting
    // `model_artifacts_absent` is about the code only if the root really holds no closure.
    expect(readdirSync(emptyCacheRoot)).toEqual([]);
    return run(emptyCacheRoot);
  } finally {
    rmSync(emptyCacheRoot, { recursive: true, force: true });
  }
}

/**
 * The same shape, with the `cpu/q8` closure **present** — fabricated bytes under the exact
 * relative paths `reconstructExpectedProfile` digests.
 *
 * This exists for one arm, and it is the arm that makes every use of {@link withEmptyModelCache}
 * mean something: it is the only check here that can fail if `modelsRoot` were accepted and
 * then ignored. An injection that is threaded but unread leaves each empty-cache arm passing
 * or failing on the ambient cache's state — which is exactly the run-order dependence this
 * fixture pair replaced, and it would return silently.
 *
 * The bytes are fabricated on purpose. `closureDigest` hashes whatever it reads and never
 * parses an ONNX graph, so the property under test — *the composition reads the root it was
 * given* — is established without a 137 MB download. Nothing loads these files.
 */
function withFabricatedModelCache<T>(run: (modelsRoot: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'sams-fabricated-model-cache-'));
  try {
    const binding = bindingForProvider('cpu');
    // Non-vacuity: a null binding would make the closure list empty and the fabrication a
    // no-op that still "succeeded", leaving the arm below asserting nothing.
    expect(binding).not.toBeNull();
    const tokenizerClosure = arrayLiteral(PRODUCTION_SOURCE, 'TOKENIZER_CLOSURE');
    expect(tokenizerClosure).not.toBeNull();

    const artifactBase = join(root, ...EMBEDDING_MODEL_ID.split('/'));
    const closure = [...modelClosureFor(binding!), ...tokenizerClosure!];
    expect(closure.length).toBeGreaterThan(1);
    for (const relative of closure) {
      const absolute = join(artifactBase, ...relative.split('/'));
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, `fabricated ${relative}`, 'utf8');
    }
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------------- */
/* 2 — composition is total                                                   */
/* ------------------------------------------------------------------------- */

describe('CP-063 Phase D — composeProductionBroker is total', () => {
  test('an untabled provider is REFUSED rather than thrown', () => {
    // The cast is the point: `parseExecutionProvider` keeps this value out of a real config,
    // so the only way to reach the refusal is to bypass the type. A composition that trusted
    // its input would throw here, inside plugin initialization.
    const result = composeProductionBroker({
      executionProvider: 'definitely-not-a-provider' as ExecutionProvider,
      idleShutdownMs: 300_000,
    });

    expect(result.ok).toBe(false);
    expect(result).toHaveProperty('reason');
    if (!result.ok && 'reason' in result) expect(result.reason).toBe('untabled_provider');
  });

  test('CONFUSABLE POSITIVE — a tabled provider refuses for a DIFFERENT, later reason', () => {
    // Without this, the arm above is satisfied by a function that refuses everything.
    //
    // **The expected reason is pinned, and it is forced by construction rather than merely
    // likely.** An earlier revision of this arm relied on `tests/isolation/harness.ts` giving
    // the whole test PROCESS one fresh `XDG_CACHE_HOME` for its run, reasoning that the 137 MB
    // model closure would therefore never be present. That held only while this file ran
    // alone: `embedding-broker-parity.test.ts` runs a real worker that downloads the closure
    // into that SAME shared cache, and once it has, `closureDigest`'s `readFileSync` starts
    // succeeding here too — a pass/fail outcome that depended on run order rather than on the
    // code under test. `withEmptyModelCache` above removes that dependency by giving this arm
    // a cache root nothing has ever written to, injected as `modelsRoot`.
    //
    // A still-earlier draft of this arm branched on `result.ok` to be "environment-tolerant";
    // that made the interesting half unreachable and the arm green without executing it — the
    // exact defect class this file's calibration arms exist to prevent. Pinning the reachable
    // branch is stronger than tolerating both.
    //
    // It also pins something that matters in production: this is the FIRST-RUN state on every
    // fresh installation, and the path that must fall back rather than fail.
    withEmptyModelCache((modelsRoot) => {
      const result = composeProductionBroker({
        executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 300_000, modelsRoot,
      });

      expect(result.ok).toBe(false);
      expect(result).toHaveProperty('reason');
      if (!result.ok && 'reason' in result) {
        // The discrimination: `cpu` got PAST the provider gate and failed later. Same function,
        // same call shape, different reason — which is what makes the arm above about the
        // provider rather than about refusal in general.
        expect(result.reason).not.toBe('untabled_provider');
        expect(result.reason).toBe('model_artifacts_absent');
      }
    });
  });

  test('CALIBRATION — the injected root is READ, not merely accepted', () => {
    // **Without this pair, every `withEmptyModelCache` arm in this file is satisfied by a
    // composition that ignores `modelsRoot` and resolves `XDG_CACHE_HOME` as before** — they
    // would pass whenever the ambient cache happened to be empty and fail whenever the parity
    // suite had populated it, which is precisely the run-order dependence the injection
    // replaced. That regression would be invisible: no arm here would name it, and a green run
    // would look identical.
    //
    // One variable separates the halves: the CONTENT of the injected root. Nothing about the
    // process environment changes between them, so an implementation reading the environment
    // must answer the same for both.
    const absent = withEmptyModelCache((modelsRoot) => composeProductionBroker({
      executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 300_000, modelsRoot,
    }));
    const present = withFabricatedModelCache((modelsRoot) => composeProductionBroker({
      executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 300_000, modelsRoot,
    }));

    expect(absent.ok).toBe(false);
    expect(absent).toHaveProperty('reason');
    if (!absent.ok && 'reason' in absent) expect(absent.reason).toBe('model_artifacts_absent');

    // The composition got past the digest — so it read the fabricated closure, at the path it
    // was handed. It composes a client but opens nothing: `connect` is called on request, and
    // the client's constructor starts no timer and touches no filesystem.
    //
    // Written as a value comparison rather than `expect(present.ok).toBe(true)` so a failure
    // names the refusal that actually occurred instead of reporting `false`.
    expect(present.ok ? 'composed' : 'reason' in present ? present.reason
      : 'conflict' in present ? present.conflict : present.startupDetail.cause).toBe('composed');
  });
});

/* ------------------------------------------------------------------------- */
/* 3 — the factory flag selects                                               */
/* ------------------------------------------------------------------------- */

describe('CP-063 §14.2 — the flag selects the broker or the rollback provider', () => {
  const SELECTION = {
    embedding_mode: 'cpu_only',
    embedding_device: 'cpu',
    embedding_broker_execution_provider: 'cpu',
    // Required by the selection type since the seventh flag landed. These arms assert which
    // PROVIDER the flag selects, and neither branch reaches a supervisor: the disabled branch
    // composes no broker, and the enabled branch refuses at `model_artifacts_absent` before
    // any `AutoStartConfig` is used. The window's own arms are in the argv and config suites.
    embedding_broker_idle_shutdown_ms: 300_000,
  } as const;

  test('DISABLED is the only route to the local model — §14.2 rollback is a config act', () => {
    const pair = createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: false });

    expect(pair.foreground).toBeInstanceOf(InProcessEmbeddingProvider);
    expect(pair.foreground).toBe(pair.background);
  });

  test('ENABLED but uncomposable DEGRADES — DD-09, no automatic fallback', () => {
    // Forced, not merely likely — see `withEmptyModelCache` and the confusable-positive arm
    // above for why relying on this process's ambient `XDG_CACHE_HOME` is not enough once
    // `embedding-broker-parity.test.ts` has populated the shared cache.
    //
    // **An earlier draft of this arm was `if (pair !== null) { …assert… }` and was VACUOUS** —
    // the body never ran because the refusal made `pair` null on every run. It is recorded
    // rather than quietly rewritten, because the cause is instructive: the conditional was
    // added for "environment tolerance", and tolerating both branches is precisely how an
    // assertion stops discriminating.
    const pair = withEmptyModelCache((modelsRoot) =>
      createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: true }, { modelsRoot }));

    expect(pair.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
    // The load-bearing negative: an automatic fallback would put ORT in a host that asked not
    // to have it, reversing the operator's decision by circumstance rather than by choice.
    expect(pair.foreground).not.toBeInstanceOf(InProcessEmbeddingProvider);
    expect(pair.foreground).toBe(pair.background);
  });

  test('a real composition refusal enters the permanent, agent-visible host reason', async () => {
    resetEmbeddingHealthForTests();
    try {
      const pair = withEmptyModelCache((modelsRoot) =>
        createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: true }, { modelsRoot }));
      expect(pair.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
      // CP-093 §3.1 admits Linux CPU; missing artifacts are therefore the real
      // structural cause on both supported hosts, before any native qualification.
      const expectedCause = ['win32', 'linux'].includes(process.platform) ? 'model_artifacts_absent' : 'unsupported_platform';
      expect(pair.foreground.startRefusal).toEqual({ reason: 'broker_cannot_start', cause: expectedCause });
      expect(getEmbeddingAvailability()).toEqual({ available: true });

      expect(await pair.foreground.embedQuery('force the refused provider path')).toBeNull();

      const condition = getEmbeddingAvailability();
      expect(condition.available).toBe(false);
      if (condition.available) throw new Error('composition refusal was not made visible');
      expect(condition.reason).toBe('broker_cannot_start');
      expect(getSemanticUnavailableInfo()).toEqual({
        reason: 'broker_cannot_start',
        scope: 'local_project',
      });

      // Neither "replace the process" nor "when the service returns": an operator change.
      const recovery = embeddingRecoveryClass(condition.reason);
      expect(recovery).toBe('operator_change');
    } finally {
      resetEmbeddingHealthForTests();
    }
  });

  test('CP-stm-092 P7: an untabled provider setting is refused as broker_cannot_start, never substituted', () => {
    const pair = withEmptyModelCache((modelsRoot) => createEmbeddingProvider({
      ...SELECTION,
      embedding_broker_enabled: true,
      // Not a member of the two-valued vocabulary, so it has no tabled binding.
      embedding_broker_execution_provider: 'cuda' as unknown as typeof SELECTION.embedding_broker_execution_provider,
    }, { modelsRoot }));
    expect(pair.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
    expect(pair.foreground).not.toBeInstanceOf(InProcessEmbeddingProvider);
    expect(pair.foreground.startRefusal).toEqual({
      reason: 'broker_cannot_start',
      cause: ['win32', 'linux'].includes(process.platform) ? 'untabled_provider' : 'unsupported_platform',
    });
  });

  test.skipIf(process.platform !== 'linux')('CP-093: known WebGPU pin refuses locally before profile/realm lookup; untabled values stay distinct', async () => {
    resetEmbeddingHealthForTests();
    const toasts: unknown[] = [];
    registerToastAdapter(payload => { toasts.push(payload); });
    try {
      withEmptyModelCache(modelsRoot => {
        // Even with no artifacts, known WebGPU must take the policy refusal,
        // whereas CPU reaches model qualification and an unknown value the vocabulary check.
        expect(composeProductionBroker({ executionProvider: 'webgpu', idleShutdownMs: 300_000, realmShared: true, modelsRoot }))
          .toEqual({ ok: false, reason: 'gpu_unsupported_platform' });
        expect(composeProductionBroker({ executionProvider: 'cuda' as ExecutionProvider, idleShutdownMs: 300_000, modelsRoot }))
          .toEqual({ ok: false, reason: 'untabled_provider' });
        expect(composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 300_000, modelsRoot }))
          .toEqual({ ok: false, reason: 'model_artifacts_absent' });
      });
      const pair = withEmptyModelCache(modelsRoot => createEmbeddingProvider({
        ...SELECTION, embedding_mode: 'gpu', embedding_broker_enabled: true, embedding_broker_execution_provider: 'webgpu',
      }, { modelsRoot }));
      expect(pair.foreground.startRefusal).toBeUndefined();
      expect(pair.foreground.platformUnavailable).toBe('nomic has no GPU build on this platform');
      expect(await pair.foreground.embedQuery('local refused project')).toBeNull();
      // CP-121's base placeholder carries the local platform fact, but does not enter a realm outage
      // or notify another project. No model/inference is started by this arm.
      expect(getEmbeddingAvailability()).toEqual({ available: true });
      expect(getSemanticUnavailableInfo()).toBeUndefined();
      expect(toasts).toEqual([]);
    } finally { resetEmbeddingHealthForTests(); }
  });

  test('the two configs reach DIFFERENT providers — the flag is genuinely read', () => {
    // Without this pair, both arms above are satisfied by a factory that ignored its input.
    // `enabled` needs the same forced-empty cache as the arms above; `disabled` never reaches
    // `composeProductionBroker` and needs no isolation.
    const disabled = createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: false });
    const enabled = withEmptyModelCache((modelsRoot) =>
      createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: true }, { modelsRoot }));

    expect(disabled.foreground).toBeInstanceOf(InProcessEmbeddingProvider);
    expect(enabled.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
  });
});

/* ------------------------------------------------------------------------- */
/* 3a — CP-stm-092 P7 (G7): every refusal row through the factory's branch      */
/* ------------------------------------------------------------------------- */

describe('CP-stm-092 P7 — every broker composition refusal is broker_cannot_start / operator_change', () => {
  const CAUSES = [
    'unsupported_platform',
    'unsupported_architecture',
    'untabled_provider',
    'model_artifacts_absent',
    'dependency_manifest_unreadable',
  ] as const satisfies readonly EmbeddingStartRefusalCause[];

  for (const cause of CAUSES) {
    test(`${cause}: typed cause at construction, one operator_change toast on entry, no in-process provider`, async () => {
      resetEmbeddingHealthForTests();
      const toasts: unknown[] = [];
      registerToastAdapter((payload) => { toasts.push(payload); });
      try {
        const pair = refusedEmbeddingProviderPair(cause);
        expect(pair.foreground).toBe(pair.background);
        expect(pair.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
        expect(pair.foreground).not.toBeInstanceOf(InProcessEmbeddingProvider);
        expect(pair.foreground.startRefusal).toEqual({ reason: 'broker_cannot_start', cause });
        // Known before the first embed; the realm condition itself is entered by the first failure.
        expect(getEmbeddingAvailability()).toEqual({ available: true });
        expect(toasts).toEqual([]);

        expect(await pair.foreground.embedQuery('a')).toBeNull();
        expect(await pair.background.embedDocumentBatch!(['b', 'c'])).toEqual([null, null]);
        const condition = getEmbeddingAvailability();
        expect(condition.available === false && condition.reason).toBe('broker_cannot_start');
        expect(embeddingRecoveryClass('broker_cannot_start')).toBe('operator_change');
        // One toast for the episode, by identity, and it is the operator_change payload.
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toBe(FROZEN_TOAST_PAYLOADS['entered:operator_change']);
      } finally {
        resetEmbeddingHealthForTests();
      }
    });
  }

  test('the cause vocabulary is the composition refusal vocabulary (alias, not a copy)', () => {
    // A compile-time equality: each direction must be assignable.
    const asCause: EmbeddingStartRefusalCause = 'model_artifacts_absent' as BrokerCompositionRefusal;
    const asRefusal: BrokerCompositionRefusal = 'unsupported_platform' as EmbeddingStartRefusalCause;
    expect([asCause, asRefusal]).toEqual(['model_artifacts_absent', 'unsupported_platform']);
  });
});

/* ------------------------------------------------------------------------- */
/* 3b — the degraded provider's event contract                                */
/* ------------------------------------------------------------------------- */

describe('CP-063 DD-09 — the degraded provider makes the condition VISIBLE', () => {
  /**
   * Driven on an INJECTED seam rather than through the factory, deliberately.
   *
   * CP-062's realm condition is process-global and `enterUnavailable` carries a repeat guard,
   * so an assertion against the live realm would depend on what every other test in the run
   * had already entered — order-dependent, and vacuous whenever some earlier condition was
   * still live. Owning the seam makes the per-call event count exact.
   */
  function collect(): { seam: AvailabilitySeam; seen: AvailabilityUpdate[] } {
    const seam = new AvailabilitySeam();
    const seen: AvailabilityUpdate[] = [];
    seam.subscribe((u) => { seen.push(u); });
    return { seam, seen };
  }

  test('exactly ONE typed event per caller-visible failed call (§9.1 item 20)', async () => {
    const { seam, seen } = collect();
    const provider = new UnavailableEmbeddingProvider(seam);

    expect(await provider.embedQuery('a')).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.reason).toBe('unreachable');

    expect(await provider.embedDocument('b')).toBeNull();
    expect(seen).toHaveLength(2);

    // A batch is ONE caller-visible call, so it emits ONE event — not one per item. This is
    // the same rule the real façade follows for its >128 partition path.
    expect(await provider.embedDocumentBatch(['c', 'd', 'e'])).toEqual([null, null, null]);
    expect(seen).toHaveLength(3);
  });

  test('the EMPTY batch emits nothing — it wrote no request and failed nothing', async () => {
    const { seam, seen } = collect();
    const provider = new UnavailableEmbeddingProvider(seam);

    expect(await provider.embedDocumentBatch([])).toEqual([]);
    // The confusable negative for the arm above: if this emitted, "one event per call" would
    // be reporting the broker unavailable on a call that succeeded vacuously.
    expect(seen).toHaveLength(0);

    // …and the same provider still emits for a NON-empty batch, so the silence above is about
    // emptiness rather than a provider that never emits at all.
    await provider.embedDocumentBatch(['x']);
    expect(seen).toHaveLength(1);
  });

  test('CP-108 C1a: an unavailable provider reports no served model or width, without loading one', () => {
    const { seam } = collect();
    const provider = new UnavailableEmbeddingProvider(seam);

    // No vector is ever returned, so no buffer is sized from a produced vector here. Advertising
    // nomic would falsely assign this unavailable provider to a space after CP-108 adds another.
    expect(provider.dimensions).toBe(0);
    expect(provider.modelId).toBe('unavailable');
  });
});

/* ------------------------------------------------------------------------- */
/* 4 — the config keys, and the validator that is NOT the device validator     */
/* ------------------------------------------------------------------------- */

/** Resolve config against an isolated global + project pair, touching no ambient env. */
function resolveIsolated(projectOverrides: Record<string, unknown> | null, platform = 'win32'): ReturnType<typeof resolveConfig> {
  const root = createIsolatedTestDir('broker-config-');
  const configHome = join(root, 'config');
  const projectPath = join(root, 'project');
  mkdirSync(join(configHome, 'opencode'), { recursive: true });
  mkdirSync(projectPath, { recursive: true });
  if (projectOverrides !== null) {
    // CPU-only is now a computer-layer setting, not a project override.
    writeFileSync(join(configHome, 'opencode', 'sams.json'), JSON.stringify(projectOverrides), 'utf-8');
  }
  return resolveConfig(projectPath, { XDG_CONFIG_HOME: configHome } as NodeJS.ProcessEnv, platform);
}

describe('CP-063 Phase D — the broker config keys', () => {
  test('the defaults are broker-on at webgpu', () => {
    const config = resolveIsolated(null);

    expect(config.embedding_broker_enabled).toBe(true);
    expect(config.embedding_broker_execution_provider).toBe('webgpu');
  });

  test('a tabled provider is accepted, and the flag is honoured', () => {
    const config = resolveIsolated({
      embedding_broker_enabled: false,
      embedding_broker_execution_provider: 'cpu',
    });

    expect(config.embedding_broker_enabled).toBe(false);
    expect(config.embedding_broker_execution_provider).toBe('cpu');
  });

  test('THE DISCRIMINATING ARM — "dml" is a valid device and an INVALID broker provider', () => {
    // This is the arm that catches the defect the merger was written to avoid. `dml` is a
    // member of VALID_EMBEDDING_DEVICES, so a validator copied from `mergeEmbeddingDevice`
    // would ACCEPT it — producing a typed `ExecutionProvider` holding a value no branch
    // matches, and a client whose declared compared core no peer can ever satisfy.
    //
    // It must fall back to the default instead.
    const config = resolveIsolated({ embedding_broker_execution_provider: 'dml' });

    expect(config.embedding_broker_execution_provider).toBe('webgpu');
  });

  test('a typo is rejected too, and a non-string cannot slip through', () => {
    expect(resolveIsolated({ embedding_broker_execution_provider: 'webgpu2' })
      .embedding_broker_execution_provider).toBe('webgpu');
    expect(resolveIsolated({ embedding_broker_execution_provider: 'CPU' })
      .embedding_broker_execution_provider).toBe('webgpu');
    expect(resolveIsolated({ embedding_broker_execution_provider: 7 })
      .embedding_broker_execution_provider).toBe('webgpu');
    // …and the confusable positive on the same path, so the three rejections above are not
    // just a merger that ignores its override entirely.
    expect(resolveIsolated({ embedding_broker_execution_provider: 'cpu' })
      .embedding_broker_execution_provider).toBe('cpu');
  });

  test('the new keys did not join the frozen CONFIG_PROJECT_META_KEYS list', () => {
    // CP-050 froze that list at twenty historical keys and a test pins the count. A new field
    // must be reachable from sams.json and the effective-config snapshot WITHOUT joining it.
    const source = readFileSync(join(PACKAGE_ROOT, 'src', 'plugin', 'config.ts'), 'utf8');
    const listMatch = /CONFIG_PROJECT_META_KEYS: readonly string\[\] = \[([^\]]*)\]/u.exec(source);

    expect(listMatch).not.toBeNull();
    expect(listMatch![1]).not.toContain('embedding_broker_enabled');
    expect(listMatch![1]).not.toContain('embedding_broker_execution_provider');
    // Non-vacuity: the slice really is the list, so the absences above mean something.
    expect(listMatch![1]).toContain('embedding_device');
  });
});
