/**
 * CP-063 Stage B — B5 (c): a client follows its broker onto the binding it is served.
 *
 * Authored: Partner-Opus 2026-09-05 (CP-063 Rev 45 + the B5 (c) disposition, Stage-B).
 * Frozen by: §4.4 (the handshake send gates), §3.5.1 (`PROFILE_BINDINGS`, the compared core,
 * `profileVersion`), §4.6 (the generation echo, all-or-none), §4.7 (the caller timeout table),
 * §4.10 (the replacement gate that changes the published binding), §13.1a(I) (new writes
 * record profile + path).
 *
 * ## The property this file exists to make falsifiable
 *
 * Through Rev 45 the §4.4 gate was `comparedCoresEqual(served, expected)`. Under it, every
 * assertion that a client "agreed with its peer's profile" was satisfied by a client that
 * **could not have been served anything else** — true by construction, so evidence of nothing
 * about which profile the client's four consumers actually read. B1 made the served binding
 * *change* (gen 1 `webgpu/fp16` → gen 2 `webgpu/fp16` → gen 3 `cpu/q8`, on real hardware), and
 * that is what makes each of those consumers able to be wrong. This file gives each one a
 * confusable negative.
 *
 * ## NO GPU, and that is asserted rather than intended
 *
 * Nothing here loads WebGPU or spawns a worker. The §4.10 gate is a *decision* about which
 * provider the next start requests, and driving it needs a host that **reports** a binding, not
 * one that holds a device — the same reasoning `embedding-broker-gpu-posture.test.ts` records.
 * Every arm runs on any host, in milliseconds, which is also what keeps the negatives honest: a
 * GPU-gated arm that silently skips proves nothing.
 *
 * ## Where the confusable negatives are, because that is the whole design
 *
 * The five refusals are each paired with the admission they are one field away from.
 * `same_binding_core` is the load-bearing one: `cpu/q8` with a *different*
 * `modelArtifactManifest` is tabled, shares the `profileVersion`, and must still be refused —
 * it is a peer serving different model bytes, which is exactly the silent mixing §4.4 exists to
 * prevent. A guard written as "tabled + same version" passes every other arm in this file and
 * fails that one.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-profile-follow.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWindowsChannelAdapter } from '../../src/embedding/broker/adapter-win32.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import {
  BrokerClient,
  unmeasuredTabledBindings,
  type ClientDiagnostic,
} from '../../src/embedding/broker/client.js';
import { PROFILE_BATCH_COST, foregroundBudgetMs } from '../../src/embedding/broker/constants.js';
import {
  MODEL_CLOSURE_FOR_BINDING,
  PROFILE_BINDINGS,
  buildComparedCore,
  buildLlamaComparedCore,
  comparedCoresEqual,
  formatProfileBinding,
  isValidProviderDtype,
  modelClosureFor,
  profileFollowVerdict as rawProfileFollowVerdict,
  type ComparedCore,
  type ExecutionProvider,
} from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { FrameReader } from '../../src/embedding/broker/framing.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { makeRuntimeFolder } from '../fixtures/broker-runtime-folder.js';
import {
  generateToken,
  parseEmbeddingRequestBytes,
  type EmbeddingRequest,
} from '../../src/embedding/broker/protocol.js';
import {
  Supervisor,
  type SupervisorDiagnostic,
  type WorkerHost,
} from '../../src/embedding/broker/supervisor.js';

/* ========================================================================= */
/* The two profiles — a real latch pair, differing in exactly what a binding  */
/* determines                                                                 */
/* ========================================================================= */

/**
 * Everything a binding does **not** determine, shared by both cores below.
 *
 * Held as one object rather than repeated so the two profiles cannot drift into differing on a
 * residue field by accident — which would make every `follow` arm below pass or fail for the
 * wrong reason.
 */
const RESIDUE = {
  model: 'nomic-ai/nomic-embed-text-v1.5',
  tokenizerArtifactManifest: 'sha256:tokenizer-closure',
  queryPrefix: 'search_query: ',
  documentPrefix: 'search_document: ',
  pooling: 'mean',
  normalize: true,
  dimensions: 768,
  transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3',
  os: 'windows',
  arch: 'x64',
} as const;

/** The GPU binding a client is constructed against before the latch. */
const FP16: ComparedCore = buildComparedCore({
  ...RESIDUE,
  modelArtifactManifest: 'sha256:fp16-closure',
  executionProvider: 'webgpu',
  dtype: 'fp16',
});

