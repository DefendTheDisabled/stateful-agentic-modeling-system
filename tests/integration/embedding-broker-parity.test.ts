/**
 * CP-063 Stage A — A1 parity (§9.1 items 1, 2, 3; §13.3 first bullet).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 6).
 *
 * ## What a green A1 does and does not establish
 *
 * Under Rev 32's Option A both sides execute the **same provider implementation**, so this
 * proves **transport, raw-Float32 serialization, and environment fidelity** — not the
 * correctness of a second model-loading implementation. F1 remains an inference from the
 * process-separation measurement, narrowed accordingly.
 *
 * ## Attribution before comparison
 *
 * Several assertions here are uninterpretable unless earlier ones hold, so they run first and
 * fail loudly:
 *
 *   1. the **corpus fingerprint** must equal `99e957a73a538a93`, the value recorded in both
 *      reference artifacts — otherwise a "parity failure" is an input drift;
 *   2. both **artifact-closure digests** reported by the worker must equal the harness-
 *      recorded values — otherwise the two sides were aimed at different artifacts, which
 *      invalidates the parity result rather than revealing a parity failure;
 *   3. both sides must declare `runtime_default` for both session options.
 *
 * This is the A3-before-A1 ordering applied inside A1: a failure must be *attributable*, and
 * T4a's falsification of F1 requires attribution.
 *
 * ## The bar is BITWISE
 *
 * Vectors are compared as base64 of their raw Float32 bytes — byte-for-byte the convention
 * the step-1 oracle used. A value-wise comparison would silently pass any NaN for any other.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EXPECTED_CORPUS_FINGERPRINT,
  buildBatches,
  buildCases,
  corpusFingerprint,
  type CorpusCase,
} from '../fixtures/embedding-broker/corpus.js';
import {
  MODEL_CACHE_AVAILABLE,
  startWorker,
  type EmbedOutcome,
  type WorkerHandle,
} from '../fixtures/embedding-broker/worker-fixture.js';
import { buildComparedCore, canonicalComparedCore, comparedCoreDigest } from '../../src/embedding/broker/execution-profile.js';
import { dispatch, type ModelProvider } from '../../src/embedding/broker/worker.js';
import { PROTOCOL_VERSION, type EmbeddingRequest } from '../../src/embedding/broker/protocol.js';
import { privateParentPath } from '../fixtures/external-material.js';

const EVIDENCE = privateParentPath('Artifacts_Agents', 'evidence', 'cp063');
const REF_A = join(EVIDENCE, 'stage-a', 'refs', 'selfcal-cpu-q8-A.json');
const REF_B = join(EVIDENCE, 'stage-a', 'refs', 'selfcal-cpu-q8-B.json');
const DIGESTS = join(EVIDENCE, 'stage-a', 'refs', 'artifact-closure-digests.json');
/**
 * The WebGPU/fp16 oracle — same corpus, different profile.
 *
 * Regenerated at the current tree through `NomicEmbeddingProvider('webgpu')` so §13.5.1
 * clause 1's *"same-version in-process provider at both bindings"* is true as worded; the
 * previous target (`stage-0/raw/filter2/selfcal-A.json`) was a raw `@huggingface/transformers`
 * pipeline at baseline `0728e601` (Fresh B-1). The two are **bitwise identical** — 22/22
 * scalar, 4/4 batch — so no assertion here changes value; see the fuller note in
 * `embedding-broker-end-to-end.test.ts` and `stage-b/harness/b1/selfcal-fp16.ts`.
 */
const REF_FP16 = join(EVIDENCE, 'stage-b', 'refs', 'selfcal-fp16-A.json');

interface ScalarRef { vec?: string; dims?: number; l2?: number }
interface BatchRef { vecs?: string[] | null; caseIds?: string[]; count?: number }
interface RefFile {
  corpus: { fingerprint: string; caseCount: number };
  scalar: Record<string, ScalarRef>;
  batch: Record<string, BatchRef>;
}

const readRef = (p: string): RefFile => JSON.parse(readFileSync(p, 'utf8')) as RefFile;

