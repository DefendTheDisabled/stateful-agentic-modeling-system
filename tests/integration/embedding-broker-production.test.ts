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
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { resolveModelsRoot } from '../../src/embedding/broker/constants.js';
import type { ExecutionProvider } from '../../src/embedding/broker/execution-profile.js';
import {
  createEmbeddingProvider,
  InProcessEmbeddingProvider,
  UnavailableEmbeddingProvider,
} from '../../src/write/embedding.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { resolveConfig } from '../../src/plugin/config.js';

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
    // `worker.ts` writes these inline in its `buildComparedCore({...})` call; `production.ts`
    // hoists them to named constants. Two shapes, one contract.
    const pairs: ReadonlyArray<readonly [string, RegExp, RegExp]> = [
      ['queryPrefix', /queryPrefix: '([^']*)'/u, /const QUERY_PREFIX = '([^']*)'/u],
      ['documentPrefix', /documentPrefix: '([^']*)'/u, /const DOCUMENT_PREFIX = '([^']*)'/u],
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
 * Force `resolveModelsRoot()` to resolve under a fixture-owned, guaranteed-empty directory for
 * the duration of `run`.
 *
 * `resolveModelsRoot()` (`constants.ts`) reads `XDG_CACHE_HOME` fresh on every call, and this
 * suite's isolation harness gives the whole test PROCESS one `XDG_CACHE_HOME` for its entire
 * run. That is fine while this file runs alone, but `embedding-broker-parity.test.ts` runs a
 * real worker that downloads the model closure into that SAME shared cache — after which every
 * arm below expecting `model_artifacts_absent` would find artifacts and get `ok: true`
 * instead, for a reason entirely outside the code under test rather than a property of it.
 * Pointing `XDG_CACHE_HOME` at a directory this fixture owns and empties makes the refusal a
 * consequence of construction rather than of run order.
 *
 * Restores `XDG_CACHE_HOME` to its exact prior value afterward — including the "was unset"
 * case, via `delete` rather than assigning `undefined` or `""` — and removes the fixture
 * directory. The directory is created directly under the OS temp root via `mkdtempSync`; it is
 * never the shared isolation root, the repository, or `.state\`.
 */
function withEmptyModelCache<T>(run: () => T): T {
  const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
  const emptyCacheRoot = mkdtempSync(join(tmpdir(), 'sams-empty-model-cache-'));
  process.env.XDG_CACHE_HOME = emptyCacheRoot;
  try {
    // Prove the redirection actually took effect before trusting anything downstream of it —
    // an arm that silently kept reading the shared cache would pass for the wrong reason,
    // precisely the defect class this file's own calibration arms exist to prevent.
    expect(resolveModelsRoot().startsWith(emptyCacheRoot)).toBe(true);
    return run();
  } finally {
    if (previousXdgCacheHome === undefined) {
      delete process.env.XDG_CACHE_HOME;
    } else {
      process.env.XDG_CACHE_HOME = previousXdgCacheHome;
    }
    rmSync(emptyCacheRoot, { recursive: true, force: true });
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
    if (!result.ok) expect(result.reason).toBe('untabled_provider');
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
    // code under test. `withEmptyModelCache` below removes that dependency by giving this arm
    // a cache root nothing has ever written to.
    //
    // A still-earlier draft of this arm branched on `result.ok` to be "environment-tolerant";
    // that made the interesting half unreachable and the arm green without executing it — the
    // exact defect class this file's calibration arms exist to prevent. Pinning the reachable
    // branch is stronger than tolerating both.
    //
    // It also pins something that matters in production: this is the FIRST-RUN state on every
    // fresh installation, and the path that must fall back rather than fail.
    withEmptyModelCache(() => {
      const result = composeProductionBroker({ executionProvider: 'cpu', idleShutdownMs: 300_000 });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        // The discrimination: `cpu` got PAST the provider gate and failed later. Same function,
        // same call shape, different reason — which is what makes the arm above about the
        // provider rather than about refusal in general.
        expect(result.reason).not.toBe('untabled_provider');
        expect(result.reason).toBe('model_artifacts_absent');
      }
    });
  });
});

/* ------------------------------------------------------------------------- */
/* 3 — the factory flag selects                                               */
/* ------------------------------------------------------------------------- */

describe('CP-063 §14.2 — the flag selects the broker or the rollback provider', () => {
  const SELECTION = {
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
    const pair = withEmptyModelCache(() =>
      createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: true }));

    expect(pair.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
    // The load-bearing negative: an automatic fallback would put ORT in a host that asked not
    // to have it, reversing the operator's decision by circumstance rather than by choice.
    expect(pair.foreground).not.toBeInstanceOf(InProcessEmbeddingProvider);
    expect(pair.foreground).toBe(pair.background);
  });

  test('the two configs reach DIFFERENT providers — the flag is genuinely read', () => {
    // Without this pair, both arms above are satisfied by a factory that ignored its input.
    // `enabled` needs the same forced-empty cache as the arms above; `disabled` never reaches
    // `composeProductionBroker` and needs no isolation.
    const disabled = createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: false });
    const enabled = withEmptyModelCache(() =>
      createEmbeddingProvider({ ...SELECTION, embedding_broker_enabled: true }));

    expect(disabled.foreground).toBeInstanceOf(InProcessEmbeddingProvider);
    expect(enabled.foreground).toBeInstanceOf(UnavailableEmbeddingProvider);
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

  test('it answers dimensions/modelId without a model, as the façade does', () => {
    const { seam } = collect();
    const provider = new UnavailableEmbeddingProvider(seam);

    // Callers read these synchronously before any embedding; a degraded provider that answered
    // 0 or threw would break call sites that size buffers from it.
    expect(provider.dimensions).toBeGreaterThan(0);
    expect(provider.modelId.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------------- */
/* 4 — the config keys, and the validator that is NOT the device validator     */
/* ------------------------------------------------------------------------- */

/** Resolve config against an isolated global + project pair, touching no ambient env. */
function resolveIsolated(projectOverrides: Record<string, unknown> | null): ReturnType<typeof resolveConfig> {
  const root = createIsolatedTestDir('broker-config-');
  const configHome = join(root, 'config');
  const projectPath = join(root, 'project');
  mkdirSync(join(configHome, 'opencode'), { recursive: true });
  mkdirSync(projectPath, { recursive: true });
  if (projectOverrides !== null) {
    writeFileSync(join(projectPath, 'sams.json'), JSON.stringify(projectOverrides), 'utf-8');
  }
  return resolveConfig(projectPath, { XDG_CONFIG_HOME: configHome } as NodeJS.ProcessEnv);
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