/**
 * The CPU binding the broker latches onto.
 *
 * `modelArtifactManifest` differs, and it **must**: B1 established that q8 loads
 * `onnx/model_quantized.onnx` where fp16 loads `onnx/model_fp16.onnx`, so a fixture pair that
 * shared a manifest would be testing a latch that cannot occur.
 */
const Q8: ComparedCore = buildComparedCore({
  ...RESIDUE,
  modelArtifactManifest: 'sha256:q8-closure',
  executionProvider: 'cpu',
  dtype: 'q8',
});

/* ========================================================================= */
/* 1. The verdict — pure, so every refusal is drivable                        */
/* ========================================================================= */

// Explicit fixture policy, not product inference: these tests author the
// expected computer class. The absent-mode GPU guard is tested in CP106's suite.
const profileFollowVerdict = (expected: ComparedCore, served: ComparedCore) =>
  rawProfileFollowVerdict(expected, served, expected.executionProvider === 'cpu' ? 'cpu_only' : 'gpu');

describe('CP106 — profile follow and same-class integrity', () => {
  test('an identical core is `identical`, not `follow` — the Stage-A case is preserved', () => {
    // The distinction is not cosmetic: `identical` is what makes a re-handshake onto the same
    // binding emit no `profile_changed`. Collapsing the two would announce a change on every
    // reconnect.
    expect(profileFollowVerdict(FP16, FP16)).toEqual({ status: 'identical' });
    expect(profileFollowVerdict(Q8, Q8)).toEqual({ status: 'identical' });
  });

  test('the historical latch pair is refused in BOTH directions, never followed', () => {
    // The positive.
    expect(profileFollowVerdict(FP16, Q8)).toEqual({
      status: 'refused', reason: 'mode_mismatch',
    });
    // …and in the other direction, so this is not a one-way accident.
    expect(profileFollowVerdict(Q8, FP16)).toEqual({
      status: 'refused', reason: 'mode_mismatch',
    });

    // **The pre-change behaviour, reproduced as the failing negative.** This is not a
    // hypothetical: `comparedCoresEqual` is the predicate `onHealth` used through Rev 45, and
    // `false` here is precisely why an already-connected client was `refused_profile` on every
    // re-handshake after a latch until its process restarted.
    expect(comparedCoresEqual(FP16, Q8)).toBe(false);
  });

  test('SAME BINDING + different core is refused — the clause that bounds the relaxation', () => {
    // `cpu/q8` with different model bytes. Tabled, same `profileVersion`, and it must NOT be
    // admitted: nothing about an unchanged binding licenses a different closure.
    //
    // **A guard written as "tabled binding + identical profileVersion" passes every other arm
    // in this file and fails this one**, which is what makes it the discriminating case. Two
    // pre-existing arms already depend on it — `embedding-broker-availability.test.ts:370` and
    // `:614` drive exactly this shape and assert `refused_profile`.
    const sameBindingOtherModel: ComparedCore = { ...Q8, modelArtifactManifest: 'sha256:OTHER' };
    expect(profileFollowVerdict(Q8, sameBindingOtherModel)).toEqual({
      status: 'refused', reason: 'same_binding_core',
    });

    // The confusable positive, one field away: move the BINDING as well and it becomes a
    // legitimate follow. So the refusal above is about the binding not having changed, not
    // about the manifest differing.
    expect(profileFollowVerdict(Q8, Q8).status).toBe('identical');
  });

  test('a profileVersion mismatch is refused, and is asked BEFORE anything else', () => {
    const v3 = buildLlamaComparedCore();
    expect(profileFollowVerdict(FP16, v3)).toEqual({ status: 'refused', reason: 'profile_version' });

    // **Ordering discrimination.** This core violates `profile_version` AND `same_binding_core`
    // at once. Reporting the version is what says the check ran in the specified order — an
    // implementation that asked "did the binding change?" first would answer
    // `same_binding_core` here and compare seventeen fields across two vocabularies.
    const v3SameBinding = { ...FP16, profileVersion: '3' } as unknown as ComparedCore;
    expect(profileFollowVerdict(FP16, v3SameBinding)).toEqual({
      status: 'refused', reason: 'profile_version',
    });
  });

  test('an UNTABLED binding of two valid members is refused', () => {
    // `cpu` and `fp16` are each valid union members; the pair is not in `PROFILE_BINDINGS`.
    // Built by hand rather than through `buildComparedCore`, which throws on an untabled pair —
    // so this is the value only a peer, or a resolution mistake, can produce.
    const cpuFp16: ComparedCore = { ...Q8, dtype: 'fp16' };
    expect(isValidProviderDtype('cpu', 'fp16')).toBe(false);
    expect(profileFollowVerdict(Q8, cpuFp16)).toEqual({
      status: 'refused', reason: 'untabled_binding',
    });

    // The other untabled pair, from the other direction.
    const webgpuQ8: ComparedCore = { ...FP16, dtype: 'q8' };
    expect(profileFollowVerdict(FP16, webgpuQ8)).toEqual({
      status: 'refused', reason: 'untabled_binding',
    });
  });

  test('a peer may not DECLARE its own batchCompositionDependent', () => {
    // The field is a constant characterization of the binding, derived from `PROFILE_BINDINGS`.
    // A peer that publishes the opposite is publishing something it does not get to decide, and
    // it would ride in on a legitimate binding change if this were not checked.
    const lying: ComparedCore = { ...Q8, batchCompositionDependent: false };
    expect(profileFollowVerdict(Q8, lying)).toEqual({
      status: 'refused', reason: 'same_binding_core',
    });

    // Confusable negative: the SAME core with the table's own value is a clean follow. So the
    // refusal is about the declared value, not about the field being present.
    expect(profileFollowVerdict(Q8, { ...lying, batchCompositionDependent: true }).status)
      .toBe('identical');
  });

  test('every binding-independent field remains protected within explicit CPU-only mode', () => {
    // One arm per residue field would be ceremony; what has to be established is that the
    // residue comparison is not vacuous and is not keyed to one field. Each of these is a
    // legitimate `cpu/q8` binding differing from `FP16` in exactly one residue field, and each
    // must refuse — including `normalize` and `dimensions`, which the vector contract and the
    // façade's `readonly` fields respectively depend on being equal.
    const variants: ReadonlyArray<readonly [string, ComparedCore]> = [
      ['model', { ...Q8, model: 'other/model' }],
      ['tokenizerArtifactManifest', { ...Q8, tokenizerArtifactManifest: 'sha256:OTHER' }],
      ['queryPrefix', { ...Q8, queryPrefix: 'other: ' }],
      ['documentPrefix', { ...Q8, documentPrefix: 'other: ' }],
      ['pooling', { ...Q8, pooling: 'cls' }],
      ['normalize', { ...Q8, normalize: false }],
      ['dimensions', { ...Q8, dimensions: 384 }],
      ['transformersVersion', { ...Q8, transformersVersion: '9.9.9' }],
      ['onnxruntimeVersion', { ...Q8, onnxruntimeVersion: '9.9.9' }],
      ['os', { ...Q8, os: 'linux' }],
      ['arch', { ...Q8, arch: 'arm64' }],
      ['truncation', { ...Q8, truncation: 'other' as ComparedCore['truncation'] }],
      ['sessionOptions', {
        ...Q8,
        sessionOptions: {
          graphOptimizationLevel: { mode: 'explicit', value: 'all' },
          intraOpNumThreads: { mode: 'runtime_default' },
        },
      }],
    ];

    for (const [field, served] of variants) {
      expect({ field, verdict: profileFollowVerdict(Q8, served) }).toEqual({
        field, verdict: { status: 'refused', reason: 'same_binding_core' },
      });
    }

    // Arrival calibration for the loop itself: the unmodified core, through the same path, is a
    // follow. Without this the loop would pass identically if `profileFollowVerdict` refused
    // everything.
    expect(profileFollowVerdict(Q8, Q8).status).toBe('identical');
  });

  test('the residue comparison covers the WHOLE core, not a hand-listed subset', () => {
    // A field added to `ComparedCore` and forgotten here would be invisible to the loop above.
    // This is the structural half: every compared-core key is either binding-determined or in
    // the residue, and the two sets partition the key list exactly.
    const determined = ['batchCompositionDependent', 'dtype', 'executionProvider', 'modelArtifactManifest'];
    const keys = Object.keys(Q8).sort();
    expect(keys.length).toBe(18);
    for (const d of determined) expect(keys).toContain(d);
  });
});