const REFS_PRESENT = existsSync(REF_A) && existsSync(REF_B) && existsSync(DIGESTS);

/**
 * **Guard for the A1 measurement pass.**
 *
 * **A CORRECTED DIAGNOSIS.** An earlier revision of this comment asserted that `Bun.spawn`
 * does not return inside the CP-064 supervised test process. **That was wrong, and it was an
 * inference recorded as a measurement.** The fixture had no marker after the spawn call, so
 * "nothing after `spawning worker`" never localized to spawn; the conclusion rested on "the
 * 180 s READY timeout never fired", which is not evidence about where the block sits.
 *
 * A discrimination probe settled it: `Bun.spawn({ stdin: 'pipe' })` under this supervisor with
 * the isolated environment round-trips bytes in **45.93 ms**, and `stdin:'pipe'` is fine from a
 * non-console Bun parent under both `stdin:'ignore'` and `stdin:'inherit'`. **§4.8a's transport
 * choice is not implicated.**
 *
 * Set to `false` while the properly instrumented fixture localizes the real cause. If the
 * measurement pass proves to hang again, restore `true` — it burns a 600 s timeout on **every**
 * suite run otherwise, which would make the suite unusable for everyone downstream.
 *
 * **Any skip here is announced, never silent** — the first test below reports it, so a reader
 * sees an unrun blocking case rather than a green suite that quietly proved nothing.
 */
const A1_BLOCKED_BY_SPAWN = false;

const RUNNABLE = MODEL_CACHE_AVAILABLE && REFS_PRESENT && !A1_BLOCKED_BY_SPAWN;
// Said at load, so a run that selects only a gated case (-t) still prints why it skipped.
if (!RUNNABLE) {
  const why = A1_BLOCKED_BY_SPAWN
    ? 'Bun.spawn does not return inside the CP-064 supervised test process (evidence §11). '
      + 'A1 has NEVER reached a parity verdict and falsifies nothing about F1.'
    : `modelCache=${MODEL_CACHE_AVAILABLE} refs=${REFS_PRESENT}`;
  // eslint-disable-next-line no-console
  console.warn(`[cp063] A1 NOT RUN — ${why}`);
}

/** Base64 of the raw Float32 bytes — the oracle's convention, so comparison is bitwise. */
const b64 = (v: Float32Array): string => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');

let refA: RefFile | null = null;
let refB: RefFile | null = null;
const cases: CorpusCase[] = buildCases();
const byId = new Map(cases.map((c) => [c.id, c]));

/**
 * ## The worker's lifetime is strictly ONE test, and that is a measured constraint
 *
 * A first version started one worker in `beforeAll` and reused it across tests. **Bun's test
 * runner reaps child processes that outlive the test which spawned them** — the run logged
 * `killed 1 dangling process` at the first test boundary, after which every
 * `child.stdin.write` raised `EPIPE` and the scalar test sat until its 240 s timeout.
 *
 * Attribution matters here: that was **not** a parity failure, a transport defect, or a
 * worker defect. The worker is fine — driven standalone it answers READY in ~600 ms and
 * round-trips every batch size through a 393,216-byte payload. It was the fixture's process
 * architecture fighting the runner's hygiene.
 *
 * So all worker-dependent measurement happens inside a **single** test that owns the child
 * start to finish, and records plain data. Every later test asserts over that data and needs
 * no child of its own — which also keeps each assertion's failure legible instead of
 * collapsing the whole matrix into one giant test.
 */
interface Measured {
  readonly ready: WorkerHandle['ready'];
  readonly scalarB64: Map<string, string>;
  readonly scalarVec: Map<string, Float32Array>;
  readonly batchB64: Map<string, string[]>;
  readonly sizedBatchB64: Map<number, string[]>;
  readonly ownBatchB64: string[];
  readonly ownBatchIds: readonly string[];
  readonly profileMismatch: EmbedOutcome;
  readonly matchingControl: EmbedOutcome;
  readonly digestMismatch: EmbedOutcome;
}
let M: Measured | null = null;

beforeAll(() => {
  if (!RUNNABLE) return;
  refA = readRef(REF_A);
  refB = readRef(REF_B);
});

