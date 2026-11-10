/**
 * Tests — CP-063 §9.1 item 20: the broker-private availability event contract.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35/36 dispositions, Stage-A pass 4).
 *
 * §9.1 item 20: every completed non-`ok` broker outcome — including `model_unavailable`, every other
 * §4.6 reason, connection failure, and a refused profile — emits exactly one typed
 * broker-private availability event. A successful embedding emits none. Assert
 * `availability.ts` and the client/provider façade import no CP-062 health singleton and
 * produce no mirror, toast, `semantic_unavailable` metadata, or operational-log write.
 * Separately plant an incompatible occupant at the health symbol and require
 * `validateEmbeddingHealthSingleton()` to fail the **worker** loudly before provider
 * construction; the ordinary compatible control must construct."*
 *
 * ## What is ALREADY covered elsewhere, cited rather than duplicated
 *
 * - **Success emits none** — `embedding-broker-account-boundary.test.ts` arm 9(4)(a), and
 *   again in `embedding-broker-producer-census.test.ts`. Re-asserted here once, because it is
 *   the paired half of "every failure emits exactly one" and the pair is what has meaning.
 * - **Absent / truncated / malformed token records → one event** — account-boundary arm
 *   9(4)(c), which drives *both* the supervisor and client fail-closed paths.
 * - **`availability.ts` imports no CP-062 health singleton, and the client path acquires no
 *   realm guard** — `embedding-broker-supervisor-purity.test.ts`, statically and at runtime.
 *
 * **What was missing, and is added here:** the seven §4.6 wire reasons each driven to the
 * client through a real handshake; `refused_profile`; connection failure; the no-side-effect
 * assertion; and the health-carrier arm.
 *
 * ## The instrument: a server that actually PROVES, not a squatter
 *
 * Account-boundary arm 9(4)(d) uses a fake server that fails `proof_s` on purpose, so the
 * client never reaches `ready` and no request is ever sent. That cannot reach a wire failure
 * reason at all. This file therefore builds a **proving** fake server: it holds the real `T`,
 * completes all four §4.4 flights, publishes a `ready` health object, and only then answers
 * the request with a reason of the arm's choosing.
 *
 * That is the only way to drive `queue_full`, `timeout`, `worker_failed` and their siblings
 * through the client's *real* path — a stub worker behind a real supervisor can produce some
 * of them, but not all, and not deterministically.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-availability.test.ts
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { releaseTestWorker } from '../fixtures/embedding-broker/release-test-worker.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AvailabilitySeam,
  BrokerRealmMirror,
  brokerRealmReason,
  type AvailabilityReason,
  type AvailabilityUpdate,
  type RealmAvailabilityHooks,
} from '../../src/embedding/broker/availability.js';
import {
  FROZEN_TOAST_PAYLOADS,
  getEmbeddingAvailability,
  resetEmbeddingHealthForTests,
} from '../../src/core/embedding-health.js';
import { embeddingRecoveryClass } from '../../src/types.js';
import {
  BrokerClient,
  FOREGROUND_ESTABLISHMENT_PATIENCE_MS,
  type AutoStartConfig,
  type AutoStartOutcome,
} from '../../src/embedding/broker/client.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { FrameReader, encodeRequestFrame, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import {
  FAILURE_REASONS,
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  computeProof,
  encodeFailureHeader,
  encodeHandshakeServerProof,
  encodeHealthObject,
  encodeSupervisorBusy,
  encodeSuccessHeader,
  encodeVectorPayload,
  encodeWorkerRelease,
  generateNonce,
  generateToken,
  parseHandshakeClientHello,
  parseHandshakeClientProof,
  verifyProof,
  type FailureReason,
} from '../../src/embedding/broker/protocol.js';
import { buildCurrentIsolatedChildEnvironment, getCurrentIsolationLayout } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

const PROFILE: ComparedCore = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5',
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
});

/** A profile the client must REFUSE: one field differs, everything else is identical. */
const OTHER_PROFILE: ComparedCore = buildComparedCore({
  model: 'nomic-ai/nomic-embed-text-v1.5',
  modelArtifactManifest: 'sha256:DIFFERENT',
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
});

const GENERATION = 'a'.repeat(32);

let root: string;
const openSockets: Socket[] = [];
const openServers: Server[] = [];

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-avail-')); });
afterEach(() => { resetEmbeddingHealthForTests(); });
afterAll(async () => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const s of openServers) await new Promise<void>((r) => { s.close(() => { r(); }); });
});

/* ------------------------------------------------------------------------- */
/* A server that completes the real handshake, then answers as instructed      */
/* ------------------------------------------------------------------------- */

interface ProvingHealth {
  state: 'starting' | 'ready' | 'draining';
  executionProfile: ComparedCore | null;
  protocolVersion?: string;
  buildIdentity?: string;
}

interface ProvingServerOptions {
  /** What to answer a request with. `null` answers with a success frame. */
  readonly answer: FailureReason | null;
  /** Health published at flight 4. Defaults to a ready, matching-profile object. */
  readonly health?: ProvingHealth | (() => ProvingHealth);
  /** Delay flight 4 without delaying the proof flights. */
  readonly healthDelayMs?: number;
  /** Refuse at the real pre-handshake capacity seam. */
  readonly busy?: boolean;
  readonly onHealthSent?: () => void;
}

interface ProvingServer {
  readonly dir: string;
  /** Flights the server observed, so an arm is arrival-calibrated rather than assuming. */
  readonly observed: string[];
  readonly requestsSeen: () => number;
  /** Sockets accepted. One shared establishment opens exactly one; two independent
   *  `ensureConnected` paths open two. This is the discriminator for D-3 fix (b). */
  readonly connectionsSeen: () => number;
  /** Handshakes that completed all four §4.4 flights. */
  readonly handshakesSeen: () => number;
  readonly healthFramesSent: () => number;
  readonly republish: () => void;
}

async function startProvingServer(name: string, options: ProvingServerOptions): Promise<ProvingServer> {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken();
  writeToken(dir, token);
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);

  const observed: string[] = [];
  let requests = 0;
  let connections = 0;
  let handshakes = 0;
  let healthFrames = 0;

  const server = createServer((socket) => {
    connections += 1;
    if (options.busy === true) {
      socket.end(encodeResponseFrame(encodeSupervisorBusy()));
      return;
    }
    const reader = new FrameReader('request');
    let nonceC: string | null = null;
    let nonceS: string | null = null;
    let admitted = false;

    socket.on('data', (chunk) => {
      reader.push(Buffer.from(chunk));
      for (;;) {
        const frame = reader.next();
        if (frame === null) break;
        observed.push(frame.json);

        if (!admitted && nonceC === null) {
          // Flight 1 → flight 2. The server proves FIRST (§4.4).
          const hello = parseHandshakeClientHello(frame.json);
          if (!hello.ok) { socket.destroy(); return; }
          nonceC = hello.value.nonce_c;
          nonceS = generateNonce();
          socket.write(encodeResponseFrame(encodeHandshakeServerProof(
            nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS),
          )));
          continue;
        }

        if (!admitted) {
          // Flight 3 → flight 4.
          const proof = parseHandshakeClientProof(frame.json);
          if (!proof.ok
            || !verifyProof(token, PROOF_DOMAIN_CLIENT, nonceC!, nonceS!, proof.value.proof_c)) {
            socket.destroy();
            return;
          }
          admitted = true;
          handshakes += 1;
          const configured = typeof options.health === 'function'
            ? options.health()
            : options.health;
          const h = configured ?? { state: 'ready' as const, executionProfile: PROFILE };
          const sendHealth = (): void => {
            if (socket.destroyed) return;
            socket.write(encodeResponseFrame(encodeHealthObject({
              protocolVersion: h.protocolVersion ?? PROTOCOL_VERSION,
              buildIdentity: h.buildIdentity ?? 'sams-test',
              singletonScope: null,
              workerGeneration: GENERATION,
              state: h.state,
              executionProfile: h.executionProfile,
              // DERIVED from `state`, never supplied by an arm. §4.4 requires `runtimeFacts`
              // non-null exactly when `state` is `ready`, and null otherwise.
              runtimeFacts: h.state === 'ready'
                ? { nativeInferenceBuild: { resolution: 'manifest_resolved' } }
                : null,
            })));
            healthFrames += 1;
            options.onHealthSent?.();
          };
          if ((options.healthDelayMs ?? 0) > 0) {
            setTimeout(sendHealth, options.healthDelayMs);
          } else {
            sendHealth();
          }
          continue;
        }

        // An admitted request. Answer exactly as the arm instructed.
        requests += 1;
        const requestId = (JSON.parse(frame.json) as { requestId: string }).requestId;
        if (options.answer === null) {
          const vector = new Float32Array(768);
          vector[0] = 1;
          socket.write(encodeResponseFrame(
            encodeSuccessHeader(requestId, GENERATION, 1), encodeVectorPayload([vector]),
          ));
        } else {
          socket.write(encodeResponseFrame(encodeFailureHeader(requestId, GENERATION, options.answer)));
        }
      }
    });
    socket.on('error', () => { /* the arm's client may drop first */ });
  });

  openServers.push(server);
  await new Promise<void>((resolve) => { server.listen(endpoint, () => { resolve(); }); });
  return {
    dir,
    observed,
    requestsSeen: () => requests,
    connectionsSeen: () => connections,
    handshakesSeen: () => handshakes,
    healthFramesSent: () => healthFrames,
    republish: () => {
      writeToken(dir, token);
      writeEndpoint(dir, endpoint);
    },
  };
}