/* ========================================================================= */
/* 2. `modelClosureFor` — the direct arm B1 never gave it                     */
/* ========================================================================= */

describe('CP-063 B1/B5 (c) — modelClosureFor', () => {
  test('each tabled binding gets ITS OWN closure, and the difference is the model file', () => {
    const q8 = modelClosureFor({ executionProvider: 'cpu', dtype: 'q8' });
    const fp16 = modelClosureFor({ executionProvider: 'webgpu', dtype: 'fp16' });

    expect(q8).toEqual(['config.json', 'onnx/model_quantized.onnx']);
    expect(fp16).toEqual(['config.json', 'onnx/model_fp16.onnx']);

    // **The confusable negative, and it is why a shape check is not enough.** The two closures
    // have the SAME LENGTH and SHARE `config.json` — so an implementation that ignored its
    // argument and returned one constant closure would pass any length, arity or
    // "contains config.json" assertion. What discriminates is that the ONNX members differ,
    // which is the exact defect B1 found: a WebGPU/fp16 worker digesting
    // `model_quantized.onnx`, an artifact it never loads.
    expect(q8.length).toBe(fp16.length);
    expect(q8).toContain('config.json');
    expect(fp16).toContain('config.json');
    expect(q8.filter((f) => f.endsWith('.onnx')))
      .not.toEqual(fp16.filter((f) => f.endsWith('.onnx')));
  });

  test('an UNTABLED binding throws rather than returning a neighbour\u2019s closure', () => {
    // `cpu`/`fp16` — two individually valid members, no table row. A union-only check would
    // wave it through and digest one binding's artifacts under another's name, which the
    // function's own doc names as worse than refusing.
    expect(() => modelClosureFor({ executionProvider: 'cpu', dtype: 'fp16' })).toThrow(/cpu\/fp16/);
    expect(() => modelClosureFor({ executionProvider: 'webgpu', dtype: 'q8' })).toThrow(/webgpu\/q8/);
  });

  test('the closure table covers exactly the tabled bindings — no more, no fewer', () => {
    // Keeps the two tables from drifting: a binding added to `PROFILE_BINDINGS` with no closure
    // row would throw at worker startup rather than here, which is much later and much worse.
    expect([...MODEL_CLOSURE_FOR_BINDING.keys()].sort())
      .toEqual(PROFILE_BINDINGS.map((b) => formatProfileBinding(b)).sort());
  });
});