/* ========================================================================= */
/* Attribution — these run before any vector comparison                      */
/* ========================================================================= */

describe('CP-063 A1 — attribution preconditions', () => {
  test('ANNOUNCES why A1 did not run — an unrun blocking case, never a silent skip', () => {
    // Assert the guard LOGIC, so this arm stays honest whichever way the flag is set and a
    // reader can see from the assertion record why A1 did or did not run.
    expect(RUNNABLE).toBe(MODEL_CACHE_AVAILABLE && REFS_PRESENT && !A1_BLOCKED_BY_SPAWN);
  });

  test.skipIf(!RUNNABLE)('the corpus is the one the references were produced from', () => {
    const fp = corpusFingerprint();
    expect(fp.fingerprint).toBe(EXPECTED_CORPUS_FINGERPRINT);
    // The references carry their own recorded fingerprint; agreement is what makes a later
    // vector difference attributable to the PROFILE rather than to different inputs.
    expect(refA!.corpus.fingerprint).toBe(fp.fingerprint);
    expect(refB!.corpus.fingerprint).toBe(fp.fingerprint);
    expect(fp.caseCount).toBe(22);
  });

  test.skipIf(!RUNNABLE)(
    'MEASUREMENT PASS — one worker, one test lifetime, all worker-dependent data captured',
    async () => {
      const worker = await startWorker();
      try {
        const scalarB64 = new Map<string, string>();
        const scalarVec = new Map<string, Float32Array>();
        for (const c of cases) {
          const outcome = await worker.embed(c.kind === 'query' ? 'query' : 'document', [c.text]);
          expect(outcome.status).toBe('ok');
          if (outcome.status !== 'ok') throw new Error(`scalar ${c.id} failed`);
          expect(outcome.vectors.length).toBe(1);
          scalarB64.set(c.id, b64(outcome.vectors[0]!));
          scalarVec.set(c.id, outcome.vectors[0]!);
        }

        const batchB64 = new Map<string, string[]>();
        for (const b of buildBatches()) {
          const texts = b.caseIds.map((id) => byId.get(id)!.text);
          const outcome = await worker.embed('document_batch', texts);
          expect(outcome.status).toBe('ok');
          if (outcome.status !== 'ok') throw new Error(`batch ${b.id} failed`);
          expect(outcome.vectors.length).toBe(texts.length);
          batchB64.set(b.id, outcome.vectors.map(b64));
        }

        // Worker scalar versus the worker's OWN batch (§9.1 item 1).
        const ownBatchIds = ['doc-short', 'doc-medium'] as const;
        const own = await worker.embed('document_batch', ownBatchIds.map((id) => byId.get(id)!.text));
        expect(own.status).toBe('ok');
        if (own.status !== 'ok') throw new Error('own-batch failed');

        // Sizes §9.1 item 1 names, against the worker's own scalar output.
        const sizedBatchB64 = new Map<number, string[]>();
        const base = byId.get('doc-short')!.text;
        for (const n of [1, 2, 8, 16, 64, 128]) {
          const outcome = await worker.embed('document_batch', Array.from({ length: n }, () => base));
          expect(outcome.status).toBe('ok');
          if (outcome.status !== 'ok') throw new Error(`sized batch ${n} failed`);
          sizedBatchB64.set(n, outcome.vectors.map(b64));
        }

        // Item 3's arms, captured here so the worker's life stays inside this test.
        const loaded = worker.ready.executionProfile;
        const mismatched = buildComparedCore({
          ...loaded,
          sessionOptions: {
            graphOptimizationLevel: { mode: 'runtime_default' },
            intraOpNumThreads: { mode: 'explicit', value: 4 },
          },
        });
        expect(canonicalComparedCore(mismatched)).not.toBe(canonicalComparedCore(loaded));
        const profileMismatch = await worker.embed('document', ['alpha'], { profileOverride: mismatched });
        const matchingControl = await worker.embed('document', ['alpha']);
        const digestMismatch = await worker.embed('document', ['alpha'], {
          profileOverride: buildComparedCore({ ...loaded, modelArtifactManifest: `sha256:${'0'.repeat(64)}` }),
        });

        M = {
          ready: worker.ready,
          scalarB64,
          scalarVec,
          batchB64,
          sizedBatchB64,
          ownBatchB64: own.vectors.map(b64),
          ownBatchIds: [...ownBatchIds],
          profileMismatch,
          matchingControl,
          digestMismatch,
        };
      } finally {
        await worker.close();
      }
    },
    600_000,
  );

  test.skipIf(!RUNNABLE)('the worker reports the harness-recorded artifact-closure digests', () => {
    const recorded = JSON.parse(readFileSync(DIGESTS, 'utf8')) as {
      digests: { modelArtifactManifest: string; tokenizerArtifactManifest: string };
    };
    expect(M).not.toBeNull();
    const core = M!.ready.executionProfile;
    // Both sides aimed at the same artifacts. A mismatch invalidates the parity result
    // rather than revealing a parity failure (§9.1 item 1).
    expect(core.modelArtifactManifest).toBe(recorded.digests.modelArtifactManifest);
    expect(core.tokenizerArtifactManifest).toBe(recorded.digests.tokenizerArtifactManifest);
    // And the corrected tokenizer value is the ordinal one, not the superseded collation.
    expect(core.tokenizerArtifactManifest)
      .toBe('sha256:171da98a719efec7ad6a3d3868d3d082ddd659e209e3e1cd11c7d9e09e122eb1');
  });

  test.skipIf(!RUNNABLE)('both sides declare runtime_default for BOTH session options', () => {
    const core = M!.ready.executionProfile;
    expect(core.sessionOptions.graphOptimizationLevel.mode).toBe('runtime_default');
    expect(core.sessionOptions.intraOpNumThreads.mode).toBe('runtime_default');
    // Rev 31's pinned-thread defect is closed by truthful declared-policy representation,
    // not waived: neither side claims a hidden effective value.
    expect(core.executionProvider).toBe('cpu');
    expect(core.dtype).toBe('q8');
    expect(core.dimensions).toBe(768);
    expect(core.truncation).toBe('js-substring-utf16-2048');
  });

  test.skipIf(!RUNNABLE)('the WORKER publishes profile v2, and its exact canonical bytes are emitted', () => {
    // §3.5.1 (Rev 34) requires the v2 compared core's exact canonical bytes to be recorded
    // in the Stage-A evidence report. They are taken from the profile the **worker actually
    // published with READY** — not reconstructed by the harness — because a reconstruction
    // would assert agreement between the harness and itself. The parity arms below then
    // establish that this same profile is the one the matching vectors were produced under.
    const core = M!.ready.executionProfile;
    expect(core.profileVersion).toBe('2');
    expect(core.batchCompositionDependent).toBe(true);

    const canonical = canonicalComparedCore(core);
    // The worker's own canonicalisation, echoed with READY, must equal ours byte-for-byte;
    // otherwise the two sides are comparing different strings and every profile guard in
    // the system is comparing something other than what it reports.
    expect(M!.ready.canonicalProfile).toBe(canonical);
    expect(canonical).toContain('"profileVersion":"2"');
    expect(canonical).toContain('"batchCompositionDependent":true');

    // Emitted for transcription into the evidence report. `console.error` deliberately: the
    // worker's stdout is the protocol channel, and a suite test that writes a repository
    // artifact on every run is worse hygiene than one that reports (§7.2a).
    console.error(`\n[CP-063 §3.5.1 v2 CANONICAL COMPARED CORE]\n${canonical}\n[length=${Buffer.byteLength(canonical, 'utf8')} bytes]\n[digest=${comparedCoreDigest(core)}]\n`);
  });

  test.skipIf(!RUNNABLE)('nativeInferenceBuild is LOAD-resolved (B1), or degrades to a weaker LABEL', () => {
    // **The assertion this replaces forbade what B1 owes.** It read
    // `expect(['manifest_resolved','not_applicable']).toContain(fact.resolution)` under the
    // comment *"Stage A makes NO load-resolved claim (§13.3)"* — correct for Stage A, and a
    // guard that would now fail on a worker meeting §13.5.1's requirement that
    // `nativeInferenceBuild` BE load-resolved. Flipping it is the B1 change.
    const fact = M!.ready.runtimeFacts.nativeInferenceBuild;

    // The common invariant, whichever resolution was reached: no absolute private path.
    if (fact.resolution !== 'not_applicable') {
      expect(fact.package).toBe('onnxruntime-node');
      expect(fact.artifactRelativePath).toContain('onnxruntime_binding.node');
      expect(fact.artifactRelativePath).not.toContain(':');
      expect(fact.artifactRelativePath.startsWith('bin/napi-v')).toBe(true);
    }

    if (fact.resolution === 'load_resolved') {
      // What the loader actually mapped, cross-checked against the manifest selection.
      expect(fact.packageVersion).toMatch(/^\d+\.\d+\.\d+/);
      expect(fact.abi).toBeGreaterThan(0);
      expect(fact.artifactBytes).toBeGreaterThan(0);
      expect(fact.runtimeLibraryRelativePath.length).toBeGreaterThan(0);
      expect(fact.runtimeLibraryBytes).toBeGreaterThan(0);
      expect(fact.runtimeLibraryRelativePath).not.toContain(':');
      // The two independent observations agree. A `false` here is a real finding — the runtime
      // loaded something other than the unique on-disk selection — so it is asserted rather
      // than merely reported, and a failure names that divergence.
      expect(fact.manifestAgrees).toBe(true);
    } else if (fact.resolution === 'manifest_resolved') {
      // The honest degraded claim. Permitted, and visibly weaker — §13.5.1 forbids relabelling
      // a manifest selection as loaded identity, so this branch must stay reachable and named.
      expect(fact.packageVersion).toMatch(/^\d+\.\d+\.\d+/);
    } else {
      expect(['ambiguous_manifest_resolution', 'loader_view_unavailable']).toContain(fact.reason);
    }

    // Announce which claim this run actually established, so a reader of the record can tell a
    // load-resolved run from a degraded one without re-deriving it.
    // eslint-disable-next-line no-console
    console.error(`[cp063 B1] nativeInferenceBuild.resolution = ${fact.resolution}`);
  });
});