interface MakeClientOptions {
  readonly handshakeTimeoutMs?: number;
  readonly autoStart?: AutoStartConfig;
  readonly onElection?: () => void;
  readonly electionOutcome?: () => AutoStartOutcome;
  readonly onRepair?: () => void;
}

function makeClient(
  dir: string,
  seam: AvailabilitySeam,
  expected: ComparedCore = PROFILE,
  options: MakeClientOptions = {},
): BrokerClient {
  return new BrokerClient(
    {
      runtimeDirectory: dir,
      expectedProfile: expected,
      embeddingMode: expected.executionProvider === 'cpu' ? 'cpu_only' : 'gpu',
      handshakeTimeoutMs: options.handshakeTimeoutMs ?? 2_000,
    },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const socket = connect(endpoint);
        openSockets.push(socket);
        socket.once('connect', () => { resolve(socket as never); });
        socket.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: '1',
      ...(options.autoStart === undefined ? {} : {
        autoStart: options.autoStart,
        electOverride: async () => {
          options.onElection?.();
          return options.electionOutcome?.()
            ?? { status: 'failed' as const, detail: 'test must not elect' };
        },
        repairOverride: async () => {
          options.onRepair?.();
          return { status: 'not_repaired' as const, reason: 'test must not repair' };
        },
      }),
    },
  );
}

function waitingConfig(overrides: Partial<AutoStartConfig> = {}): AutoStartConfig {
  return {
    supervisorEntry: join(root, 'UNUSED-supervisor-main.ts'),
    workerEntry: join(root, 'UNUSED-worker.ts'),
    cacheRoot: join(root, 'UNUSED-cache'),
    buildIdentity: 'cp063-rev51-test',
    executionProvider: 'cpu',
    lockWaitMs: 100,
    startWaitMs: 600,
    startPollMs: 20,
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
    ...overrides,
  };
}

function collect(seam: AvailabilitySeam): AvailabilityUpdate[] {
  const out: AvailabilityUpdate[] = [];
  seam.subscribe((u) => { out.push(u); });
  return out;
}

/* ------------------------------------------------------------------------- */
/* Every §4.6 reason, exactly once                                            */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 20 — completed non-ok broker outcomes emit exactly one typed event', () => {
  test('the reason vocabulary under test is §4.6\'s COMPLETE set, not a sample', () => {
    // Enumerated from the source of truth rather than hand-listed, so a reason added to §4.6
    // without an arm here fails this test instead of being silently untested.
    expect([...FAILURE_REASONS].sort()).toEqual([
      'invalid_request', 'model_unavailable', 'profile_mismatch',
      'queue_full', 'timeout', 'unavailable', 'worker_failed',
    ]);
  });

  for (const reason of FAILURE_REASONS) {
    test(`wire reason \`${reason}\` → all-null and exactly one \`${reason}\` event`, async () => {
      const server = await startProvingServer(`reason-${reason}`, { answer: reason });
      const seam = new AvailabilitySeam();
      const events = collect(seam);
      const client = makeClient(server.dir, seam);

      const vectors = await client.embed({
        kind: 'document', texts: ['payload'], serviceClass: 'foreground',
      });

      // DD-18: a same-length all-null array, never a partial shape.
      expect(vectors).toEqual([null]);
      // Arrival calibration: the server genuinely completed the handshake and saw the
      // request, so this is a REFUSAL rather than a peer that was never reached.
      expect(server.requestsSeen()).toBe(1);
      expect(server.observed.length).toBeGreaterThanOrEqual(3);
      // Exactly one event, carrying exactly the wire reason.
      expect(events.map((e) => e.reason)).toEqual([reason]);

      await client.close();
    });
  }

  test('POSITIVE CONTROL — a successful embedding emits NO event', async () => {
    // The paired half. Without it, "exactly one event on failure" would pass on a client
    // that emitted an event on every call, success included.
    const server = await startProvingServer('reason-success', { answer: null });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    const vectors = await client.embed({
      kind: 'document', texts: ['payload'], serviceClass: 'foreground',
    });

    expect(vectors).toHaveLength(1);
    expect(vectors[0]).not.toBeNull();
    expect(server.requestsSeen()).toBe(1);
    expect(events).toEqual([]);
    await client.close();
  });
});