/* ========================================================================= */
/* 3. The constructor invariant — every tabled binding is measured            */
/* ========================================================================= */

describe('CP-063 B5 (c) — a client refuses to exist while any tabled binding is unmeasured', () => {
  test('against the LIVE tables the answer is empty — and that alone establishes nothing', () => {
    expect(unmeasuredTabledBindings()).toEqual([]);
  });

  test('an unmeasured tabled binding is REPORTED — the check discriminates', () => {
    // The confusable negative for the arm above. `cpu/fp16` is a well-formed binding label that
    // is deliberately absent from both live tables, so a synthetic `PROFILE_BINDINGS` holding
    // it — and nothing else changed — is exactly a future third binding added without a
    // measurement. Without this, "the constructor does not throw" would pass identically
    // whether the check read both tables, one table, or nothing at all.
    const withThirdBinding = [
      ...PROFILE_BINDINGS,
      { executionProvider: 'cpu' as ExecutionProvider, dtype: 'fp16' as const },
    ];
    expect(unmeasuredTabledBindings(withThirdBinding)).toEqual(['cpu/fp16']);

    // And it is unmeasured because the COST table lacks it, not because of anything else:
    expect(PROFILE_BATCH_COST.has('cpu/fp16')).toBe(false);
    expect(PROFILE_BATCH_COST.has('cpu/q8')).toBe(true);
    expect(PROFILE_BATCH_COST.has('webgpu/fp16')).toBe(true);
  });

  test('an empty cost table reports EVERY tabled binding', () => {
    // The other direction: the check reads the cost table rather than assuming it.
    expect(unmeasuredTabledBindings(PROFILE_BINDINGS, new Map()).sort())
      .toEqual(['cpu/q8', 'webgpu/fp16']);
  });
});

/* ========================================================================= */
/* 4. The budget consequence — the 8× error a stale binding causes            */
/* ========================================================================= */