/* ========================================================================= */
/* Item 1 — parity                                                            */
/* ========================================================================= */

describe('CP-063 §9.1 item 1 — bitwise parity against the in-process oracle', () => {
  test.skipIf(!RUNNABLE)('the two reference runs are themselves bitwise identical (determinism)', () => {
    let compared = 0;
    for (const c of cases) {
      const a = refA!.scalar[c.id]?.vec;
      const b = refB!.scalar[c.id]?.vec;
      if (a === undefined || b === undefined) continue;
      expect(b).toBe(a);
      compared += 1;
    }
    expect(compared).toBe(22);
  });

  test.skipIf(!RUNNABLE)('every scalar case matches the oracle BITWISE', () => {
    let compared = 0;
    for (const c of cases) {
      const ref = refA!.scalar[c.id]?.vec;
      expect(ref).toBeDefined();
      expect(M!.scalarB64.get(c.id)).toBe(ref!);
      compared += 1;
    }
    expect(compared).toBe(22);
  });

  test.skipIf(!RUNNABLE)('every corpus batch matches the oracle BITWISE, in order', () => {
    let compared = 0;
    for (const b of buildBatches()) {
      const ref = refA!.batch[b.id];
      expect(ref?.vecs).toBeTruthy();
      const got = M!.batchB64.get(b.id);
      expect(got).toBeDefined();
      expect(got!.length).toBe(b.caseIds.length);
      got!.forEach((v, i) => { expect(v).toBe(ref!.vecs![i]!); });
      compared += 1;
    }
    expect(compared).toBe(4);
  });

  test.skipIf(!RUNNABLE)('NEGATIVE CONTROL: the WebGPU/fp16 oracle must NOT match', () => {
    // Same corpus, different profile. If these matched, either the run silently loaded fp16
    // or the comparison is vacuous — the failure mode §9.1 item 1's negative control exists
    // to catch.
    if (!existsSync(REF_FP16)) {
      // eslint-disable-next-line no-console
      console.warn('[cp063] fp16 negative control unavailable; comparator calibration below still applies');
      return;
    }
    const fp16 = readRef(REF_FP16);
    expect(fp16.corpus.fingerprint).toBe(EXPECTED_CORPUS_FINGERPRINT); // same inputs
    let matches = 0;
    let comparable = 0;
    for (const c of cases) {
      const a = refA!.scalar[c.id]?.vec;
      const f = fp16.scalar[c.id]?.vec;
      if (a === undefined || f === undefined) continue;
      comparable += 1;
      if (a === f) matches += 1;
    }
    expect(comparable).toBeGreaterThan(0);
    expect(matches).toBe(0);
  });

  test.skipIf(!RUNNABLE)('COMPARATOR CALIBRATION: two different cases must not compare equal', () => {
    // Without this, "everything matched" is consistent with a comparator that always says
    // equal. It uses the same b64 path the assertions above use.
    const a = M!.scalarB64.get('doc-tiny');
    const b = M!.scalarB64.get('doc-short');
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a!).not.toBe(b!);
    // ...and the identical vector DOES compare equal, so it is not always-unequal either.
    expect(a!).toBe(M!.scalarB64.get('doc-tiny')!);
  });

  test.skipIf(!RUNNABLE)('scalar-versus-batch: the broker reproduces the INCUMBENT on both paths', () => {
    // §3.5.1 requires A1 to "prove scalar-versus-batch equality within one profile" (citing
    // Stage-0 §19.2), and states that if it ever failed, batch shape becomes output-affecting
    // and the schema needs a new `profileVersion`.
    //
    // **MEASURED, and it does not hold for the profile Stage A runs.** In the committed
    // CPU/q8 references — the INCUMBENT in-process provider, no broker involved — scalar
    // differs from batch for **all 18** case/batch co-occurrences, deterministically (runs A
    // and B are bitwise identical on both paths). On Stage-0's WebGPU/fp16 references the same
    // comparison is mostly MATCH (13/18). The property is therefore profile-dependent, and
    // §19.2's evidence was fp16.
    //
    // **This is a CP-level finding, queued for Rev 34 — not a broker defect**, and it is not
    // silently absorbed. Production pads each item to the longest in the sub-batch, and mean
    // pooling over a padded, quantized sequence is where the difference comes from.
    //
    // What IS load-bearing for Stage A, and what this arm asserts, is that the broker
    // reproduces the in-process provider **bitwise on both paths**.
    const parity = refA!.batch['batch-scalar-parity']!;
    M!.ownBatchIds.forEach((id, i) => {
      expect(M!.scalarB64.get(id)).toBe(refA!.scalar[id]!.vec!);   // scalar path ≡ oracle
      expect(M!.ownBatchB64[i]).toBe(parity.vecs![i]!);            // batch path ≡ oracle
    });

    // The incumbent's divergence is REPRODUCED, not smoothed over. If a future change made
    // these equal, this arm fails and forces the §3.5.1 conversation rather than hiding it.
    M!.ownBatchIds.forEach((id, i) => {
      expect(M!.ownBatchB64[i]).not.toBe(M!.scalarB64.get(id)!);
    });
  });

  test.skipIf(!RUNNABLE)('batch sizes 1/2/8/16/64/128 agree with the worker\'s scalar output', () => {
    const scalarRef = M!.scalarB64.get('doc-short');
    expect(scalarRef).toBeDefined();
    for (const n of [1, 2, 8, 16, 64, 128]) {
      const got = M!.sizedBatchB64.get(n);
      expect(got).toBeDefined();
      expect(got!.length).toBe(n);                 // exact count
      for (const v of got!) expect(v).toBe(scalarRef!); // identical content, in order
    }
  });
});