describe('CP-063 §9.1 item 20 — the two conditions that never reach the wire', () => {
  test('connection failure → exactly one `unreachable`', async () => {
    // Nothing is listening: records exist, but no endpoint answers. This is decided
    // client-side before any response, so it has no §4.6 reason.
    const dir = join(root, 'no-listener');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeToken(dir, generateToken());
    writeEndpoint(dir, freshEndpointName(dir));

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(dir, seam);

    const vectors = await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' });
    expect(vectors).toEqual([null]);
    expect(events.map((e) => e.reason)).toEqual(['unreachable']);
    await client.close();
  });

  test('a refused profile → exactly one `refused_profile`, and NO text is sent', async () => {
    // Health is reached and mutually proven, but the profile does not match. §4.4: the client
    // sends no text. Distinct from `profile_mismatch`, which is the worker's answer to a
    // request already sent — so the discriminating observation is that the server saw the
    // handshake and *no request at all*.
    const server = await startProvingServer('refused-profile', {
      answer: null,
      health: { state: 'ready', executionProfile: OTHER_PROFILE },
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    const vectors = await client.embed({
      kind: 'document', texts: ['must not be sent'], serviceClass: 'foreground',
    });

    expect(vectors).toEqual([null]);
    expect(events.map((e) => e.reason)).toEqual(['refused_profile']);
    // Arrival-calibrated in both directions: the handshake completed, and no request followed.
    expect(server.observed.length).toBeGreaterThanOrEqual(2);
    expect(server.requestsSeen()).toBe(0);
    expect(server.observed.join('\n')).not.toContain('must not be sent');
    await client.close();
  });

  test('a mismatched protocolVersion still refuses — the negative control for §9.1 item 3', async () => {
    const server = await startProvingServer('bad-protocol', {
      answer: null,
      health: { state: 'ready', executionProfile: PROFILE, protocolVersion: '9.9' },
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    expect(await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' })).toEqual([null]);

    // `unreachable`, NOT `refused_profile` — and the reason is worth recording rather than
    // asserting past. `parseHealthObject` rejects a foreign `protocolVersion` at
    // `protocol.ts:666`, before the client's own version check in `onHealth` can run. The
    // frame is therefore *unparseable*, which is a handshake failure, not a profile refusal.
    //
    // **`client.ts`'s `protocolVersion` branch in `onHealth` is consequently unreachable.**
    // It is dead defensive code: the parser upstream already enforces the literal. Queued for
    // the CP rather than deleted here — deleting a guard because today's parser subsumes it
    // couples two modules that are separately frozen (§4.4 and §4.6).
    //
    // What §9.1 item 3 actually requires of this control is unchanged and is asserted below:
    // a mismatched protocol version must still refuse, and no text may be sent.
    expect(events.map((e) => e.reason)).toEqual(['unreachable']);
    expect(server.requestsSeen()).toBe(0);
    expect(server.observed.join('\n')).not.toContain('"q"');
    await client.close();
  });

  test('an UNRECOGNISED buildIdentity does NOT block, and IS recorded (§9.1 item 3, DD-16)', async () => {
    // §13.3: *"An unrecognised build identity is recorded and does not block"*. §9.1 item 3
    // calls for this to be asserted **positively**, and the negative control is the
    // mismatched `protocolVersion` arm directly above — which must still refuse.
    //
    // **This is the Rev 30 demotion, and it exists because the opposite behaviour pinned the
    // fleet.** Rev 28 failed a client closed to FTS/null/pending whenever its `buildIdentity`
    // differed from the running supervisor's. Per client that was correct; system-level the
    // first-started version kept serving while every other-version instance degraded silently
    // and indefinitely, on *any* difference including a patch that changed nothing (§4.9).
    //
    // Placed here rather than in the parity file on the step-4 precedent: this needs a health
    // object with an arbitrary identity, which the proving server above can publish and a
    // real worker fixture cannot. Its negative control already lives in this file.
    const server = await startProvingServer('unknown-build', {
      answer: null,
      health: {
        state: 'ready',
        executionProfile: PROFILE,
        buildIdentity: 'totally-unrecognised-build-9.9.9',
      },
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    const vectors = await client.embed({
      kind: 'document', texts: ['this must be sent'], serviceClass: 'foreground',
    });

    // DOES NOT BLOCK: the request was sent and a real vector came back.
    expect(vectors).toHaveLength(1);
    expect(vectors[0]).not.toBeNull();
    expect(server.requestsSeen()).toBe(1);
    // A success emits no availability event (§9.1 item 20), so the client did not treat the
    // unfamiliar identity as a degraded condition either.
    expect(events).toEqual([]);
    // IS RECORDED: the value is observed and retained, not merely ignored. §3.5.2 keeps it as
    // a recorded fact precisely so Stage-B B5 can measure whether skew occurs in practice.
    expect(client.lastObservedBuildIdentity()).toBe('totally-unrecognised-build-9.9.9');

    await client.close();
  });

  test('a proven DRAINING peer → `unavailable` immediately and is not repair-eligible', async () => {
    // §4.11.4: a mutually proven responsive endpoint is not repaired. The client therefore
    // reports `unavailable` rather than a proof failure.
    const server = await startProvingServer('not-ready', {
      answer: null,
      health: { state: 'draining', executionProfile: null },
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    let repairs = 0;
    let elections = 0;
    const client = makeClient(server.dir, seam, PROFILE, {
      autoStart: waitingConfig({ startWaitMs: 1_500 }),
      onRepair: () => { repairs += 1; },
      onElection: () => { elections += 1; },
    });

    const started = Date.now();
    expect(await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' })).toEqual([null]);
    const elapsed = Date.now() - started;
    // Draining reaches repair triage and is refused there; it must never enter
    // the start wait that only `starting` health owns.
    expect(elapsed).toBeLessThan(1_000);
    expect({ repairs, elections }).toEqual({ repairs: 1, elections: 0 });
    expect(events.map((e) => e.reason)).toEqual(['unavailable']);
    expect(server.requestsSeen()).toBe(0);
    await client.close();
  });

  test('a non-electing client waits through STARTING and connects when it becomes ready', async () => {
    let healthRead = 0;
    const server = await startProvingServer('starting-then-ready', {
      answer: null,
      health: () => (++healthRead === 1
        ? { state: 'starting', executionProfile: null }
        : { state: 'ready', executionProfile: PROFILE }),
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    let repairs = 0;
    let elections = 0;
    const client = makeClient(server.dir, seam, PROFILE, {
      autoStart: waitingConfig(),
      onRepair: () => { repairs += 1; },
      onElection: () => { elections += 1; },
    });

    const vectors = await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' });
    expect(vectors[0]).not.toBeNull();
    expect({
      connections: server.connectionsSeen(),
      handshakes: server.handshakesSeen(),
      healthFrames: server.healthFramesSent(),
      requests: server.requestsSeen(),
      repairs,
      elections,
    }).toEqual({ connections: 2, handshakes: 2, healthFrames: 2, requests: 1, repairs: 0, elections: 0 });
    expect(events).toEqual([]);
    await client.close();
  });

  test('initial endpoint_busy enters the bounded wait without repair or election', async () => {
    const server = await startProvingServer('initial-busy', { answer: null, busy: true });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    let repairs = 0;
    let elections = 0;
    const client = makeClient(server.dir, seam, PROFILE, {
      autoStart: waitingConfig({ startWaitMs: 150, startPollMs: 10 }),
      onRepair: () => { repairs += 1; },
      onElection: () => { elections += 1; },
    });

    const started = Date.now();
    const vectors = await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' });
    const elapsed = Date.now() - started;
    expect(vectors).toEqual([null]);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(server.connectionsSeen()).toBeGreaterThan(2);
    expect(server.handshakesSeen()).toBe(0);
    expect({ repairs, elections }).toEqual({ repairs: 0, elections: 0 });
    expect(events).toEqual([{ reason: 'unavailable' }]);
    await client.close();
  });

  test('a live STARTING peer that disappears ends the wait immediately for a non-elector', async () => {
    let removed = false;
    const server = await startProvingServer('starting-regresses-absent', {
      answer: null,
      health: { state: 'starting', executionProfile: null },
      onHealthSent: () => {
        if (removed) return;
        removed = true;
        rmSync(join(server.dir, 'token'), { force: true });
        rmSync(join(server.dir, 'endpoint'), { force: true });
      },
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    let repairs = 0;
    let elections = 0;
    const client = makeClient(server.dir, seam, PROFILE, {
      autoStart: waitingConfig({ startWaitMs: 1_500 }),
      onRepair: () => { repairs += 1; },
      onElection: () => { elections += 1; },
    });

    const started = Date.now();
    const vectors = await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' });
    const elapsed = Date.now() - started;
    expect(vectors).toEqual([null]);
    expect(elapsed).toBeLessThan(1_000);
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });
    expect({ repairs, elections }).toEqual({ repairs: 0, elections: 0 });
    expect(events).toEqual([{ reason: 'unreachable' }]);
    await client.close();
  });

  test('an elector also stops immediately when its proven STARTING peer disappears', async () => {
    let removed = false;
    const server = await startProvingServer('elector-starting-regresses-absent', {
      answer: null,
      health: { state: 'starting', executionProfile: null },
      onHealthSent: () => {
        if (removed) return;
        removed = true;
        rmSync(join(server.dir, 'token'), { force: true });
        rmSync(join(server.dir, 'endpoint'), { force: true });
      },
    });
    rmSync(join(server.dir, 'token'), { force: true });
    rmSync(join(server.dir, 'endpoint'), { force: true });

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    let repairs = 0;
    let elections = 0;
    const client = makeClient(server.dir, seam, PROFILE, {
      autoStart: waitingConfig({ startWaitMs: 1_500 }),
      onRepair: () => { repairs += 1; },
      onElection: () => { elections += 1; },
      electionOutcome: () => {
        server.republish();
        return { status: 'started', endpoint: 'test endpoint' };
      },
    });

    const started = Date.now();
    const vectors = await client.embed({ kind: 'query', texts: ['q'], serviceClass: 'foreground' });
    const elapsed = Date.now() - started;
    expect(vectors).toEqual([null]);
    expect(elapsed).toBeLessThan(1_000);
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });
    expect({ repairs, elections }).toEqual({ repairs: 0, elections: 1 });
    expect(events).toEqual([{ reason: 'unreachable' }]);
    await client.close();
  });

  test('foreground abandons while background completes the one shared delayed handshake', async () => {
    expect(FOREGROUND_ESTABLISHMENT_PATIENCE_MS).toBe(3_540);
    const healthDelayMs = FOREGROUND_ESTABLISHMENT_PATIENCE_MS + 1_000;
    const server = await startProvingServer('foreground-background-delayed-ready', {
      answer: null,
      healthDelayMs,
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam, PROFILE, {
      handshakeTimeoutMs: healthDelayMs + 2_000,
    });

    const started = Date.now();
    const foreground = client.embed({ kind: 'query', texts: ['fg'], serviceClass: 'foreground' })
      .then((vectors) => ({ vectors, elapsed: Date.now() - started }));
    const background = client.embed({ kind: 'document', texts: ['bg'], serviceClass: 'background' })
      .then((vectors) => ({ vectors, elapsed: Date.now() - started }));
    const [fg, bg] = await Promise.all([foreground, background]);

    expect(fg.vectors).toEqual([null]);
    expect(fg.elapsed).toBeGreaterThanOrEqual(FOREGROUND_ESTABLISHMENT_PATIENCE_MS - 100);
    expect(fg.elapsed).toBeLessThan(bg.elapsed);
    expect(bg.vectors[0]).not.toBeNull();
    expect(bg.elapsed).toBeGreaterThanOrEqual(healthDelayMs - 100);
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });
    expect(server.requestsSeen()).toBe(1);
    expect(events).toEqual([]);

    const warmed = await client.embed({ kind: 'query', texts: ['warm'], serviceClass: 'foreground' });
    expect(warmed[0]).not.toBeNull();
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });
    expect(server.requestsSeen()).toBe(2);
    await client.close();
  }, 20_000);

  test('H-01 pair: all callers abandon, then success emits zero and refusal emits one', async () => {
    const healthDelayMs = FOREGROUND_ESTABLISHMENT_PATIENCE_MS + 750;
    resetEmbeddingHealthForTests();

    const successServer = await startProvingServer('abandoned-late-success', {
      answer: null,
      healthDelayMs,
    });
    const successSeam = new AvailabilitySeam();
    const successMirror = new BrokerRealmMirror(successSeam);
    const successEvents = collect(successSeam);
    const successClient = makeClient(successServer.dir, successSeam, PROFILE, {
      handshakeTimeoutMs: healthDelayMs + 2_000,
    });
    const successStarted = Date.now();
    expect(await successClient.embed({ kind: 'query', texts: ['fg'], serviceClass: 'foreground' }))
      .toEqual([null]);
    expect(successEvents).toEqual([]);
    await new Promise((resolve) => {
      setTimeout(resolve, Math.max(0, healthDelayMs + 250 - (Date.now() - successStarted)));
    });
    expect(successServer.healthFramesSent()).toBe(1);
    expect(successEvents).toEqual([]);
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    const warm = await successClient.embed({ kind: 'query', texts: ['warm'], serviceClass: 'foreground' });
    expect(warm[0]).not.toBeNull();
    expect(successServer.handshakesSeen()).toBe(1);
    await successClient.close();
    successMirror.detach();
    resetEmbeddingHealthForTests();

    const failureServer = await startProvingServer('abandoned-late-refusal', {
      answer: null,
      health: { state: 'draining', executionProfile: null },
      healthDelayMs,
    });
    const failureSeam = new AvailabilitySeam();
    const failureMirror = new BrokerRealmMirror(failureSeam);
    const failureEvents = collect(failureSeam);
    const failureClient = makeClient(failureServer.dir, failureSeam, PROFILE, {
      handshakeTimeoutMs: healthDelayMs + 2_000,
    });
    let reentrant: Promise<(Float32Array | null)[]> | null = null;
    failureSeam.subscribe(() => {
      if (reentrant !== null) return;
      reentrant = failureClient.embed({
        kind: 'document', texts: ['reentrant'], serviceClass: 'background',
      });
    });
    const failureStarted = Date.now();
    expect(await failureClient.embed({ kind: 'query', texts: ['fg'], serviceClass: 'foreground' }))
      .toEqual([null]);
    expect(failureEvents).toEqual([]);
    await new Promise((resolve) => {
      setTimeout(resolve, Math.max(0, healthDelayMs + 250 - (Date.now() - failureStarted)));
    });
    expect(failureServer.healthFramesSent()).toBe(1);
    expect(failureEvents).toEqual([{ reason: 'unavailable' }]);
    const failedHealth = getEmbeddingAvailability();
    expect(failedHealth.available).toBe(false);
    expect(failedHealth.available === false && failedHealth.reason).toBe('broker_unavailable');

    expect(reentrant).not.toBeNull();
    expect(await reentrant!).toEqual([null]);
    // This is the discriminator: a caller launched synchronously by the first emit must wait
    // for `.finally()`, then start a fresh establishment. Without the `settled` gate it joins
    // the old verdict and this count remains one.
    expect(failureServer.handshakesSeen()).toBe(2);
    expect(failureEvents).toEqual([{ reason: 'unavailable' }, { reason: 'unavailable' }]);
    await failureClient.close();
    failureMirror.detach();
  }, 20_000);
});

/* ------------------------------------------------------------------------- */
/* D-3 — item 20 is PER CALL, and one establishment serves them all           */
/* ------------------------------------------------------------------------- */

/**
 * **The interleaving every prior arm was structurally incapable of reaching.**
 *
 * `provider.ts:235-241` deliberately shares one `BrokerClient` between the foreground and
 * background façades, and the client supports multiple outstanding requests. Every arm above
 * is sequential, so the 21/0 result could not distinguish a per-call latch from a per-client
 * one — and through pass 16A it was per-client: an instance field reset at the top of
 * `embed()` and read by `emitOnce`. The sequencing that breaks it is ordinary and needs no
 * timing luck, because `Promise.all` runs both synchronous prefixes before either await
 * resolves: A resets, B resets, A fails and latches, B fails and is **silently suppressed**.
 *
 * The same shared-slot shape ran through connection establishment (`this.connection`,
 * `pendingToken`) and through `probeForLiveness`, which released whatever connection was
 * current rather than the one it opened. Fixed together, because they are one defect wearing
 * three names: *client-global state on an object with concurrent callers.*
 *
 * These arms are written to fail on the pre-16B code, and each names the fix it protects.
 */
describe('CP-063 §9.1 item 20 — concurrent calls each get their own event (D-3)', () => {
  test('TWO concurrent failing calls emit TWO events, one each', async () => {
    // Fix (a). Under the client-global latch this yields ONE event and one caller is told
    // nothing at all — the same-length all-null array arrives with no explanation of why.
    const server = await startProvingServer('concurrent-failures', { answer: 'queue_full' });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    const [first, second] = await Promise.all([
      client.embed({ kind: 'document', texts: ['a'], serviceClass: 'foreground' }),
      client.embed({ kind: 'document', texts: ['b'], serviceClass: 'background' }),
    ]);

    // Both callers got DD-18's all-null array...
    expect(first).toEqual([null]);
    expect(second).toEqual([null]);
    // ...arrival-calibrated: both requests genuinely reached the peer and were refused, so
    // this is two outcomes rather than one outcome observed twice.
    expect(server.requestsSeen()).toBe(2);
    // ...and each was told why, exactly once.
    expect(events.map((e) => e.reason)).toEqual(['queue_full', 'queue_full']);

    await client.close();
  });

  test('CONTROL — one call still emits exactly one event on the same instrument', async () => {
    // The confusable negative for the arm above: "two events" must be a fact about two calls,
    // not about a client that emits twice per call. Same server, same seam, one call.
    const server = await startProvingServer('concurrent-failures-control', { answer: 'queue_full' });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    expect(await client.embed({ kind: 'document', texts: ['a'], serviceClass: 'foreground' }))
      .toEqual([null]);
    expect(server.requestsSeen()).toBe(1);
    expect(events.map((e) => e.reason)).toEqual(['queue_full']);

    await client.close();
  });

  test('a concurrent FIRST CONNECT runs exactly ONE handshake, and serves both callers', async () => {
    // Fix (b). Two callers arriving before any connection exists must share one
    // establishment. Without it each runs its own `discoverOnce`, opens its own socket, and
    // assigns over `this.connection` — one live connection orphaned per race, with both
    // answers still correct, which is why no existing assertion could see it.
    const server = await startProvingServer('concurrent-connect', { answer: null });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    const [first, second] = await Promise.all([
      client.embed({ kind: 'document', texts: ['a'], serviceClass: 'foreground' }),
      client.embed({ kind: 'document', texts: ['b'], serviceClass: 'background' }),
    ]);

    expect(first[0]).not.toBeNull();
    expect(second[0]).not.toBeNull();
    expect(server.requestsSeen()).toBe(2);
    // THE DISCRIMINATOR: one socket, one completed §4.4 exchange, two served callers.
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });
    // A success emits nothing, per call and in aggregate.
    expect(events).toEqual([]);

    // READY-CONNECTION CONTROL — two more concurrent calls on the now-ready connection take
    // `ensureConnected`'s early return and add no handshake at all. This is the other half of
    // "exactly one": the first pair shares an establishment, the second pair shares a
    // connection, and neither path opens a second socket.
    const [third, fourth] = await Promise.all([
      client.embed({ kind: 'document', texts: ['c'], serviceClass: 'foreground' }),
      client.embed({ kind: 'document', texts: ['d'], serviceClass: 'background' }),
    ]);
    expect(third[0]).not.toBeNull();
    expect(fourth[0]).not.toBeNull();
    expect(server.requestsSeen()).toBe(4);
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });

    await client.close();
  });

  test('INSTRUMENT CONTROL — two SEPARATE clients do open two connections', async () => {
    // Calibrates the counter that carries the arm above. `connections: 1` is only evidence of
    // sharing if this instrument can report 2 — otherwise it would pass equally on a server
    // that accepts one socket, a counter that never increments, or an arm pointed at the
    // wrong server.
    const server = await startProvingServer('concurrent-connect-control', { answer: null });
    const seam = new AvailabilitySeam();
    const clientA = makeClient(server.dir, seam);
    const clientB = makeClient(server.dir, seam);

    await Promise.all([
      clientA.embed({ kind: 'document', texts: ['a'], serviceClass: 'foreground' }),
      clientB.embed({ kind: 'document', texts: ['b'], serviceClass: 'foreground' }),
    ]);

    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 2, handshakes: 2 });

    await clientA.close();
    await clientB.close();
  });

  test('a `refused_profile` inside a SHARED establishment reaches every awaiting caller', async () => {
    // Where (a) and (b) meet. `onHealth` runs from the channel's frame handler and has no call
    // context, so it now RECORDS `refused_profile` on the establishment instead of emitting
    // it. One establishment, one observation, two callers — and each is owed its own event,
    // because each is its own non-`ok` outcome. Under the client-global latch exactly one
    // caller learned the reason and the other received a bare all-null array.
    const server = await startProvingServer('concurrent-refused-profile', {
      answer: null,
      health: { state: 'ready', executionProfile: OTHER_PROFILE },
    });
    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);

    const [first, second] = await Promise.all([
      client.embed({ kind: 'document', texts: ['must not be sent'], serviceClass: 'foreground' }),
      client.embed({ kind: 'document', texts: ['nor this'], serviceClass: 'background' }),
    ]);

    expect(first).toEqual([null]);
    expect(second).toEqual([null]);
    // The specific reason survived the decomposition — a recorded refusal must not decay into
    // `ensureConnected`'s generic `unavailable`, which is what a lost record would produce.
    expect(events.map((e) => e.reason)).toEqual(['refused_profile', 'refused_profile']);
    // One shared establishment: one socket, one handshake, and NO text on the wire.
    expect({ connections: server.connectionsSeen(), handshakes: server.handshakesSeen() })
      .toEqual({ connections: 1, handshakes: 1 });
    expect(server.requestsSeen()).toBe(0);
    expect(server.observed.join('\n')).not.toContain('must not be sent');

    await client.close();
  });
});