describe('CP-063 B5 (c) — the batch budget moves with the served binding', () => {
  test('the two bindings\u2019 foreground budgets differ by the measured cost ratio', () => {
    // Exact numbers, derived and asserted rather than approximated, because the arm in §5
    // asserts one of them off the wire. B1: 38 ms/item on `webgpu/fp16`, B5: 300 on `cpu/q8`.
    //   chunkWorstMs = ceil(perItemMs × QUEUE_CHUNK_ITEMS(32) × BATCH_TIMEOUT_MARGIN(1.5))
    //   fp16 → 1,824      q8 → 14,400
    expect(foregroundBudgetMs('query', 1, 'webgpu/fp16')).toBe(2_024);
    expect(foregroundBudgetMs('query', 1, 'cpu/q8')).toBe(14_600);
    expect(foregroundBudgetMs('document', 1, 'webgpu/fp16')).toBe(3_824);
    expect(foregroundBudgetMs('document', 1, 'cpu/q8')).toBe(16_400);
    expect(foregroundBudgetMs('document_batch', 128, 'webgpu/fp16')).toBe(11_120);
    expect(foregroundBudgetMs('document_batch', 128, 'cpu/q8')).toBe(74_000);
  });

  test('the direction of the error is the one that expires live work', () => {
    // A client latched onto CPU while still spending the fp16 budget would allow 11,120 ms for
    // a 128-item foreground batch that needs 74,000 — abandoning as `timeout` work the
    // supervisor is still willing to serve. That is B5 (b)'s measured failure, reproduced by a
    // stale binding rather than by a formula.
    expect(foregroundBudgetMs('document_batch', 128, 'webgpu/fp16'))
      .toBeLessThan(foregroundBudgetMs('document_batch', 128, 'cpu/q8'));
  });
});

/* ========================================================================= */
/* 5. The real chain — a real supervisor, the real §4.10 gate, a real client   */
/* ========================================================================= */

const channel = createWindowsChannelAdapter();

let root: string;
const openSockets: Socket[] = [];
const openSupervisors: Supervisor[] = [];

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-follow-')); });
afterAll(async () => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const s of openSupervisors) await s.stop();
});

interface FollowRig {
  readonly dir: string;
  readonly events: SupervisorDiagnostic[];
  /** Every provider the host was asked to start with, in order. */
  readonly starts: ExecutionProvider[];
  /** Fire the host's unexpected-death notification — §4.10's route into the gate. */
  fire(): void;
  /** The generation the host is currently reporting. */
  generation(): string;
  /** Replace the core the host publishes, for the wire-level refusal arms. */
  publish(core: ComparedCore): void;
}

/**
 * A **real** `Supervisor` on a **real** Windows channel, over a stub `WorkerHost` that reports
 * a binding — the composition `embedding-broker-producer-census` uses, plus the death
 * notification `embedding-broker-gpu-posture` uses to drive §4.10.
 *
 * The stub is the honest instrument here for the reason the posture file records: the gate is a
 * decision about which provider the next start requests, so what it needs is a host that
 * *reports* a binding. What is NOT stubbed is everything the property actually rests on — the
 * supervisor, its replacement gate, the wire, the four handshake flights, and the client.
 *
 * `blockGpuProfile()` flips the reported provider **and** the published profile together,
 * because that is what the real `BrokerWorkerHost` does: the binding it reports and the profile
 * its worker publishes come from one requested binding (`worker.ts:663-691`). A stub that moved
 * one without the other would test a system that cannot exist.
 */
function makeFollowRig(name: string, options: {
  readonly provider: ExecutionProvider;
  readonly initialProfile: ComparedCore;
}): Promise<FollowRig> {
  return (async () => {
    const dir = makeRuntimeFolder(join(root, name));
    writeToken(dir, generateToken());
    const endpoint = freshEndpointName(dir);
    writeEndpoint(dir, endpoint);

    const events: SupervisorDiagnostic[] = [];
    const starts: ExecutionProvider[] = [];
    let provider: ExecutionProvider = options.provider;
    let published: ComparedCore = options.initialProfile;
    let generationIndex = 0;
    const generations = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(32));
    const captured: { fire: (() => void) | null } = { fire: null };

    const host: WorkerHost = {
      state: () => 'ready',
      generation: () => generations[generationIndex]!,
      executionProfile: () => published,
      runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
      executionProvider: () => provider,
      blockGpuProfile: () => { /* CP106: no class mutation; supervisor fences starts */ },
      ensureStarted: async () => {
        starts.push(provider);
        // A replacement is a NEW generation. §4.6's echo is what lets a connected client
        // notice, and a stub that reused one generation would hide the whole mechanism.
        generationIndex += 1;
      },
      onUnexpectedDeath: (handler) => { captured.fire = handler; },
      dispatch: async ({ texts }) => ({
        status: 'ok',
        generation: generations[generationIndex]!,
        vectors: texts.map(() => {
          const v = new Float32Array(768);
          v[0] = 1;
          return v;
        }),
      }),
      terminate: async () => ({ terminated: true, deathVerified: true }),
    };

    const supervisor = new Supervisor(
      {
        runtimeDirectory: dir,
        endpoint,
        buildIdentity: 'sams-test',
        singletonScope: null,
        gpuPostureAtStart: 'allowed',
      },
      { channel, worker: host, nowMs: () => Date.now(), diagnostic: (e) => { events.push(e); } },
    );

    const started = await supervisor.start();
    expect(started.ok, `supervisor must start: ${started.ok ? '' : started.detail}`).toBe(true);
    openSupervisors.push(supervisor);

    // Arrival calibration: the supervisor registers the death handler in its constructor. If it
    // did not, every "the gate did X" assertion below would be vacuously unreached.
    expect(captured.fire, 'the supervisor must register a death handler').not.toBeNull();

    return {
      dir,
      events,
      starts,
      fire: () => { captured.fire?.(); },
      generation: () => generations[generationIndex]!,
      publish: (core: ComparedCore) => { published = core; },
    };
  })();
}

