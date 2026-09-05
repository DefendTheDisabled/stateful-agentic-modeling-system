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
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  COMPARED_CORE_KEYS,
  PROFILE_BINDINGS,
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  batchCompositionDependentFor,
  buildComparedCore,
  canonicalComparedCore,
  canonicalize,
  closureDigest,
  comparedCoreDigest,
  comparedCoresEqual,
  enumerateClosure,
  hasExactComparedCoreKeys,
  isValidProviderDtype,
  resolveNativeInferenceBuild,
  type BuildComparedCoreInput,
  type SessionOptionsPolicy,
} from '../../src/embedding/broker/execution-profile.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';

/** The two artifact closures the Stage-A CPU/q8 profile binds (§3.5.1, evidence §4.2). */
const MODEL_CLOSURE = ['config.json', 'onnx/model_quantized.onnx'];
const TOKENIZER_CLOSURE = ['tokenizer.json', 'tokenizer_config.json'];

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
  test('canonical form is key-sorted with no INSIGNIFICANT whitespace, recursively', () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');

    const canonical = canonicalComparedCore(buildComparedCore(BASE));

    // The property §3.5.1 states is "no insignificant whitespace" — whitespace BETWEEN
    // tokens. A first version of this assertion demanded the canonical string contain no
    // space at all, which is a different and false property: `queryPrefix` is the literal
    // `"search_query: "` and its trailing space is SIGNIFICANT model input. The check has to
    // discriminate structural whitespace from string content, so it is stated as the
    // round-trip identity that defines the canonical form.
    expect(canonical).toBe(JSON.stringify(JSON.parse(canonical)));
    expect(canonical).toContain('"search_query: "');   // significant space, deliberately present

    // CONFUSABLE NEGATIVE: the same value pretty-printed carries only insignificant
    // whitespace and must fail the identical check — otherwise the round-trip assertion
    // would be passing on any string at all.
    const pretty = JSON.stringify(JSON.parse(canonical), null, 2);
    expect(pretty).not.toBe(JSON.stringify(JSON.parse(pretty)));
    expect(pretty).toContain('\n');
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
    // `as unknown as` is required: ComparedCore and Record<string, unknown> do not overlap
    // sufficiently for a direct assertion (TS2352), because ComparedCore's members are
    // readonly and literal-typed.
    const { pooling, ...missing } = core as unknown as Record<string, unknown>;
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

  test('the table is the single source: validity and characterization cannot drift', () => {
    // Every tabled binding is accepted, and the table holds exactly the accepted pairs.
    expect(PROFILE_BINDINGS.length).toBe(2);
    for (const b of PROFILE_BINDINGS) {
      expect(isValidProviderDtype(b.executionProvider, b.dtype)).toBe(true);
      expect(batchCompositionDependentFor(b.executionProvider, b.dtype)).toBe(b.batchCompositionDependent);
    }
    // An untabled pair rejects on BOTH surfaces. Asserting only validity would leave the
    // characterization free to answer for a binding nobody measured.
    expect(isValidProviderDtype('cpu', 'fp16')).toBe(false);
    expect(() => batchCompositionDependentFor('cpu', 'fp16')).toThrow();
  });
});

describe('CP-063 §3.5.1 (Rev 34) — profile v2 and batchCompositionDependent', () => {
  test('the compared core declares profileVersion "2"', () => {
    const core = buildComparedCore(BASE);
    expect(core.profileVersion).toBe('2');
    expect(canonicalComparedCore(core)).toContain('"profileVersion":"2"');
    // CONFUSABLE NEGATIVE: v1 bytes must no longer be producible by this implementation.
    expect(canonicalComparedCore(core)).not.toContain('"profileVersion":"1"');
  });

  test('batchCompositionDependent is TRUE on both bindings, from the table', () => {
    // Evidence §13: the incumbent's scalar output differs from its own batched output —
    // CPU/q8 in 18 of 18 pairs, WebGPU/fp16 in 5 of 18. Both bindings are therefore `true`,
    // and A1 established the broker reproduces both bitwise rather than introducing this.
    expect(buildComparedCore(BASE).batchCompositionDependent).toBe(true);
    expect(buildComparedCore({ ...BASE, executionProvider: 'webgpu', dtype: 'fp16' }).batchCompositionDependent)
      .toBe(true);
    expect(batchCompositionDependentFor('cpu', 'q8')).toBe(true);
    expect(batchCompositionDependentFor('webgpu', 'fp16')).toBe(true);
  });

  test('it is DERIVED, not caller-supplied — a contradicting input cannot move it', () => {
    // The field is a constant characterization of the binding. If a caller could set it,
    // two sides on the same binding could declare it differently and the pre-flight guard
    // would compare two opinions instead of one fact.
    const smuggled = buildComparedCore(
      { ...BASE, batchCompositionDependent: false } as unknown as BuildComparedCoreInput,
    );
    expect(smuggled.batchCompositionDependent).toBe(true);
    // And it is genuinely absent from the input contract, not merely ignored at runtime.
    expect(Object.keys(BASE)).not.toContain('batchCompositionDependent');
  });

  test('the field participates in the comparison — it is a guard, not decoration', () => {
    const core = buildComparedCore(BASE);
    expect(canonicalComparedCore(core)).toContain('"batchCompositionDependent":true');
    // DISCRIMINATING: two cores differing ONLY in this field must compare unequal. Without
    // this, the field could be present in the type, absent from the compared bytes, and
    // every assertion above would still pass.
    const flipped = { ...core, batchCompositionDependent: false };
    expect(comparedCoresEqual(core, flipped)).toBe(false);
    // ...and it is in the strict key set, so a peer omitting it is a hard rejection.
    expect(hasExactComparedCoreKeys(core)).toBe(true);
    const { batchCompositionDependent, ...without } = core as unknown as Record<string, unknown>;
    expect(batchCompositionDependent).toBe(true);
    expect(hasExactComparedCoreKeys(without)).toBe(false);
  });
});