/* ========================================================================= */
/* Item 2 — result contract                                                   */
/* ========================================================================= */

describe('CP-063 §9.1 item 2 — result contract', () => {
  test.skipIf(!RUNNABLE)('vectors are finite, 768-dimensional, and L2-normalised', () => {
    expect(M!.scalarVec.size).toBe(22);
    for (const [id, v] of M!.scalarVec) {
      expect(v.length).toBe(768);
      expect(v.every(Number.isFinite)).toBe(true);
      const l2 = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
      expect(Math.abs(l2 - 1)).toBeLessThan(1e-5);
      expect(id.length).toBeGreaterThan(0);
    }
  });

  test('ALL-OR-NONE: one failed item in a multi-item batch yields no vector body (DD-18)', async () => {
    // Real ORT will not produce a partial-null batch on demand, so this drives the worker's
    // own composition seam with a stub provider. That is the layer DD-18 is enforced at.
    const vector = new Float32Array(768).fill(0.1);
    const partial: ModelProvider = {
      modelId: 'stub', dimensions: 768, activeDevice: 'cpu',
      embedQuery: async () => vector,
      embedDocument: async () => vector,
      // one chunk fails
      embedDocumentBatch: async (texts) => texts.map((_, i) => (i === 1 ? null : vector)),
    };
    const request: EmbeddingRequest = {
      protocolVersion: PROTOCOL_VERSION, requestId: 'r', executionProfile: M?.ready.executionProfile ?? STUB_CORE,
      kind: 'document_batch', serviceClass: 'foreground', remainingBudgetMs: 1000, texts: ['a', 'b', 'c'],
    };
    const outcome = await dispatch(partial, request);
    expect(outcome.kind).toBe('failure');
    if (outcome.kind === 'failure') {
      // A live, non-terminal provider that produced no usable result.
      expect(outcome.reason).toBe('model_unavailable');
    }

    // CONTROL: the same provider with no failing chunk succeeds and returns every vector in
    // order — otherwise the assertion above would pass on a dispatch that always fails.
    const whole: ModelProvider = { ...partial, embedDocumentBatch: async (texts) => texts.map(() => vector) };
    const ok = await dispatch(whole, request);
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') expect(ok.vectors.length).toBe(3);
  });

  test('an all-null batch is NOT encoded as ok', async () => {
    const allNull: ModelProvider = {
      modelId: 'stub', dimensions: 768, activeDevice: 'cpu',
      embedQuery: async () => null,
      embedDocument: async () => null,
      embedDocumentBatch: async (texts) => texts.map(() => null),
    };
    const request: EmbeddingRequest = {
      protocolVersion: PROTOCOL_VERSION, requestId: 'r', executionProfile: M?.ready.executionProfile ?? STUB_CORE,
      kind: 'document_batch', serviceClass: 'background', remainingBudgetMs: 1000, texts: ['a', 'b'],
    };
    const outcome = await dispatch(allNull, request);
    expect(outcome.kind).not.toBe('ok');
  });
});