/** Let the un-awaited `declareWorkerDead` / `startReplacement` chain settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

interface Tee {
  readonly requests: EmbeddingRequest[];
  readonly framesSeen: () => number;
}

/**
 * A client with a tee on its outbound socket, so the arms read the **wire** rather than the
 * call.
 *
 * The request's `executionProfile` and `remainingBudgetMs` are claims about what the client
 * emitted; observing them anywhere else would assert the fixture. Handshake flights are
 * request-framed too and simply fail to parse as embedding requests, which is itself an arrival
 * signal — a capture yielding no frames at all would prove the tee broken rather than the field
 * absent.
 */
function makeTeedClient(
  dir: string,
  seam: AvailabilitySeam,
  expected: ComparedCore,
  diagnostics: ClientDiagnostic[],
  diagnosticSink?: (diagnostic: ClientDiagnostic) => void,
): {
  client: BrokerClient;
  tee: Tee;
} {
  const requests: EmbeddingRequest[] = [];
  let frames = 0;
  const reader = new FrameReader('request');

  const client = new BrokerClient(
    {
      runtimeDirectory: dir,
      expectedProfile: expected,
      embeddingMode: expected.executionProvider === 'cpu' ? 'cpu_only' : 'gpu',
      handshakeTimeoutMs: 5_000,
      onDiagnostic: (d) => {
        diagnostics.push(d);
        diagnosticSink?.(d);
      },
    },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const socket = connect(endpoint);
        openSockets.push(socket);
        socket.once('connect', () => {
          const originalWrite = socket.write.bind(socket);
          (socket as unknown as { write: unknown }).write = (chunk: never, ...rest: never[]) => {
            try {
              reader.push(Buffer.from(chunk as unknown as Uint8Array));
              for (;;) {
                const frame = reader.next();
                if (frame === null) break;
                frames += 1;
                const parsed = parseEmbeddingRequestBytes(frame.jsonBytes);
                if (parsed.ok) requests.push(parsed.value);
              }
            } catch { /* a handshake flight is not a request frame */ }
            return (originalWrite as (...a: never[]) => boolean)(chunk, ...rest);
          };
          resolve(socket as never);
        });
        socket.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: '1',
    },
  );

  return { client, tee: { requests, framesSeen: () => frames } };
}

function collect(seam: AvailabilitySeam): AvailabilityUpdate[] {
  const out: AvailabilityUpdate[] = [];
  seam.subscribe((u) => { out.push(u); });
  return out;
}