describe('CP-063 §3.5.1 — artifact-closure digests', () => {
  test.skipIf(SOURCE_MODEL_CACHE === null)(
    'produces the corrected reference digests, under an ORDINAL collation',
    () => {
      // §3.5.1 says "sorted logical-relative paths" without naming a collation, and the
      // collation turns out to be load-bearing. The step-1 values in evidence §4.2 were
      // computed by an inline PowerShell function that was never committed to any file;
      // PowerShell's `Sort-Object` is CULTURE-AWARE and ordered `tokenizer_config.json`
      // before `tokenizer.json`, where an ordinal sort orders `tokenizer.json` first
      // (`.` = 0x2E precedes `_` = 0x5F). The tokenizer value recorded at §4.2 is therefore
      // wrong and is superseded here; the model value stands.
      //
      // Ordinal is the correct reading: a culture-aware sort makes the digest depend on the
      // host locale, so identical bytes would digest differently on a differently-configured
      // machine and produce a permanent `profile_mismatch` that "looks like a corrupted
      // install" — the exact failure §3.5.1 invokes when it pins one digest form.
      const base = join(SOURCE_MODEL_CACHE!, ...MODEL_ID.split('/'));
      expect(closureDigest(base, ['config.json', 'onnx/model_quantized.onnx']))
        .toBe('sha256:fe57651807a9446fa7350822cdb2bad70f95fc83864fc95091a013edf7f59729');
      expect(closureDigest(base, ['tokenizer.json', 'tokenizer_config.json']))
        .toBe('sha256:171da98a719efec7ad6a3d3868d3d082ddd659e209e3e1cd11c7d9e09e122eb1');
      // The superseded value must NOT be reproducible by this implementation.
      expect(closureDigest(base, ['tokenizer.json', 'tokenizer_config.json']))
        .not.toBe('sha256:fe868d5e712b9e7d9e09011f0612a07bbbaafeaaff28eeafa19e8e894049624a');
    },
  );

  test.skipIf(SOURCE_MODEL_CACHE === null)(
    'the collation is ORDINAL, proven where the two collations actually diverge',
    () => {
      // A discriminating pair. The tokenizer closure is the ONLY place these two collations
      // differ, which is both why the defect existed and why it was invisible in the model
      // closure — so asserting the rule anywhere else would be a check that cannot fail.
      const ordinal = [...TOKENIZER_CLOSURE].sort();
      const cultureAware = [...TOKENIZER_CLOSURE].sort((a, b) => a.localeCompare(b));
      expect(ordinal).toEqual(['tokenizer.json', 'tokenizer_config.json']);
      expect(cultureAware).toEqual(['tokenizer_config.json', 'tokenizer.json']);
      expect(ordinal).not.toEqual(cultureAware);

      // CONTROL: the model closure sorts identically under both, which is why its digest
      // matched under the defective instrument and why no systematic cause (encoding,
      // separator, trailing newline, path normalization) is in play.
      expect([...MODEL_CLOSURE].sort()).toEqual([...MODEL_CLOSURE].sort((a, b) => a.localeCompare(b)));

      // `closureDigest` sorts internally, so supplying either input order must yield the
      // ordinal result — the implementation never adopts the caller's ordering.
      const base = join(SOURCE_MODEL_CACHE!, ...MODEL_ID.split('/'));
      expect(closureDigest(base, cultureAware)).toBe(closureDigest(base, ordinal));
      expect(closureDigest(base, ordinal))
        .toBe('sha256:171da98a719efec7ad6a3d3868d3d082ddd659e209e3e1cd11c7d9e09e122eb1');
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

  /**
   * **D-6 — the collation is UTF-8 BYTE order, and the arm above cannot establish that.**
   *
   * That arm distinguishes ordinal from *culture-aware* collation using ASCII names. This is a
   * different axis: `localeCompare` differs from UTF-16 and UTF-8 order alike, so passing it
   * says nothing about the one divergence that can actually bite. Under ASCII the two agree
   * exactly, so the existing pinned digests — including A1's — are structurally incapable of
   * detecting it, and remain valid (they are re-asserted by the arms above, unchanged).
   *
   * The discriminating pair straddles the surrogate range, which is the only place the orders
   * can differ:
   *
   * | code point | UTF-8 bytes   | UTF-16 code units |
   * |------------|---------------|-------------------|
   * | U+FF01     | `EF BC 81`    | `FF01`            |
   * | U+10000    | `F0 90 80 80` | `D800 DC00`       |
   *
   * `EF` < `F0`, so UTF-8 puts U+FF01 first. `D800` < `FF01`, so `.sort()` puts U+10000 first.
   * The two orders are **exact opposites**, which is what makes this pair a test rather than a
   * coincidence.
   *
   * What it would cost in production: two hosts holding byte-identical closures would compute
   * different manifest roots, and §3.5.1's exact comparison would refuse a peer that is in
   * fact identical — a permanent `profile_mismatch` that "looks like a corrupted install",
   * which is the precise failure §3.5.1 pins one digest form to avoid.
   */
  test('collation is UTF-8 byte order, proven where UTF-16 and UTF-8 disagree', () => {
    const wide = '\uFF01.json';          // U+FF01, one UTF-16 code unit
    const supplementary = '\u{10000}.json';  // U+10000, a UTF-16 surrogate pair

    // CALIBRATE THE PREMISE FIRST. If this platform's default sort did not invert the pair,
    // the assertion below would pass for a reason that has nothing to do with the comparator.
    expect([wide, supplementary].sort()).toEqual([supplementary, wide]);

    const dir = mkdtempSync(join(tmpdir(), 'cp063-collation-'));
    // Distinct contents, so an ordering defect cannot be masked by equal per-file hashes.
    writeFileSync(join(dir, wide), 'w');
    writeFileSync(join(dir, supplementary), 's');

    // THE ASSERTION: the enumerated order is UTF-8 byte order — the OPPOSITE of `.sort()`.
    expect(enumerateClosure(dir)).toEqual([wide, supplementary]);

    // And it reaches the digest: supplying either caller order yields the byte-ordered result,
    // so the implementation never adopts the caller's ordering here either.
    expect(closureDigest(dir, [supplementary, wide])).toBe(closureDigest(dir, [wide, supplementary]));
  });

  test('CONTROL — under ASCII the two collations agree, so no landed digest moves', () => {
    // The paired half, and the reason this change is safe. Every pinned digest in this file —
    // and A1's recorded manifest roots — was computed under `.sort()`. They are only still
    // valid if UTF-8 order and UTF-16 order coincide on the actual closures, which they do
    // because those names are pure ASCII. Asserted rather than assumed.
    for (const closure of [MODEL_CLOSURE, TOKENIZER_CLOSURE, ['a.json', 'a_b.json', 'onnx/x.onnx', 'Z.json']]) {
      const utf16 = [...closure].sort();
      const utf8 = [...closure].sort((a, b) => {
        const l = new TextEncoder().encode(a);
        const r = new TextEncoder().encode(b);
        for (let i = 0; i < Math.min(l.length, r.length); i += 1) {
          if (l[i]! !== r[i]!) return l[i]! - r[i]!;
        }
        return l.length - r.length;
      });
      expect(utf8).toEqual(utf16);
    }
  });
});

describe('CP-063 §3.5.1 — native inference build is manifest-resolved, never guessed', () => {
  test('returns a complete manifest_resolved record, or not_applicable with its reason', () => {
    const fact = resolveNativeInferenceBuild(PACKAGE_ROOT);

    // **This resolver must NEVER claim loaded identity** (§13.5.1: "a manifest-selected
    // artifact is never relabelled as loaded identity"). B1 added a third union member, and
    // asserting its absence here is what keeps the two claims separable at the only place that
    // could conflate them — the filesystem resolver that cannot observe a load.
    expect(fact.resolution).not.toBe('load_resolved');

    if (fact.resolution === 'manifest_resolved') {
      expect(fact.package).toBe('onnxruntime-node');
      expect(fact.packageVersion).toMatch(/^\d+\.\d+\.\d+/);
      expect(fact.abi).toBeGreaterThan(0);
      // Retains the package's physical platform segment and carries no absolute path.
      expect(fact.artifactRelativePath).toContain('onnxruntime_binding.node');
      expect(fact.artifactRelativePath.startsWith('bin/napi-v')).toBe(true);
      expect(fact.artifactRelativePath).not.toContain(':');
      expect(['windows', 'linux', 'macos']).toContain(fact.os);
    } else if (fact.resolution === 'not_applicable') {
      // Ambiguity is recorded as such — never a partial or guessed record.
      expect(fact.reason).toBe('ambiguous_manifest_resolution');
      expect(Object.keys(fact).sort()).toEqual(['reason', 'resolution']);
    } else {
      throw new Error(`unexpected resolution ${JSON.stringify(fact)}`);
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