/* ------------------------------------------------------------------------- */
/* No mirror, toast, metadata, or operational log                             */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 20 — the seam writes nothing', () => {
  test('a failing embed produces no file beyond the two generation records', async () => {
    // §7.2a: *"writes no persistent/realm-local mirror, toast, `semantic_unavailable`
    // metadata, or operational log."* Observed behaviourally: the runtime directory holds
    // exactly what the election lock holder wrote, before and after a failing call.
    const server = await startProvingServer('no-writes', { answer: 'model_unavailable' });
    const before = readdirSync(server.dir).sort();

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(server.dir, seam);
    await client.embed({ kind: 'document', texts: ['x'], serviceClass: 'foreground' });
    await client.close();

    expect(events.map((e) => e.reason)).toEqual(['model_unavailable']);
    expect(readdirSync(server.dir).sort()).toEqual(before);
  });

  test('availability.ts has exactly the B3 bridge import surface and no other', () => {
    // **Stage A asserted this file imported NOTHING but a type.** CP-063 Rev 43 §7.2b gives it
    // one job that requires imports — *"Bridge the complete broker-private reason vocabulary
    // into B3's one live realm condition"* — so the property becomes an EXACT ALLOWLIST rather
    // than emptiness. That is still a strong assertion and the same one in spirit: there is
    // still no logger, no file handle and no I/O surface an implementer could reach for, and
    // adding one fails here. The list is exhaustive and order-sensitive, so a fourth import
    // cannot arrive quietly.
    const source = readFileSync(
      join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'availability.ts'), 'utf8');
    const imports = [...source.matchAll(/^\s*import\s.*$/gmu)].map((m) => m[0].trim());
    expect(imports).toEqual([
      "import { clearUnavailable, enterUnavailable, type EnterUnavailableResult, type UnavailableDetail } from '../../core/embedding-health.js';",
      "import type { EmbeddingBrokerReason, EmbeddingUnavailableReason } from '../../types.js';",
      "import type { FailureReason } from './protocol.js';",
    ]);

    // MEASURE USE, NOT MENTION. `availability.ts` quotes §7.2a and §9.1 item 20 verbatim in
    // its header, so the raw text contains `operational-log`, `toast` and
    // `semantic_unavailable` — as *the requirement being cited*. An earlier version of this
    // arm scanned raw source and then encoded that noise into its own expectation
    // (`present: forbidden === 'toast' || …`), which is not a weaker check but a wrong one:
    // it would have gone green on a file that genuinely reached for a toast. Stripping
    // comments first is what the CP-062 ownership census does, and for this exact reason.
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//gu, ' ')
      .replace(/(^|[^:])\/\/.*$/gmu, '$1');

    // Calibrate the stripper before trusting its silence: a real occurrence must survive it.
    expect(codeOnly).toContain('AvailabilitySeam');
    expect(codeOnly).not.toContain('Rev 28');

    // `embedding-health` LEAVES this list at Stage B — §7.2b makes reaching the realm
    // condition this file's job — and the import allowlist above is what now bounds that
    // reach, to exactly `enterUnavailable`/`clearUnavailable`. Everything else stays, and
    // together they are the sharper property: the bridge goes through the transition API and
    // may not reach AROUND it. Writing the operational log directly, dispatching a toast,
    // minting `semantic_unavailable`, touching the realm carrier at its `Symbol.for` key, or
    // opening a file would each still fail here.
    for (const forbidden of [
      'operational-log', 'toast', 'semantic_unavailable',
      'node:fs', 'node:path', 'Symbol.for', 'globalThis',
    ]) {
      expect({ forbidden, inCode: codeOnly.includes(forbidden) })
        .toEqual({ forbidden, inCode: false });
    }
  });

  test('a listener that throws does not become the caller\'s failure', async () => {
    // The seam sits on the path that is ALREADY reporting unavailability; an exception here
    // would convert a degraded-but-handled outcome into an unhandled one.
    const seam = new AvailabilitySeam();
    const seen: string[] = [];
    seam.subscribe(() => { throw new Error('listener exploded'); });
    seam.subscribe((u) => { seen.push(u.reason); });
    expect(() => { seam.emit('timeout'); }).not.toThrow();
    // And the SECOND listener still ran — a swallowed exception must not abort the fan-out.
    expect(seen).toEqual(['timeout']);
  });
});