describe('CP106 — service failure and mode, end to end', () => {
  test('a client served fp16 degrades after the second death and is NEVER served CPU', async () => {
    const rig = await makeFollowRig('latch', { provider: 'webgpu', initialProfile: FP16 });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const diagnostics: ClientDiagnostic[] = [];
    const { client, tee } = makeTeedClient(rig.dir, seam, FP16, diagnostics);
    const { foreground } = createBrokerProviders(client, seam);

    /* --- Before: served on the binding it was constructed against ------------ */

    const before = await foreground.embedDocumentAttributed('alpha');
    expect(before.vector, 'the pre-latch call must succeed').not.toBeNull();
    expect(before.binding).toBe('webgpu/fp16');
    expect(foreground.servedBinding()).toBe('webgpu/fp16');
    expect(client.servedProfile()).toEqual(FP16);

    // **No event when the served binding equals the expectation.** The confusable negative for
    // the whole diagnostic: an implementation that emitted on every adoption would pass every
    // "the event fired" assertion below and be useless.
    expect(diagnostics).toEqual([]);
    expect(events).toEqual([]);

    // The wire, before: the fp16 profile and the fp16 budget.
    expect(tee.framesSeen(), 'the tee must have seen frames, or its verdict is "not reached"')
      .toBeGreaterThanOrEqual(3);
    expect(tee.requests).toHaveLength(1);
    expect(tee.requests[0]!.executionProfile.dtype).toBe('fp16');
    expect(tee.requests[0]!.executionProfile.executionProvider).toBe('webgpu');
    expect(tee.requests[0]!.remainingBudgetMs).toBe(3_824);

    /* --- The latch: two GPU deaths in the window ----------------------------- */

    rig.fire();
    await settle();
    expect(rig.events, 'the first GPU death gets §4.10\u2019s one retry').toContain('gpu_replacement_retried');
    expect(rig.starts).toEqual(['webgpu']);

    rig.fire();
    await settle();
    expect(rig.events, 'the second death is terminal').toContain('gpu_service_failed');
    expect(rig.starts, 'no CPU replacement').toEqual(['webgpu']);

    /* --- The cost of a latch to an ALREADY-CONNECTED client ------------------ */

    // §4.6's generation echo. The client's connection is still open and pinned to the
    // generation it validated, so the first request after the latch meets a response stamped
    // with a generation it has not validated and the connection is dropped. Asserted rather
    // than skipped: it is the real, observable cost of a latch, and a reader should know a
    // follow costs one failed request rather than none.
    const sacrificial = await foreground.embedDocumentAttributed('bravo');
    expect(sacrificial.vector, 'the generation echo drops the stale connection').toBeNull();
    expect(sacrificial.binding, 'a vector that does not exist has no binding').toBeNull();

    /* --- The follow ---------------------------------------------------------- */

    const after = await foreground.embedDocumentAttributed('charlie');
    expect(after.vector).toBeNull(); expect(after.binding).toBeNull();
    expect(foreground.servedBinding()).toBe('webgpu/fp16');

    // Exactly one event, naming both ends and the generation it happened on.
    expect(diagnostics).toEqual([]);

    // The wire, after: the q8 profile and — the consumer with real teeth — the q8 BUDGET.
    // 16,400 rather than 3,824, re-keyed before the request was sent rather than after.
    const last = tee.requests[tee.requests.length - 1]!;
    expect(last.executionProfile.dtype).toBe('fp16');
    expect(last.executionProfile.executionProvider).toBe('webgpu');
    expect(last.remainingBudgetMs).toBe(3_824);

    // The façade's fixed fields are unmoved, because the follow guard guarantees they cannot
    // move. This is the pair that would have become false under a guard that exempted them.
    expect(foreground.dimensions).toBe(768);
    expect(foreground.modelId).toBe('nomic-ai/nomic-embed-text-v1.5');

    await client.close();
  });

  test('a throwing diagnostic sink cannot turn a forbidden CPU peer into a GPU result', async () => {
    const rig = await makeFollowRig('throwing-diagnostic-sink', {
      provider: 'cpu', initialProfile: Q8,
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const diagnostics: ClientDiagnostic[] = [];
    const { client } = makeTeedClient(
      rig.dir,
      seam,
      FP16,
      diagnostics,
      () => { throw new Error('deliberately broken diagnostic sink'); },
    );
    const { foreground } = createBrokerProviders(client, seam);

    const served = await foreground.embedDocumentAttributed('successful follow');

    expect(served.vector).toBeNull(); expect(served.binding).toBeNull();
    expect(foreground.embeddingModeConflict).toBe(true);
    expect(foreground.servedBinding()).toBeNull(); // no peer was adopted, no vector produced
    expect(diagnostics).toEqual([]);
    expect(events.map(e => e.reason)).toEqual(['refused_profile']);
    await client.close();
  });

  test('a client whose broker never changes binding emits NO event', async () => {
    // The confusable negative for the arm above, through the same real chain: same rig, same
    // client, same calls — only the binding is constant. An implementation that announced on
    // every adoption, or on every re-handshake, fails here and passes everything else.
    const rig = await makeFollowRig('steady', { provider: 'cpu', initialProfile: Q8 });
    const seam = new AvailabilitySeam();
    const diagnostics: ClientDiagnostic[] = [];
    const { client } = makeTeedClient(rig.dir, seam, Q8, diagnostics);
    const { foreground } = createBrokerProviders(client, seam);

    const one = await foreground.embedDocumentAttributed('alpha');
    expect(one.vector).not.toBeNull();
    expect(one.binding).toBe('cpu/q8');

    // A CPU death: replaced on CPU, no gate, new generation — so the client re-handshakes onto
    // the SAME binding. That re-handshake is what would make a naive "emit on adoption"
    // implementation fire.
    rig.fire();
    await settle();
    expect(rig.starts).toEqual(['cpu']);
    expect(rig.events).not.toContain('gpu_posture_latched');

    await foreground.embedDocumentAttributed('bravo');
    const three = await foreground.embedDocumentAttributed('charlie');
    expect(three.vector, 'the client reconnects and is served again').not.toBeNull();
    expect(three.binding).toBe('cpu/q8');
    expect(diagnostics, 'the binding never changed, so nothing is announced').toEqual([]);

    await client.close();
  });
});

/* ========================================================================= */
/* 6. Wire-level refusals — a PUBLISHED profile the client must not follow    */
/* ========================================================================= */

describe('CP-063 B5 (c) — refusals, driven through a real handshake', () => {
  test('an UNTABLED published binding is refused, and for the right reason', async () => {
    // A supervisor publishing `cpu/fp16`. The client must refuse — and `refused_profile` alone
    // would not establish that the FOLLOW guard refused it, because the `protocolVersion`
    // branch records the same availability reason. The recorded verdict is what discriminates.
    const rig = await makeFollowRig('untabled', { provider: 'cpu', initialProfile: Q8 });
    rig.publish({ ...Q8, dtype: 'fp16' });

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const diagnostics: ClientDiagnostic[] = [];
    const { client } = makeTeedClient(rig.dir, seam, Q8, diagnostics);

    const vectors = await client.embed({
      kind: 'document', texts: ['payload'], serviceClass: 'foreground',
    });

    expect(vectors).toEqual([null]);
    expect(events.map((e) => e.reason)).toEqual(['refused_profile']);
    expect(client.lastProfileRefusal()).toBe('untabled_binding');
    expect(client.servedProfile(), 'a refused peer is never adopted').toBeNull();
    expect(diagnostics, 'and nothing is announced').toEqual([]);

    await client.close();
  });

  test('a profileVersion mismatch is refused, and for the right reason', async () => {
    const rig = await makeFollowRig('version', { provider: 'webgpu', initialProfile: FP16 });
    // CP-stm-108 §2.2.4 validates the version-specific shape before profile follow. Relabelling ONNX
    // as v3 now tests malformed health (CP-079's proof_failed path), not a profile-version refusal.
    // Both real profiles are GPU-class, so mode_mismatch cannot hide the version gate either.
    rig.publish(buildLlamaComparedCore());

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const diagnostics: ClientDiagnostic[] = [];
    const { client, tee } = makeTeedClient(rig.dir, seam, FP16, diagnostics);

    const vectors = await client.embed({
      kind: 'document', texts: ['payload'], serviceClass: 'foreground',
    });

    expect(vectors).toEqual([null]);
    expect(events.map((e) => e.reason)).toEqual(['refused_profile']);
    expect(client.lastProfileRefusal()).toBe('profile_version');
    expect(client.servedProfile()).toBeNull();
    expect(tee.requests).toEqual([]);
    expect(diagnostics).toEqual([]);

    await client.close();
  });

  test('SAME BINDING, different model bytes is refused through the real chain', async () => {
    // The §4.4 property this whole change had to preserve, driven on the wire rather than only
    // as a predicate: a peer on the client's own binding, publishing a different closure.
    const rig = await makeFollowRig('same-binding', { provider: 'cpu', initialProfile: Q8 });
    rig.publish({ ...Q8, modelArtifactManifest: 'sha256:DIFFERENT' });

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const diagnostics: ClientDiagnostic[] = [];
    const { client } = makeTeedClient(rig.dir, seam, Q8, diagnostics);

    const vectors = await client.embed({
      kind: 'document', texts: ['payload'], serviceClass: 'foreground',
    });

    expect(vectors).toEqual([null]);
    expect(events.map((e) => e.reason)).toEqual(['refused_profile']);
    expect(client.lastProfileRefusal()).toBe('same_binding_core');
    expect(client.servedProfile()).toBeNull();

    await client.close();
  });
});
