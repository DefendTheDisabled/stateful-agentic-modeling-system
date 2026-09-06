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
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import type { ExecutionProvider } from '../../src/embedding/broker/execution-profile.js';
import { createBrokerEmbeddingProviders } from '../../src/write/embedding.js';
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
/* 2 — composition is total                                                   */
/* ------------------------------------------------------------------------- */

describe('CP-063 Phase D — composeProductionBroker is total', () => {
  test('an untabled provider is REFUSED rather than thrown', () => {
    // The cast is the point: `parseExecutionProvider` keeps this value out of a real config,
    // so the only way to reach the refusal is to bypass the type. A composition that trusted
    // its input would throw here, inside plugin initialization.
    const result = composeProductionBroker({
      executionProvider: 'definitely-not-a-provider' as ExecutionProvider,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('untabled_provider');
  });

  test('CONFUSABLE POSITIVE — a tabled provider refuses for a DIFFERENT, later reason', () => {
    // Without this, the arm above is satisfied by a function that refuses everything.
    //
    // **The expected reason is pinned, and it is deterministic under this harness rather than
    // merely likely.** `tests/isolation/harness.ts` gives every run a fresh `XDG_CACHE_HOME`
    // (measured: `…/sams-test-runs/run-XXXXXX/xdg-cache`), so the 137 MB model closure is
    // never present and `closureDigest`'s `readFileSync` always fails. An earlier draft of
    // this arm branched on `result.ok` to be "environment-tolerant"; that made the interesting
    // half unreachable and the arm green without executing it — the exact defect class this
    // file's calibration arms exist to prevent. Pinning the reachable branch is stronger than
    // tolerating both.
    //
    // It also pins something that matters in production: this is the FIRST-RUN state on every
    // fresh installation, and the path that must fall back rather than fail.
    const result = composeProductionBroker({ executionProvider: 'cpu' });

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

/* ------------------------------------------------------------------------- */
/* 3 — the factory flag selects                                               */
/* ------------------------------------------------------------------------- */

describe('CP-063 §14.2 — the flag selects the broker or the rollback provider', () => {
  test('disabled returns null, which is what selects the in-process provider', () => {
    const pair = createBrokerEmbeddingProviders({
      embedding_broker_enabled: false,
      embedding_broker_execution_provider: 'webgpu',
    });

    expect(pair).toBeNull();
  });

  test('enabled but UNCOMPOSABLE also returns null — the first-run fallback', () => {
    // **This arm was written as `if (pair !== null) { …assert the pair… }` and was VACUOUS.**
    // Under this harness the composition always refuses (`model_artifacts_absent`, measured —
    // see the confusable-positive arm), so the body never ran: green, and evidence of
    // nothing. Recorded rather than quietly rewritten, because the reason it happened is
    // instructive — the conditional was added for "environment tolerance", and tolerating
    // both branches is how an assertion stops discriminating.
    //
    // What is asserted instead is the branch that is actually reachable, and it is the one
    // that matters most in production: a host that WANTS the broker but cannot compose one
    // yet — every fresh installation, before anything has downloaded the model — must fall
    // back rather than fail. `null` is what selects `InProcessEmbeddingProvider`, which then
    // downloads the closure so the NEXT session composes successfully.
    const pair = createBrokerEmbeddingProviders({
      embedding_broker_enabled: true,
      embedding_broker_execution_provider: 'cpu',
    });

    expect(pair).toBeNull();
  });

  test('the enabled and disabled paths reach null by DIFFERENT routes', () => {
    // Both arms above return null, so on their own they cannot show that the flag is read at
    // all — a factory that ignored its input and always returned null would pass both. The
    // discrimination is that only the disabled path short-circuits BEFORE composing, which is
    // observable in the source: the flag is checked first and returns without calling the
    // composer.
    //
    // A structural check rather than a behavioural one, and labelled as such. The behavioural
    // proof that an ENABLED, composable host yields two distinct façades needs a broker that
    // actually serves, and it belongs with the runtime census that constructs a provider
    // through the real factory against a fixture supervisor — not here, where the model
    // closure is absent by construction.
    const source = readFileSync(
      join(PACKAGE_ROOT, 'src', 'write', 'embedding.ts'), 'utf8');
    const flagAt = source.indexOf('if (!config.embedding_broker_enabled)');
    const composeAt = source.indexOf('composeProductionBroker({');

    // Each must be found, or the ordering comparison passes vacuously.
    expect(flagAt).toBeGreaterThan(0);
    expect(composeAt).toBeGreaterThan(flagAt);
    // …and the mapping really does hand back the composition's own two members, rather than
    // one provider twice.
    expect(source.includes('foreground: result.composition.providers.foreground')).toBe(true);
    expect(source.includes('background: result.composition.providers.background')).toBe(true);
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