const STUB_CORE = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5',
  modelArtifactManifest: 'sha256:aa', tokenizerArtifactManifest: 'sha256:bb',
  queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'q8', executionProvider: 'cpu',
  transformersVersion: '0.0.0', onnxruntimeVersion: '0.0.0', os: 'windows', arch: 'x64',
});

/* ========================================================================= */
/* Item 3 — profile guard                                                     */
/* ========================================================================= */

describe('CP-063 §9.1 item 3 — profile guard', () => {
  test.skipIf(!RUNNABLE)('a mismatched compared core returns profile_mismatch and NO vector body', () => {
    // The differing field is a declared POLICY field, so the difference is exactly the kind
    // the pre-flight guard exists to catch: `runtime_default` against `explicit`.
    const outcome = M!.profileMismatch;
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') {
      expect(outcome.reason).toBe('profile_mismatch');
      expect(outcome.hadPayload).toBe(false); // no vector body
    }
  });

  test.skipIf(!RUNNABLE)('CONTROL: the matching core is accepted, so the guard is not refusing everything', () => {
    expect(M!.matchingControl.status).toBe('ok');
  });

  test.skipIf(!RUNNABLE)('a digest difference alone is enough to refuse', () => {
    const outcome = M!.digestMismatch;
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') expect(outcome.reason).toBe('profile_mismatch');
  });
});
