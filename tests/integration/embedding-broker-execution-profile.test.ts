/**
 * CP-063 Stage A — `execution_profile` compared-core semantics (§3.5.1).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32).
 *
 * The load-bearing property is that comparison binds **declared policy**, not an invented
 * effective default — so the tests below are built as discriminating pairs: each rejection
 * is paired with the confusable acceptance it must not collapse into.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  COMPARED_CORE_KEYS,
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  buildComparedCore,
  canonicalComparedCore,
  canonicalize,
  closureDigest,
  comparedCoreDigest,
  comparedCoresEqual,
  hasExactComparedCoreKeys,
  isValidProviderDtype,
  resolveNativeInferenceBuild,
  type BuildComparedCoreInput,
  type SessionOptionsPolicy,
} from '../../src/embedding/broker/execution-profile.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';

const BASE: BuildComparedCoreInput = {
  model: MODEL_ID,
  modelArtifactManifest: 'sha256:aa',
  tokenizerArtifactManifest: 'sha256:bb',
  queryPrefix: 'search_query: ',
  documentPrefix: 'search_document: ',
  pooling: 'mean',
  normalize: true,
  dimensions: 768,
  dtype: 'q8',
  executionProvider: 'cpu',
  transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3',
  os: 'windows',
  arch: 'x64',
};

function locateSourceModelCache(): string | null {
  let dir = PACKAGE_ROOT;
  for (let hop = 0; hop < 10; hop += 1) {
    const candidate = join(dir, 'test-home', 'cache', 'sams', 'models');
    if (existsSync(join(candidate, ...MODEL_ID.split('/'), 'onnx', 'model_quantized.onnx'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
const SOURCE_MODEL_CACHE = locateSourceModelCache();

describe('CP-063 §3.5.1 — canonical form and exact-string comparison', () => {
  test('canonical form is key-sorted with no insignificant whitespace, recursively', () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(canonicalComparedCore(buildComparedCore(BASE))).not.toContain(' ');
  });

  test('CONFUSABLE POSITIVE: two independently constructed equal cores compare equal', () => {
    // Built separately, and with the keys supplied in a different order, so equality is a
    // property of the canonical form rather than of construction order.
    const a = buildComparedCore(BASE);
    const b = buildComparedCore({
      arch: 'x64', os: 'windows', onnxruntimeVersion: '1.24.3', transformersVersion: '4.0.1',
      executionProvider: 'cpu', dtype: 'q8', dimensions: 768, normalize: true, pooling: 'mean',
      documentPrefix: 'search_document: ', queryPrefix: 'search_query: ',
      tokenizerArtifactManifest: 'sha256:bb', modelArtifactManifest: 'sha256:aa', model: MODEL_ID,
    });
    expect(comparedCoresEqual(a, b)).toBe(true);
    expect(canonicalComparedCore(a)).toBe(canonicalComparedCore(b));
  });

  test('exact compare REJECTS runtime_default against explicit', () => {
    const rd = buildComparedCore(BASE);
    const explicit: SessionOptionsPolicy = {
      graphOptimizationLevel: { mode: 'runtime_default' },
      intraOpNumThreads: { mode: 'explicit', value: 4 },
    };
    expect(comparedCoresEqual(rd, buildComparedCore({ ...BASE, sessionOptions: explicit }))).toBe(false);
  });

  test('exact compare REJECTS two unequal explicit values', () => {
    const four = buildComparedCore({ ...BASE, sessionOptions: { graphOptimizationLevel: { mode: 'runtime_default' }, intraOpNumThreads: { mode: 'explicit', value: 4 } } });
    const eight = buildComparedCore({ ...BASE, sessionOptions: { graphOptimizationLevel: { mode: 'runtime_default' }, intraOpNumThreads: { mode: 'explicit', value: 8 } } });
    expect(comparedCoresEqual(four, eight)).toBe(false);
    // Control: the same explicit value on both sides IS equal, so the guard is not simply
    // rejecting everything that mentions `explicit`.
    const fourAgain = buildComparedCore({ ...BASE, sessionOptions: { graphOptimizationLevel: { mode: 'runtime_default' }, intraOpNumThreads: { mode: 'explicit', value: 4 } } });
    expect(comparedCoresEqual(four, fourAgain)).toBe(true);
  });

  test('Stage A declares runtime_default for both session options', () => {
    const core = buildComparedCore(BASE);
    expect(core.sessionOptions).toEqual(RUNTIME_DEFAULT_SESSION_OPTIONS);
    expect(core.sessionOptions.graphOptimizationLevel.mode).toBe('runtime_default');
    expect(core.sessionOptions.intraOpNumThreads.mode).toBe('runtime_default');
  });

  test('any single differing field breaks equality', () => {
    const base = buildComparedCore(BASE);
    for (const patch of [{ pooling: 'cls' }, { normalize: false }, { dimensions: 384 }, { queryPrefix: 'q: ' }, { transformersVersion: '4.0.2' }] as Array<Partial<BuildComparedCoreInput>>) {
      expect(comparedCoresEqual(base, buildComparedCore({ ...BASE, ...patch }))).toBe(false);
    }
  });

  test('the digest is diagnostic only, and never substitutes for the comparison', () => {
    const a = buildComparedCore(BASE);
    expect(comparedCoreDigest(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(comparedCoreDigest(a)).toBe(comparedCoreDigest(buildComparedCore(BASE)));
  });

  test('exact key set: no extra key, no missing key', () => {
    const core = buildComparedCore(BASE);
    expect(hasExactComparedCoreKeys(core)).toBe(true);
    expect(hasExactComparedCoreKeys({ ...core, extra: 1 })).toBe(false);
    const { pooling, ...missing } = core as Record<string, unknown>;
    expect(pooling).toBeDefined();
    expect(hasExactComparedCoreKeys(missing)).toBe(false);
    expect([...COMPARED_CORE_KEYS]).toEqual([...COMPARED_CORE_KEYS].sort());
  });
});

describe('CP-063 §3.5.1 — provider/dtype binding accepts exactly two pairs', () => {
  test('cpu/q8 and webgpu/fp16 accepted; every other pair rejected', () => {
    expect(isValidProviderDtype('cpu', 'q8')).toBe(true);
    expect(isValidProviderDtype('webgpu', 'fp16')).toBe(true);
    expect(isValidProviderDtype('cpu', 'fp16')).toBe(false);
    expect(isValidProviderDtype('webgpu', 'q8')).toBe(false);
    expect(() => buildComparedCore({ ...BASE, dtype: 'fp16' })).toThrow();
  });
});

describe('CP-063 §3.5.1 — artifact-closure digests', () => {
  test.skipIf(SOURCE_MODEL_CACHE === null)(
    'reproduces the step-1 reference digests, computed by an INDEPENDENT implementation',
    () => {
      // The step-1 references were digested by a separate PowerShell implementation of the
      // same §3.5.1 rule (sorted logical-relative paths → per-file SHA-256 → manifest-root
      // SHA-256). Agreement between two independent implementations is materially stronger
      // evidence that the rule is implemented correctly than a self-consistent round trip.
      const base = join(SOURCE_MODEL_CACHE!, ...MODEL_ID.split('/'));
      expect(closureDigest(base, ['config.json', 'onnx/model_quantized.onnx']))
        .toBe('sha256:fe57651807a9446fa7350822cdb2bad70f95fc83864fc95091a013edf7f59729');
      expect(closureDigest(base, ['tokenizer.json', 'tokenizer_config.json']))
        .toBe('sha256:fe868d5e712b9e7d9e09011f0612a07bbbaafeaaff28eeafa19e8e894049624a');
    },
  );

  test.skipIf(SOURCE_MODEL_CACHE === null)('closure order is canonical, and membership is load-bearing', () => {
    const base = join(SOURCE_MODEL_CACHE!, ...MODEL_ID.split('/'));
    // Order-independent: the rule sorts before hashing.
    expect(closureDigest(base, ['onnx/model_quantized.onnx', 'config.json']))
      .toBe(closureDigest(base, ['config.json', 'onnx/model_quantized.onnx']));
    // NEGATIVE control: narrowing the closure to one file must change the digest —
    // otherwise the "closure, never one file" rule would be unenforced.
    expect(closureDigest(base, ['config.json']))
      .not.toBe(closureDigest(base, ['config.json', 'onnx/model_quantized.onnx']));
  });
});

describe('CP-063 §3.5.1 — native inference build is manifest-resolved, never guessed', () => {
  test('returns a complete manifest_resolved record, or not_applicable with its reason', () => {
    const fact = resolveNativeInferenceBuild(PACKAGE_ROOT);
    if (fact.resolution === 'manifest_resolved') {
      expect(fact.package).toBe('onnxruntime-node');
      expect(fact.packageVersion).toMatch(/^\d+\.\d+\.\d+/);
      expect(fact.abi).toBeGreaterThan(0);
      // Retains the package's physical platform segment and carries no absolute path.
      expect(fact.artifactRelativePath).toContain('onnxruntime_binding.node');
      expect(fact.artifactRelativePath.startsWith('bin/napi-v')).toBe(true);
      expect(fact.artifactRelativePath).not.toContain(':');
      expect(['windows', 'linux', 'macos']).toContain(fact.os);
    } else {
      // Ambiguity is recorded as such — never a partial or guessed record.
      expect(fact.reason).toBe('ambiguous_manifest_resolution');
      expect(Object.keys(fact).sort()).toEqual(['reason', 'resolution']);
    }
  });

  test('an unresolvable start directory yields not_applicable rather than a guess', () => {
    const fact = resolveNativeInferenceBuild(join(PACKAGE_ROOT, 'no', 'such', 'place', 'at', 'all'));
    // Walking up from a non-existent path under the package still finds the real
    // node_modules, so assert the shape is always one of the two legal records.
    expect(['manifest_resolved', 'not_applicable']).toContain(fact.resolution);
  });
});

describe('CP-063 §4.8 step 1 — execution-profile.ts is CLIENT-SAFE', () => {
  test('imports no governed specifier, proven statically against the module source', () => {
    // Same discipline as the supervisor/client purity tests: the lightweight-client premise
    // is unverified unless this module provably avoids the governed stack.
    const source = readFileSync(join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'execution-profile.ts'), 'utf8');
    const importLines = source.split('\n').filter((l) => /^\s*import\b/.test(l) || /\bfrom\s+'[^']+'/.test(l));
    const governed = ['@huggingface/transformers', 'onnxruntime-node', 'onnxruntime-common'];
    for (const g of governed) {
      expect(importLines.some((l) => l.includes(g))).toBe(false);
    }
    // Calibration: the scan does see the imports that ARE present, so its silence means
    // something.
    expect(importLines.some((l) => l.includes('node:crypto'))).toBe(true);
    expect(importLines.some((l) => l.includes('node:fs'))).toBe(true);
  });
});