/* ------------------------------------------------------------------------- */
/* The worker's health-carrier validation                                     */
/* ------------------------------------------------------------------------- */

/**
 * Run a snippet in an isolated child and return its stderr result line.
 *
 * An isolated child rather than this process, deliberately: planting an incompatible occupant
 * at `Symbol.for('dtd.sams.embedding-health.v1')` mutates the **realm**, and this test process
 * is shared with every other suite file. A test that corrupted the shared realm to prove a
 * point would be a worse defect than the one it was checking for.
 *
 * Results go to **stderr** because `runWorker()` reserves stdout as the protocol channel
 * (§4.8a) before it does anything else.
 */
async function runInChild(
  body: string,
  releaseWorker = false,
): Promise<{ line: string; exitCode: number; stderr: string }> {
  const dir = createIsolatedTestDir('avail-health-');
  const script = join(dir, 'health-child.mjs');
  writeFileSync(script, [
    'const emit = (o) => process.stderr.write("RESULT " + JSON.stringify(o) + "\\n");',
    body,
    '',
  ].join('\n'));

  const child = Bun.spawn([process.execPath, script], {
    cwd: PACKAGE_ROOT,
    env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
    // Piped unconditionally rather than by ternary. A conditional literal leaves
    // `child.stdin` typed as possibly-undefined, so the write below would need a non-null
    // assertion — and an assertion here would silence exactly the case worth knowing about.
    // A child that never reads stdin is unaffected by the pipe existing.
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  if (releaseWorker) {
    // The parent plays the supervisor: `runWorker()` now blocks on its first inbound frame
    // and requires `go` before it validates the health carrier or loads anything governed.
    // Writing immediately after spawn is safe — the child's stdin is a pipe, and bytes sent
    // before it attaches a `data` listener are buffered by the OS and delivered when it does.
    // 32 lowercase hex — `workerGeneration` is a pinned wire format (§3.5.2), not a label.
    await releaseTestWorker(child, '0f1e2d3c4b5a69788796a5b4c3d2e1f0');
  }
  // Close the write half in every case. A child holding an open stdin pipe it never reads
  // has no reason to linger, and an EOF is what lets a released worker's `runWorker()`
  // return rather than waiting on a peer that has already said everything it intends to.
  child.stdin.end();
  const [, stderr, exitCode] = await Promise.all([
    // releaseTestWorker has consumed Linux's ACK. Bun's Response refuses an
    // already-disturbed stream even after releaseLock; drain its remainder directly.
    (async () => { for await (const _part of child.stdout) { /* protocol drain */ } })(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const line = stderr.split('\n').find((l) => l.startsWith('RESULT ')) ?? '';
  return { line, exitCode, stderr };
}

describe('CP-063 §9.1 item 20 — the worker fails loudly on an incompatible health carrier', () => {
  const HEALTH_KEY = 'dtd.sams.embedding-health.v1';
  const WORKER = join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts').replace(/\\/gu, '/');
  const EMBEDDING = 'src/write/embedding.ts';

  test('CONTROL — with no occupant planted, validation succeeds', async () => {
    // The positive case first: without it, a throw in the arm below could mean the validator
    // simply always throws.
    const health = join(PACKAGE_ROOT, 'src', 'core', 'embedding-health.ts').replace(/\\/gu, '/');
    const { line } = await runInChild([
      `const m = await import("file:///${health}");`,
      'try { emit({ ok: true, observation: m.validateEmbeddingHealthSingleton() }); }',
      'catch (e) { emit({ ok: false, error: String(e && e.message ? e.message : e) }); }',
    ].join('\n'));
    const result = JSON.parse(line.slice('RESULT '.length)) as { ok: boolean; observation?: string };
    expect(result.ok).toBe(true);
    // `?? '(absent)'` rather than `!`: a non-null assertion would silence the compiler and
    // then fail with `undefined is not in the list`, which names the symptom. This fails with
    // `(absent)`, which names the cause — the child reported no observation at all.
    expect(['ordinary', 'proxy_detected']).toContain(result.observation ?? '(absent)');
  }, 120_000);

  test('an incompatible occupant makes the WORKER throw BEFORE the model stack loads', async () => {
    // This is the ordering claim, executed rather than argued. `runWorker()` reserves stdout,
    // validates the health carrier, and only THEN performs the dynamic
    // `import('../../write/embedding-core.js')`. Planting an incompatible occupant must therefore
    // throw at step 2 — and the discriminating observation is that `write/embedding.ts` is
    // ABSENT from the module registry afterwards. A validator that ran too late would still
    // throw; only the registry distinguishes the two.
    //
    // **The gate is now driven, and the claim is unchanged by it.** §4.11.1a's gated start
    // inserts a wait for `go` between the stdout reservation and the health validation, so
    // this child must be released or it blocks forever and the arm times out rather than
    // reporting. What the gate did NOT do is reorder the three steps this arm is about:
    // reserve → validate → import still holds, all of it simply moved after release. The
    // discriminating assertion below is deliberately untouched.
    const { line } = await runInChild([
      `globalThis[Symbol.for(${JSON.stringify(HEALTH_KEY)})] = { incompatible: true };`,
      `const w = await import("file:///${WORKER}");`,
      'let threw = false; let message = "";',
      // B1's binding is supplied for the same reason as the leak arm below: a missing profile
      // now throws at `runWorker`'s first statement, which would satisfy `threw` while the
      // health validation this arm is about never ran.
      `try { await w.runWorker({ binding: { executionProvider: "cpu", dtype: "q8" }, modelsRoot: ${JSON.stringify(getCurrentIsolationLayout().xdgCacheHome)} }); }`,
      'catch (e) { threw = true; message = String(e && e.message ? e.message : e); }',
      'const loaded = Object.keys(require.cache).some((k) => k.replace(/\\\\/g, "/").endsWith("/src/write/embedding.ts"));',
      'emit({ threw, message, loadedEmbedding: loaded });',
    ].join('\n'), true);
    expect(line, 'the child must report; an empty line is an uncalibrated probe').not.toBe('');
    const result = JSON.parse(line.slice('RESULT '.length)) as {
      threw: boolean; message: string; loadedEmbedding: boolean;
    };
    expect(result.threw).toBe(true);
    // **The message was captured and never asserted.** `loadedEmbedding === false` is the
    // ordering evidence, but it is equally true of a worker that threw before it started —
    // including on B1's new profile guard. Naming the throw is what keeps this arm about the
    // health carrier rather than about any early failure.
    expect(result.message).toContain('health singleton is incompatible');
    expect(result.loadedEmbedding).toBe(false);
  }, 180_000);

  test('the source order is what makes that possible — validation precedes the model import', () => {
    // Corroboration of the executed arm above, stated separately rather than folded into it:
    // the arm establishes the BEHAVIOUR on this host, this check establishes the STRUCTURE
    // that produces it, and neither is claimed from the other.
    const source = readFileSync(
      join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts'), 'utf8');
    const validate = source.indexOf('validateEmbeddingHealthSingleton()');
    const dynamicImport = source.indexOf("await import('../../write/embedding-core.js')");
    expect(validate).toBeGreaterThan(-1);
    expect(dynamicImport).toBeGreaterThan(-1);
    expect(validate).toBeLessThan(dynamicImport);
    // And the import must be DYNAMIC: a static one would hoist above the validation and
    // above the stdout reservation, defeating both.
    expect(/^import .*write\/embedding\.js/mu.test(source)).toBe(false);
    void EMBEDDING;
  });

  test('the health carrier file exists where the arms point', () => {
    // Guards against an arm that passes because it pointed at nothing.
    expect(existsSync(join(PACKAGE_ROOT, 'src', 'core', 'embedding-health.ts'))).toBe(true);
    expect(existsSync(join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts'))).toBe(true);
  });
});

/* ========================================================================= */
/* §22.3(b) — the `detachStdin` regression, asserted rather than timed out    */
/* ========================================================================= */

/**
 * **The named gap from §22.11/§23.11, closed.**
 *
 * The gate attaches a `process.stdin` `data` listener *before* health validation, and an
 * attached stdin listener keeps Bun's event loop alive. So before `finally { detachStdin() }`
 * a throwing `runWorker()` left its caller hanging instead of propagating. Production never
 * saw it — `import.meta.main` calls `process.exit` on the catch path, masking the leak
 * entirely — which is the whole point: **the leak was invisible in the configuration that
 * ships and fatal in the one that tests.**
 *
 * The arm above already depends on this property, but only as a TIMEOUT: a regression there
 * spends 180 s and then reports "timed out", naming the symptom while the cause sits one
 * `finally` away. Here it is an assertion that fails in seconds and names the mechanism.
 *
 * ## Two setup details are load-bearing, not incidental
 *
 * **stdin is deliberately left OPEN.** `runInChild` calls `child.stdin.end()`, which delivers
 * EOF; an ended stdin no longer holds the loop, so the leak is masked and the arm would pass
 * against a `detachStdin` that did nothing. Leaving the write half open is what makes the
 * listeners the only thing that could hold the process.
 *
 * **The child never calls `process.exit`.** An explicit exit would decide the outcome before
 * the property could be observed — it would be the production masking, reproduced inside the
 * test meant to see past it.
 */
describe('CP-063 §4.11.1a — a throwing runWorker() must not hang its caller', () => {
  const WORKER_PATH = join(PACKAGE_ROOT, 'src', 'embedding', 'broker', 'worker.ts')
    .replace(/\\/gu, '/');
  const HEALTH_KEY = 'dtd.sams.embedding-health.v1';
  /** Generous against a cold module load; a clean exit here takes ~1 s. */
  const EXIT_BOUND_MS = 20_000;
  /** The control only has to establish non-exit; a process that drains does so promptly. */
  const HANG_BOUND_MS = 6_000;

  async function spawnAndRaceExit(
    body: string,
    boundMs: number,
    releaseWorker: boolean,
  ): Promise<{ exited: boolean; stderr: string }> {
    const dir = createIsolatedTestDir('detach-stdin-');
    const script = join(dir, 'detach-child.mjs');
    writeFileSync(script, [
      'const emit = (o) => process.stderr.write("RESULT " + JSON.stringify(o) + "\\n");',
      body,
      '',
    ].join('\n'));

    const child = Bun.spawn([process.execPath, script], {
      cwd: PACKAGE_ROOT,
      env: buildCurrentIsolatedChildEnvironment({ SAMS_DEBUG: '' }),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    if (releaseWorker) {
      // 32 lowercase hex — `workerGeneration` is a pinned wire format (§3.5.2).
      await releaseTestWorker(child, '0f1e2d3c4b5a69788796a5b4c3d2e1f0');
    }
    // NO `child.stdin.end()` — see the block comment. EOF would mask the property.

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => { resolve('timeout'); }, boundMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    const outcome = await Promise.race([child.exited, timeout]);
    if (timer !== null) clearTimeout(timer);

    const exited = outcome !== 'timeout';
    // Never leave a process behind, on either branch — the control's child is expected to be
    // alive and must still be reaped.
    if (!exited) child.kill();
    const stderr = await new Response(child.stderr).text();
    return { exited, stderr };
  }

  test('HARNESS CONTROL — a child with NO stdin listener exits under this harness', async () => {
    // **The confusable negative for the control below, and it was missing from the first
    // version of this block.** That version established "listener ⇒ does not exit" and
    // stopped there — but "does not exit" is only evidence about the listener if a child
    // *without* one does exit under the identical harness. Measured standalone, all four
    // variants (no listener; attach; attach+off; attach+off+pause) exit within 5 s, so a
    // non-exit observed here is a fact about THIS environment and has to be pinned as one.
    //
    // If this arm ever fails, the two below establish nothing: children spawned from the
    // supervised test process would be held open by something other than a listener, and the
    // whole approach would need re-siting rather than re-tuning.
    const { exited, stderr } = await spawnAndRaceExit([
      'emit({ phase: "no-listener" });',
      '// no stdin listener at all, no process.exit — nothing should hold this open',
    ].join('\n'), HANG_BOUND_MS, false);

    expect(stderr, 'the control must report, or it is an uncalibrated probe').toContain('RESULT ');
    expect(exited).toBe(true);
  }, 60_000);

  test('INSTRUMENT CONTROL — an undetached stdin listener DOES hold the process open', async () => {
    // **This is what makes the arm below mean something.** If Bun drained and exited despite
    // an attached `data` listener, "the child exited" would be satisfied by a `detachStdin`
    // that did nothing at all, and the arm would pass forever while establishing nothing —
    // an assertion whose passing is not evidence of the property it names.
    //
    // Deliberately the plainest possible reproduction: one listener, no worker involved, so
    // a failure here is about the platform rather than about broker code.
    const { exited, stderr } = await spawnAndRaceExit([
      'process.stdin.on("data", () => {});',
      'emit({ phase: "listener-attached" });',
      '// no detach, no process.exit — the loop must be held by the listener alone',
    ].join('\n'), HANG_BOUND_MS, false);

    expect(stderr, 'the control must report, or it is an uncalibrated probe').toContain('RESULT ');
    expect(exited).toBe(false);
  }, 60_000);

  test('a throwing runWorker() detaches its listeners and the process exits', async () => {
    // An incompatible health carrier makes `runWorker()` throw at validation — after the gate
    // has attached the stdin listeners, which is the only window in which the leak exists.
    const { exited, stderr } = await spawnAndRaceExit([
      `globalThis[Symbol.for(${JSON.stringify(HEALTH_KEY)})] = { incompatible: true };`,
      `const w = await import("file:///${WORKER_PATH}");`,
      'let threw = false; let message = "";',
      // **The binding is supplied, and omitting it would silently retire this arm.** B1 makes
      // `runWorker` refuse a missing profile at its very first statement — before
      // `reserveStdoutForProtocol` and before the stdin listeners attach. That refusal is a
      // throw, so `threw` would still be true and this arm would still go green, while never
      // entering the listener window whose leak it exists to detect. Passing a real binding
      // keeps the health carrier the only thing that throws here.
      `try { await w.runWorker({ binding: { executionProvider: "cpu", dtype: "q8" }, modelsRoot: ${JSON.stringify(getCurrentIsolationLayout().xdgCacheHome)} }); }`,
      'catch (e) { threw = true; message = String(e && e.message ? e.message : e); }',
      'emit({ threw, message, phase: "returned" });',
      '// no process.exit — whether this process ends is the assertion',
    ].join('\n'), EXIT_BOUND_MS, true);

    // Arrival calibration: the child must have reached the catch, or "it exited" could mean
    // it died on the way in — a different fact wearing the same result.
    expect(stderr, 'the child must report; an empty result is an uncalibrated probe')
      .toContain('"threw":true');
    // **Which throw**, not merely that one occurred. Without this the arm cannot distinguish
    // the health-carrier failure it names from any other pre-listener throw, and B1 has just
    // added one. This is the confusable negative made explicit rather than assumed away.
    expect(stderr, 'the throw must be the health carrier, not the B1 profile guard')
      .toContain('health singleton is incompatible');
    expect(exited).toBe(true);
  }, 120_000);
});

/* ------------------------------------------------------------------------- */
/* CP-063 B3 — the bridge into CP-062's live realm condition                   */
/* ------------------------------------------------------------------------- */

describe('CP-063 B3 — broker availability reaches CP-062 realm readers', () => {
  /**
   * The complete broker vocabulary (§9.1 item 20): §4.6's seven wire reasons plus the four
   * decided client-side. Built from `FAILURE_REASONS` rather than retyped, so a new wire
   * reason grows this list instead of silently escaping it.
   */
  const REASONS: readonly AvailabilityReason[] = [
    ...FAILURE_REASONS,
    'unreachable',
    'refused_profile',
    'broker_absent_join_only',
    'broker_join_only_invalid',
  ];

  /** Records what `enterUnavailable`/`clearUnavailable` were actually asked to do. */
  function recordingHooks(): { hooks: RealmAvailabilityHooks; entered: string[]; cleared: number } {
    const entered: string[] = [];
    const state = { cleared: 0 };
    return {
      entered,
      get cleared() { return state.cleared; },
      hooks: {
        enterUnavailable: (reason) => {
          entered.push(reason);
          return { transition: 'entered', episodeEpoch: entered.length, toastClaimed: true };
        },
        clearUnavailable: () => { state.cleared += 1; return true; },
      },
    } as { hooks: RealmAvailabilityHooks; entered: string[]; cleared: number };
  }

  /**
   * **Why the live-realm arms are NOT in this file, recorded because the first draft put them
   * here and they passed for the wrong reason.**
   *
   * This file deliberately plants incompatible occupants at the health symbol to prove the
   * worker fails loudly on one. `envelope()` never replaces an incompatible occupant, and
   * `getEmbeddingAvailability()` reports `{ available: true }` whenever the envelope is null —
   * so in this process every realm read returns "available" no matter what the bridge did, and
   * `enterUnavailable` silently no-ops. A live-realm arm here therefore cannot fail, and the
   * mutation control that was supposed to discriminate it passed vacuously for the same
   * reason: it observed a null envelope, not an unwired bridge.
   *
   * That is exactly §7.2b's division of labour, arrived at the hard way. The real-realm and
   * reader propagation arms live in `tests/core/embedding-health.test.ts` and
   * `tests/plugin/embedding-visibility.test.ts`, whose harnesses own a clean carrier. What
   * stays here is what this file can actually establish: the mapping, the class selection, the
   * frozen text, and the mirror's episode semantics under INJECTED hooks — which observe the
   * calls themselves and so cannot be satisfied by a dead realm.
   */
  test('the complete vocabulary maps to broker_unavailable, and the list is the whole of it', () => {
    // Pin the population. A shrunken `FAILURE_REASONS` would otherwise make the loop below
    // pass while covering less than the vocabulary §13.5.1 requires be mapped.
    expect(FAILURE_REASONS).toHaveLength(7);
    expect(REASONS).toHaveLength(11);
    for (const reason of REASONS) expect(brokerRealmReason(reason)).toBe('broker_unavailable');
  });

  test('broker_unavailable takes the new class, NOT the may_self_clear a fall-through gives', () => {
    // §7.2b's requirement is specifically that a new reason *"cannot silently fall through to
    // `may_self_clear`"*. The prior implementation was `reason === 'terminal_device_loss' ?
    // 'replace_realm' : 'may_self_clear'`, so `may_self_clear` is not merely a wrong answer —
    // it is the exact value the defect produces. That makes it the confusable negative.
    expect(embeddingRecoveryClass('broker_unavailable')).toBe('broker_may_recover');
    expect(embeddingRecoveryClass('broker_unavailable')).not.toBe('may_self_clear');
    // The two pre-existing mappings must be untouched, or the fix moved something else.
    expect(embeddingRecoveryClass('terminal_device_loss')).toBe('replace_realm');
    expect(embeddingRecoveryClass('ownership_stall')).toBe('may_self_clear');
    expect(embeddingRecoveryClass('broker_composition_refused')).toBe('replace_realm');
    expect(embeddingRecoveryClass('broker_composition_refused')).not.toBe('broker_may_recover');
  });

  test('the toast a user receives for a broker outage is broker-specific', () => {
    // CP-stm-079 C-B1 deleted the system-prompt text this arm used to pin (an agent now learns of
    // the outage from the `semantic_unavailable` field on its search results), so the surviving
    // frozen statement about a broker outage is the toast, selected by the same recovery class.
    const payload = FROZEN_TOAST_PAYLOADS[`entered:${embeddingRecoveryClass('broker_unavailable')}` as 'entered:broker_may_recover'];
    expect(payload).toBe(FROZEN_TOAST_PAYLOADS['entered:broker_may_recover']);
    // The two false statements this third class exists to avoid. Reusing either existing
    // class would have produced exactly one of them, so their ABSENCE is what discriminates.
    expect(payload.message).not.toContain('An embedding operation has not settled');
    expect(payload.message).not.toContain('recovery is replacement of that process');
    expect(payload).not.toBe(FROZEN_TOAST_PAYLOADS['entered:may_self_clear']);
    expect(payload).not.toBe(FROZEN_TOAST_PAYLOADS['entered:replace_realm']);
  });

  test('MUTATION — drop the wiring and the identical failures reach nothing', () => {
    // B3's wiring IS the mirror, so removing it is the exact mutation. Both directions are
    // asserted through injected hooks: without a mirror every declared reason on the same seam
    // reach nothing, and with one the very next failure arrives. The second half is what stops
    // the first being satisfied by a dead seam — or by a dead realm, which is how the earlier
    // live-realm version of this control fooled itself.
    const observed = recordingHooks();
    const seam = new AvailabilitySeam();

    for (const reason of REASONS) seam.emit(reason);
    expect(observed.entered).toEqual([]);

    const mirror = new BrokerRealmMirror(seam, observed.hooks);
    seam.emit('worker_failed');
    expect(observed.entered).toEqual(['broker_unavailable']);
    mirror.detach();
  });

  test('the mirror enters once and clears once per episode, by injected observation', () => {
    // The arms above read the realm; this one reads the CALLS, so an implementation that
    // happened to leave the realm in the right state by another route is still caught.
    const observed = recordingHooks();
    const seam = new AvailabilitySeam();
    const mirror = new BrokerRealmMirror(seam, observed.hooks);

    for (const reason of REASONS) seam.emit(reason);
    expect(observed.entered).toEqual(['broker_unavailable']);

    mirror.recordSuccess();
    mirror.recordSuccess();   // idempotent: no episode is open, so nothing to clear
    expect(observed.cleared).toBe(1);
    mirror.detach();

    // Detached, the mirror is inert — a stale subscription would keep writing the realm
    // after the façade it belonged to was gone.
    seam.emit('worker_failed');
    expect(observed.entered).toEqual(['broker_unavailable']);
  });

  test('D-6 an unchanged mirror owns no episode and can enter after the owner clears', () => {
    let epoch = 0;
    let current: { token: number; generation: number } | null = null;
    const transitions: string[] = [];
    let clearCalls = 0;
    const hooks: RealmAvailabilityHooks = {
      enterUnavailable: (_reason, token, generation) => {
        if (current !== null) {
          transitions.push('unchanged');
          return { transition: 'unchanged', episodeEpoch: epoch, toastClaimed: false };
        }
        current = { token, generation };
        epoch += 1;
        transitions.push('entered');
        return { transition: 'entered', episodeEpoch: epoch, toastClaimed: true };
      },
      clearUnavailable: (token, generation) => {
        clearCalls += 1;
        if (current?.token !== token || current.generation !== generation) return false;
        current = null;
        return true;
      },
    };

    const seamA = new AvailabilitySeam();
    const seamB = new AvailabilitySeam();
    const mirrorA = new BrokerRealmMirror(seamA, hooks);
    const mirrorB = new BrokerRealmMirror(seamB, hooks);

    seamA.emit('unreachable');       // accepted; A owns the realm condition
    seamB.emit('worker_failed');     // unchanged; B must not invent ownership
    mirrorB.recordSuccess();         // no owned episode, so no attempted clear
    expect(clearCalls).toBe(0);

    mirrorA.recordSuccess();         // the real owner clears
    seamB.emit('worker_failed');     // B must now be able to enter
    expect(transitions).toEqual(['entered', 'unchanged', 'entered']);
    expect(current).not.toBeNull();

    mirrorA.detach();
    mirrorB.detach();
  });

  test('D-6 a failed clear retains the accepted episode for the next success', () => {
    const seam = new AvailabilitySeam();
    let clearCalls = 0;
    const hooks: RealmAvailabilityHooks = {
      enterUnavailable: () => ({ transition: 'entered', episodeEpoch: 1, toastClaimed: true }),
      clearUnavailable: () => {
        clearCalls += 1;
        return clearCalls === 2;
      },
    };
    const mirror = new BrokerRealmMirror(seam, hooks);

    seam.emit('unreachable');
    mirror.recordSuccess();
    mirror.recordSuccess();
    expect(clearCalls).toBe(2);
    mirror.recordSuccess();
    expect(clearCalls).toBe(2);
    mirror.detach();
  });
});
