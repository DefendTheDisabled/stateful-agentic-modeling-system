/**
 * Tests — CP-063 §4.3 auto-start, **composition element (e)**: the client elects.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 37 + the Principal's Rev-38 element-(e)
 * decision, Stage-A pass 10).
 * Edited by: Partner-GPT 2026-11-10T02:05-06:00 — inject parsed join policy in boundary tests; preserve T30's protected-environment guard.
 *
 * ## What this file establishes, and the boundary it must not be read past
 *
 * Through pass 9 nothing in production started a supervisor: `client.ts` emitted `unreachable`
 * on `no_supervisor` and returned null, so §4.3's *"the client asks the adapter to elect/start
 * a supervisor"* had no implementation (evidence §24.8). These arms drive the client's half of
 * that link **in process**, with the election itself replaced by `deps.electOverride`.
 *
 * **They therefore establish the CLIENT's behaviour and nothing about `elect`'s gates.** That
 * election happens at most once per connect; that the request crosses the seam unmodified;
 * that a refusal is not waited on or retried; that §4.7's bounded start-wait exists, polls,
 * succeeds when a supervisor appears, and is bounded when one never does. §4.11.5's
 * cross-generation bound and §4.11.6's GPU posture are `elect`'s, proven against the real
 * function in `embedding-broker-lifecycle.test.ts` and — for the auto-start path specifically
 * — by the real-process posture arm. Reading a green arm here as covering §4.11.6 would be
 * the composite-from-parts overclaim §4.2a records Revs 26/27 making.
 *
 * ## Why a real `node:net` server rather than a stub socket
 *
 * A stubbed `Socketish` would let these arms assert on failure *shapes* only, and §17.7 found
 * exactly that defect class here before: an arm asserting on what came back across the wire
 * passed because a **fourth** guard suppressed the observable, while the property it named was
 * broken. A real server that completes §4.4's handshake makes the decisive arm a *positive*
 * one — the client polls, the supervisor appears, and a real vector comes back.
 *
 * This server is deliberately minimal and is **not** the one in
 * `embedding-broker-availability.test.ts`, which carries a failure-answer matrix these arms do
 * not need. Two handshake implementations is a real drift risk and is queued for Rev 39: if a
 * third appears, extract one fixture rather than copying again.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-autostart.test.ts
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brokerJoinOnly } from '../../src/embedding/broker/runtime-root.js';
import * as runtimeRoots from '../../src/embedding/broker/runtime-root.js';
import { GpuRecoveryPump } from '../../src/core/embedding-health.js';

import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import {
  BrokerClient,
  mapElectionOutcome,
  type AutoStartConfig,
  type AutoStartOutcome,
  type AutoStartRequest,
  type RepairOutcome,
} from '../../src/embedding/broker/client.js';
import type { DiscoveryResult } from '../../src/embedding/broker/discovery.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
import {
  ENDPOINT_FILE,
  TOKEN_FILE,
  writeEndpoint,
  writeToken,
  type FailureBoundConfig,
} from '../../src/embedding/broker/failure-record.js';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import {
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  computeProof,
  encodeHandshakeServerProof,
  encodeHealthObject,
  encodeSuccessHeader,
  encodeVectorPayload,
  generateNonce,
  generateToken,
  parseHandshakeClientHello,
  parseHandshakeClientProof,
  verifyProof,
} from '../../src/embedding/broker/protocol.js';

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

const GENERATION = 'b'.repeat(32);
const BOUND: FailureBoundConfig = { threshold: 3, windowMs: 600_000, cooldownMs: 300_000 };

let root: string;
const openSockets: Socket[] = [];
const openServers: Server[] = [];
const parseJoinOnly = brokerJoinOnly;
let restoreJoinOnly: (() => void) | undefined;
// These cases exercise the client boundary with the real parser's result. Actual
// environment delivery is covered by the isolated root/consumer fixtures; do not
// mutate a protected process-wide setting between clients in this test process.
function injectJoinOnly(value: string): void {
  restoreJoinOnly?.();
  const spy = spyOn(runtimeRoots, 'brokerJoinOnly').mockImplementation(() => parseJoinOnly({ SAMS_BROKER_JOIN_ONLY: value }));
  restoreJoinOnly = () => spy.mockRestore();
}
afterEach(() => {
  restoreJoinOnly?.();
  restoreJoinOnly = undefined;
});

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-autostart-')); });
afterAll(async () => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const s of openServers) await new Promise<void>((r) => { s.close(() => { r(); }); });
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

function freshDir(name: string): string {
  const dir = join(root, name);
  // CP-stm-093 §3.2: fake generations still use the real private-record writer.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Publish a generation pair into `R`, exactly as `elect` does before it spawns.
 *
 * §4.11.5's issuance order writes the token, then the endpoint, then the write-ahead, and
 * *then* spawns — so a client re-discovering immediately after a successful election finds
 * both records present and the endpoint not yet accepting. That is precisely the state the
 * bounded start-wait exists for, and publishing the pair without a listener is how these arms
 * reproduce it.
 */
function publishGeneration(dir: string): { endpoint: string; token: Uint8Array } {
  const token = generateToken();
  writeToken(dir, token);
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);
  // `writeToken` consumed the bytes; re-derive nothing — a server needs its own copy, and the
  // caller passes this one straight into the handshake. §4.3's no-caching rule binds the
  // CLIENT; the supervisor legitimately holds `T` for its generation.
  return { endpoint, token };
}

/** A peer that answers flight 1 with a proof it cannot make. §4.7: not retried past one reread. */
async function startSquatter(endpoint: string): Promise<{ connections: () => number }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    const reader = new FrameReader('request');
    socket.on('data', (chunk) => {
      reader.push(Buffer.from(chunk));
      const frame = reader.next();
      if (frame === null) return;
      const hello = parseHandshakeClientHello(frame.json);
      if (!hello.ok) { socket.destroy(); return; }
      // Arrival-calibrated: the squatter demonstrably parsed `nonce_c`, so a refusal below is
      // attributable to the proof rather than to a peer that never read the flight.
      socket.write(encodeResponseFrame(encodeHandshakeServerProof(
        generateNonce(), 'ff'.repeat(32),
      )));
    });
    socket.on('error', () => { /* the client drops first */ });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => { server.listen(endpoint, () => { resolve(); }); });
  return { connections: () => connections };
}

/** A peer that completes §4.4's handshake and answers one request with a real vector. */
async function startSupervisorStandIn(endpoint: string, token: Uint8Array, state: 'ready' | 'draining' = 'ready', profile = PROFILE): Promise<Server> {
  const server = createServer((socket) => {
    const reader = new FrameReader('request');
    let nonceC: string | null = null;
    let nonceS: string | null = null;
    let admitted = false;

    socket.on('data', (chunk) => {
      reader.push(Buffer.from(chunk));
      for (;;) {
        const frame = reader.next();
        if (frame === null) break;

        if (!admitted && nonceC === null) {
          const hello = parseHandshakeClientHello(frame.json);
          if (!hello.ok) { socket.destroy(); return; }
          nonceC = hello.value.nonce_c;
          nonceS = generateNonce();
          // The server proves FIRST (§4.4).
          socket.write(encodeResponseFrame(encodeHandshakeServerProof(
            nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS),
          )));
          continue;
        }

        if (!admitted) {
          const proof = parseHandshakeClientProof(frame.json);
          if (!proof.ok
            || !verifyProof(token, PROOF_DOMAIN_CLIENT, nonceC!, nonceS!, proof.value.proof_c)) {
            socket.destroy();
            return;
          }
          admitted = true;
          socket.write(encodeResponseFrame(encodeHealthObject({
            protocolVersion: PROTOCOL_VERSION,
            buildIdentity: 'sams-test-autostart',
            singletonScope: null,
            workerGeneration: GENERATION,
            state,
            executionProfile: profile,
            // Derived from `state`, never supplied: `protocol.ts` enforces non-null exactly
            // when `ready` in BOTH directions, and a fixture that published null
            // unconditionally made every `ready` arm fail as malformed health.
            runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } },
          })));
          continue;
        }

        const requestId = (JSON.parse(frame.json) as { requestId: string }).requestId;
        const vector = new Float32Array(768);
        vector[0] = 1;
        socket.write(encodeResponseFrame(
          encodeSuccessHeader(requestId, GENERATION, 1), encodeVectorPayload([vector]),
        ));
      }
    });
    socket.on('error', () => { /* the client may drop first */ });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => { server.listen(endpoint, () => { resolve(); }); });
  return server;
}

interface Rig {
  readonly client: BrokerClient;
  readonly events: AvailabilityUpdate[];
  /** Every election the client asked for, in order — the counting seam. */
  readonly elections: AutoStartRequest[];
  /** Connect attempts, which is how a poll loop becomes observable. */
  readonly connects: () => number;
  /**
   * Every DD-10 repair the client asked for, in order - the counting seam for 4.10.
   *
   * Separate from `elections` because they are separate compositions with separate dynamic
   * imports: a client can reach one without the other, and that is exactly the defect this
   * seam was added to make visible.
   */
  readonly repairs: DiscoveryResult[];
}

function autoStartConfig(over: Partial<AutoStartConfig> = {}): AutoStartConfig {
  return {
    // Unused on the override path, and named rather than left blank so a future arm that
    // drops the override fails loudly on a bad path instead of silently spawning something.
    supervisorEntry: join(root, 'UNUSED-supervisor-main.ts'),
    workerEntry: join(root, 'UNUSED-worker.ts'),
    cacheRoot: join(root, 'UNUSED-cache'),
    buildIdentity: 'sams-test-autostart',
    executionProvider: 'cpu',
    lockWaitMs: 250,
    startWaitMs: 400,
    startPollMs: 20,
    failureBound: BOUND,
    ...over,
  };
}

function rig(
  dir: string,
  elect: (request: AutoStartRequest, index: number) => Promise<AutoStartOutcome>,
  configOver: Partial<AutoStartConfig> = {},
  options: {
    autoStart?: boolean;
    beforeConnect?: (attempt: number) => void;
    repair?: (trigger: DiscoveryResult) => Promise<RepairOutcome>;
    beforeEstablish?: () => Promise<boolean>;
    connectErrorCode?: 'EAGAIN' | 'EWOULDBLOCK' | 'ENOSYS' | 'ECONNREFUSED' | 'ENOENT';
  } = {},
): Rig {
  const events: AvailabilityUpdate[] = [];
  const seam = new AvailabilitySeam();
  seam.subscribe((u) => { events.push(u); });

  const elections: AutoStartRequest[] = [];
  const repairs: DiscoveryResult[] = [];
  let connects = 0;

  const client = new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: PROFILE, embeddingMode: 'cpu_only', handshakeTimeoutMs: 2_000 },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        connects += 1;
        options.beforeConnect?.(connects);
        if (options.connectErrorCode) {
          reject(Object.assign(new Error('test-only typed connect refusal'), {
            code: options.connectErrorCode, syscall: 'connect', errno: ({ EAGAIN: -11, EWOULDBLOCK: -11, ENOSYS: -38, ECONNREFUSED: -111, ENOENT: -2 })[options.connectErrorCode],
          }));
          return;
        }
        const socket = connect(endpoint);
        openSockets.push(socket);
        socket.once('connect', () => { resolve(socket as never); });
        socket.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      ...(options.beforeEstablish ? { beforeEstablish: options.beforeEstablish } : {}),
      ...(options.autoStart === false ? {} : { autoStart: autoStartConfig(configOver) }),
      electOverride: async (request) => {
        const index = elections.length;
        elections.push(request);
        return elect(request, index);
      },
      // Supplied ONLY when an arm opts in. Its absence is the platform-absent declaration:
      // with `electOverride` set and this unset, `runRepair` refuses rather than composing
      // the real backend through its own dynamic imports.
      ...(options.repair === undefined ? {} : {
        repairOverride: async (trigger: DiscoveryResult) => {
          repairs.push(trigger);
          return options.repair!(trigger);
        },
      }),
    },
  );

  return { client, events, elections, repairs, connects: () => connects };
}

const QUERY = { kind: 'query' as const, texts: ['hello'], serviceClass: 'foreground' as const };

/* ------------------------------------------------------------------------- */

describe('CP-stm-107 S04 join-only — one client boundary for every space', () => {
  test('strict setting: only unset, empty and 1 are admitted', () => {
    expect(brokerJoinOnly({})).toBe(false);
    expect(brokerJoinOnly({ SAMS_BROKER_JOIN_ONLY: '' })).toBe(false);
    expect(brokerJoinOnly({ SAMS_BROKER_JOIN_ONLY: '1' })).toBe(true);
    for (const value of ['0', 'false', 'true', '01', '2', ' 1', '1 ', ' ', '\0']) {
      expect(brokerJoinOnly({ SAMS_BROKER_JOIN_ONLY: value })).toBe('invalid');
    }
  });

  test('a: joins an authenticated live fixture and produces a vector without election or repair', async () => {
    injectJoinOnly('1');
    const dir = freshDir('join-only-live'), pair = publishGeneration(dir);
    const peer = await startSupervisorStandIn(pair.endpoint, pair.token);
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }), {}, {
      repair: async () => ({ status: 'not_repaired', reason: 'must-not-repair' }),
    });
    try {
      expect((await r.client.embed(QUERY))[0]).toBeInstanceOf(Float32Array);
      expect(r.events).toEqual([]); expect(r.elections).toEqual([]); expect(r.repairs).toEqual([]);
      expect(peer.listening).toBe(true);
    } finally { await r.client.close(); }
  });

  test('b: absent broker reports its typed reason and never reaches the spawn/election seam', async () => {
    injectJoinOnly('1');
    const r = rig(freshDir('join-only-absent'), async () => ({ status: 'blocked', reason: 'election_bound' }));
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.events.map(e => e.reason)).toEqual(['broker_absent_join_only']);
    expect(r.elections).toEqual([]); expect(r.repairs).toEqual([]); expect(r.connects()).toBe(0);
  });

  test('c: unhealthy authenticated peer is not repaired or killed and remains listening', async () => {
    injectJoinOnly('1');
    const dir = freshDir('join-only-unhealthy'), pair = publishGeneration(dir);
    const peer = await startSupervisorStandIn(pair.endpoint, pair.token, 'draining');
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }), {}, {
      repair: async () => { peer.close(); return { status: 'not_repaired', reason: 'destructive-fixture-control' }; },
    });
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.events.map(e => e.reason)).toEqual(['broker_absent_join_only']);
    expect(r.elections).toEqual([]); expect(r.repairs).toEqual([]); expect(peer.listening).toBe(true);
    expect(r.connects()).toBeGreaterThan(0);
    const socket = connect(pair.endpoint); openSockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    socket.destroy();
  });

  test('suspicious unproven peer also cannot enter repair', async () => {
    injectJoinOnly('1');
    const dir = freshDir('join-only-suspicious'), pair = publishGeneration(dir);
    const peer = await startSquatter(pair.endpoint);
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }), {}, {
      repair: async () => ({ status: 'not_repaired', reason: 'must-not-repair' }),
    });
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(peer.connections()).toBeGreaterThan(0); expect(r.repairs).toEqual([]); expect(r.elections).toEqual([]);
    expect(r.events.map(e => e.reason)).toEqual(['broker_absent_join_only']);
  });

  test('profile-skewed healthy peer retains refused_profile without election or repair', async () => {
    injectJoinOnly('1');
    const dir = freshDir('join-only-profile-skew'), pair = publishGeneration(dir);
    const peer = await startSupervisorStandIn(pair.endpoint, pair.token, 'ready', { ...PROFILE, modelArtifactManifest: 'sha256:cc' });
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }), {}, {
      repair: async () => ({ status: 'not_repaired', reason: 'must-not-repair' }),
    });
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.events.map(e => e.reason)).toEqual(['refused_profile']);
    expect(r.client.lastProfileRefusal()).not.toBeNull();
    expect(r.elections).toEqual([]); expect(r.repairs).toEqual([]); expect(peer.listening).toBe(true);
  });

  test('d: ordinary recovery pump retries absence and joins when a fixture broker appears', async () => {
    injectJoinOnly('1');
    const dir = freshDir('join-only-recovery');
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }));
    let now = 0, pending = true, attempts = 0, timer: (() => void) | null = null;
    const pump = new GpuRecoveryPump({
      mode: 'gpu', now: () => now, random: () => 0, subscribe: () => () => {}, available: () => !pending,
      readSchedule: () => ({ record: null, pendingFailure: null, needsReconciliation: false, earliestRetryAtMs: 0, recordsUnusable: false, state: 'not_started' }),
      eligibleWork: () => pending ? 1 : 0, registerIncident: () => {},
      setTimer: callback => { timer = callback; return 1; }, clearTimer: () => { timer = null; },
      resumeEmbeddingDrains: async () => { attempts++; pending = (await r.client.embed({ ...QUERY, serviceClass: 'background' }))[0] === null; },
    });
    const fire = async () => {
      expect(timer).not.toBeNull(); now = pump.nextFireAtMs!;
      const callback = timer!; timer = null; callback(); await pump.whenIdle();
    };
    try {
      pump.start(); await fire(); expect(attempts).toBe(1); expect(pending).toBe(true); expect(pump.armed).toBe(true);
      const pair = publishGeneration(dir); await startSupervisorStandIn(pair.endpoint, pair.token);
      await fire(); expect(attempts).toBe(2); expect(pending).toBe(false); expect(pump.armed).toBe(false);
      expect(r.elections).toEqual([]); expect(r.repairs).toEqual([]);
      expect(r.events.map(e => e.reason)).toEqual(['broker_absent_join_only']);
    } finally { pump.dispose(); await r.client.close(); }
  });

  test('invalid setting refuses before preflight, discovery, election or repair', async () => {
    injectJoinOnly('true');
    const dir = freshDir('join-only-invalid'), pair = publishGeneration(dir);
    await startSupervisorStandIn(pair.endpoint, pair.token);
    let preflight = 0;
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }), {}, {
      beforeEstablish: async () => { preflight++; return true; },
      repair: async () => ({ status: 'not_repaired', reason: 'must-not-repair' }),
    });
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.events.map(e => e.reason)).toEqual(['broker_join_only_invalid']);
    expect(preflight).toBe(0); expect(r.connects()).toBe(0); expect(r.elections).toEqual([]); expect(r.repairs).toEqual([]);
  });

  test('empty setting preserves election and repair rather than enabling join-only', async () => {
    injectJoinOnly('');
    const r = rig(freshDir('join-only-empty'), async () => ({ status: 'blocked', reason: 'election_bound' }));
    await r.client.embed(QUERY); expect(r.elections).toHaveLength(1);
    const dir = freshDir('join-only-empty-repair'); publishGeneration(dir);
    const s = rig(dir, async () => ({ status: 'blocked', reason: 'election_bound' }), {}, {
      repair: async () => ({ status: 'not_repaired', reason: 'observed-legacy-repair' }),
    });
    await s.client.embed(QUERY); expect(s.repairs).toHaveLength(1);
  });
});

describe('CP-063 §4.3 — composition element (e): the client elects', () => {
  /**
   * The CONTROL that makes every arm below attributable to the new code.
   *
   * Without `deps.autoStart` the client must behave exactly as it did through pass 9 — one
   * `unreachable`, no election. If this failed, "the client elects" would be a property of
   * the test rig rather than of the configuration.
   */
  test('CONTROL — a client with no autoStart config never elects', async () => {
    const dir = freshDir('control-no-config');
    const r = rig(dir, async () => ({ status: 'started', endpoint: 'unused' }), {}, { autoStart: false });

    const out = await r.client.embed(QUERY);

    expect(out).toEqual([null]);
    expect(r.elections).toEqual([]);
    expect(r.events.map((e) => e.reason)).toEqual(['unreachable']);
  });

  /**
   * §4.7: *"one call performs at most one reconnect in total."*
   *
   * The election seam does nothing at all, so the post-election re-discovery finds the same
   * cold `R` and returns `no_supervisor` again. A client that looped would elect on every
   * poll; this one must elect **once**.
   *
   * **A functional arm cannot see this** — the call returns all-null either way, which is why
   * the seam counts rather than the assertion reading the result.
   */
  test('EXACTLY ONCE — a second no_supervisor does not elect again in the same connect', async () => {
    const dir = freshDir('exactly-once');
    const r = rig(dir, async () => ({ status: 'started', endpoint: 'never-listens' }));

    const out = await r.client.embed(QUERY);

    expect(out).toEqual([null]);
    expect(r.elections).toHaveLength(1);
    expect(r.events.map((e) => e.reason)).toEqual(['unreachable']);
  });

  /**
   * The request crosses the seam **unmodified**.
   *
   * `userAuthorizedGpu` is the field that matters: §4.11.6's gate treats absent as blocked, so
   * a client that silently defaulted it to `true` would open the posture bypass §4.11.6 exists
   * to close — while every functional arm still passed.
   */
  test('the election request carries R and the posture inputs unmodified', async () => {
    const dir = freshDir('request-passthrough');
    const r = rig(
      dir,
      async () => ({ status: 'blocked', reason: 'election_bound' }),
      { executionProvider: 'webgpu', userAuthorizedGpu: true, lockWaitMs: 1_234 },
    );

    await r.client.embed(QUERY);

    expect(r.elections).toEqual([{
      runtimeDirectory: dir,
      executionProvider: 'webgpu',
      userAuthorizedGpu: true,
      lockWaitMs: 1_234,
    }]);
  });

  test('an undefined userAuthorizedGpu crosses the seam as undefined, not as false or true', async () => {
    const dir = freshDir('request-posture-absent');
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'gpu_posture' }));

    await r.client.embed(QUERY);

    expect(r.elections[0]!.userAuthorizedGpu).toBeUndefined();
  });

  /**
   * **The decisive positive arm.** The supervisor appears part-way through the wait and the
   * client gets a real vector.
   *
   * Everything else in this file asserts on a refusal, and a refusal is what a client that
   * never waited would also produce. This one cannot pass unless the wait ran, polled, and
   * ended on success — the listener does not exist when the election returns.
   */
  test('BOUNDED WAIT — the client polls and connects to a supervisor that appears late', async () => {
    const dir = freshDir('wait-succeeds');

    const r = rig(dir, async () => {
      // **Published INSIDE the election, because that is where §4.11.5 publishes.** The
      // issuance order writes the token, then the endpoint, then the write-ahead, and only
      // then spawns. Publishing before the call instead left `R` warm, so discovery returned
      // `endpoint_unreachable` rather than `no_supervisor` and the client correctly declined
      // to elect — the first draft of this arm failed for exactly that reason, and the fix is
      // in the fixture rather than in the trigger condition.
      const { endpoint, token } = publishGeneration(dir);
      // The listener arrives afterwards, which is the starting-supervisor window itself.
      setTimeout(() => { void startSupervisorStandIn(endpoint, token); }, 120);
      return { status: 'started', endpoint };
    }, { startWaitMs: 5_000, startPollMs: 20 });

    const out = await r.client.embed(QUERY);

    expect(out).toHaveLength(1);
    expect(out[0]).toBeInstanceOf(Float32Array);
    expect(r.elections).toHaveLength(1);
    // Item 20: a successful call emits NO availability event.
    expect(r.events).toEqual([]);
    // The wait genuinely polled rather than succeeding on a first attempt that happened to
    // land after the listener: more connects than the one a single discovery would make.
    expect(r.connects()).toBeGreaterThan(1);
  });

  /**
   * §4.7's bound actually binds when no supervisor ever accepts.
   *
   * The pair is published and nothing listens, so every poll fails to connect. The call must
   * return after roughly `startWaitMs` rather than spinning — and must not elect a second time.
   */
  test('BOUNDED WAIT — a supervisor that never accepts ends the wait at the bound', async () => {
    const dir = freshDir('wait-bounded');

    const r = rig(dir, async () => {
      // The pair a real election writes before spawning — and nothing ever binds it.
      const { endpoint } = publishGeneration(dir);
      return { status: 'started', endpoint };
    }, { startWaitMs: 300, startPollMs: 20 });

    const began = Date.now();
    const out = await r.client.embed(QUERY);
    const elapsed = Date.now() - began;

    expect(out).toEqual([null]);
    expect(r.elections).toHaveLength(1);
    expect(r.events.map((e) => e.reason)).toEqual(['unreachable']);
    // It waited…
    expect(elapsed).toBeGreaterThanOrEqual(300);
    // …and it stopped. A generous ceiling: this asserts boundedness, not scheduler timing, and
    // a tight bound here would be a flake rather than a stronger claim.
    expect(elapsed).toBeLessThan(10_000);
  });

  /**
   * The confusable negative for the arm above: an answering peer that cannot prove itself must
   * **not** be waited through.
   *
   * §4.7: *"A second proof failure returns null and emits the typed availability event."* A
   * wait that polled here would keep handing `nonce_c` to a squatter for the whole window, and
   * — because the two arms differ only in whether something answers — a client that polled
   * unconditionally would pass the bounded arm above while failing this property silently.
   *
   * The discriminator is the **connection count**: exactly discovery's own budget (the first
   * attempt plus §4.7's one paired reread), not one pair per poll.
   */
  test('a squatting peer is NOT waited through — the budget is discovery\'s, not the poll\'s', async () => {
    const dir = freshDir('wait-unproven');
    // A holder object, not a `let … | null`. TypeScript does not track mutations made inside
    // a closure, so a nullable local would narrow to `never` at the assertions below and the
    // arm would not compile — a property on a `const` sidesteps that without a cast.
    const squatter = { connections: (): number => 0 };

    const r = rig(dir, async () => {
      // The squatter is bound BEFORE the election returns, so the very first re-discovery of
      // the wait meets an answering-but-unprovable peer. That is the state §4.7 refuses to
      // keep retrying, and it is only reachable if the pair is published here.
      const { endpoint } = publishGeneration(dir);
      squatter.connections = (await startSquatter(endpoint)).connections;
      return { status: 'started', endpoint };
    }, { startWaitMs: 3_000, startPollMs: 20 });

    const began = Date.now();
    const out = await r.client.embed(QUERY);
    const elapsed = Date.now() - began;

    expect(out).toEqual([null]);
    expect(r.elections).toHaveLength(1);
    // Returned long before the 3 s bound — it did not poll.
    expect(elapsed).toBeLessThan(2_000);
    // Arrival-calibrated: the squatter really was reached, so the refusal is attributable to
    // the proof rather than to a peer that was never contacted.
    expect(squatter.connections()).toBeGreaterThan(0);
    expect(squatter.connections()).toBeLessThanOrEqual(2);
  });

  /**
   * A refusal is not a starting supervisor: no wait, no re-discovery, one typed event.
   *
   * `unavailable` rather than `unreachable`, on the distinction `ensureConnected` already
   * draws for `not_ready` — nothing is wrong with the channel, and a caller that retried on
   * `unreachable` would be retrying a deliberate refusal.
   */
  for (const reason of ['election_bound', 'gpu_posture', 'records_unusable', 'liveness_unanswerable'] as const) {
    test(`a blocked election (${reason}) is not waited on and emits exactly one unavailable`, async () => {
      // Cold `R`, and nothing is published: a blocked election writes no pair, so the state
      // after it is the state before it. What the arm measures is that the client does not
      // then spend the start-wait on a supervisor the election refused to create.
      const dir = freshDir(`blocked-${reason}`);
      const r = rig(dir, async () => ({ status: 'blocked', reason }),
        { startWaitMs: 3_000, startPollMs: 20 });

      const began = Date.now();
      const out = await r.client.embed(QUERY);
      const elapsed = Date.now() - began;

      expect(out).toEqual([null]);
      expect(r.elections).toHaveLength(1);
      expect(r.events.map((e) => e.reason)).toEqual(['unavailable']);
      expect(elapsed).toBeLessThan(2_000);
    });
  }

  test('a failed spawn emits exactly one unreachable and is not waited on', async () => {
    const dir = freshDir('spawn-failed');
    const r = rig(dir, async () => ({ status: 'failed', detail: 'no interpreter' }),
      { startWaitMs: 3_000, startPollMs: 20 });

    const began = Date.now();
    const out = await r.client.embed(QUERY);
    const elapsed = Date.now() - began;

    expect(out).toEqual([null]);
    // **This assertion was missing, and its absence made the first draft of this arm pass
    // while no election happened at all.** The arm published a pair before the call, so
    // discovery returned `endpoint_unreachable`, auto-start correctly declined, and the two
    // remaining expectations — all-null and one `unreachable` — were satisfied by the
    // pre-Rev-38 path. A green run said nothing about the property the arm names. Every arm
    // here that claims something about a spawn outcome asserts the election happened.
    expect(r.elections).toHaveLength(1);
    expect(r.events.map((e) => e.reason)).toEqual(['unreachable']);
    expect(elapsed).toBeLessThan(2_000);
  });

  /**
   * §4.3: *"losing clients wait bounded before spending their retry."*
   *
   * A lost race means some *other* instance holds the lock and is starting a supervisor, so the
   * outcome is the same window as our own start — and the client must wait through it rather
   * than reporting failure immediately. It must still not elect a second time.
   */
  test('a lost race is waited through like a start, and does not elect again', async () => {
    const dir = freshDir('lost-race');

    const r = rig(dir, async () => {
      // The pair is published here because in a lost race the OTHER instance's `elect` wrote
      // it — from this client's side the observable state is identical, which is precisely why
      // §4.3 gives both outcomes the same bounded wait.
      const { endpoint, token } = publishGeneration(dir);
      setTimeout(() => { void startSupervisorStandIn(endpoint, token); }, 100);
      return { status: 'lost_race' };
    }, { startWaitMs: 5_000, startPollMs: 20 });

    const out = await r.client.embed(QUERY);

    expect(out[0]).toBeInstanceOf(Float32Array);
    expect(r.elections).toHaveLength(1);
    expect(r.events).toEqual([]);
  });

  /**
   * A caller error must not reach the election path at all.
   *
   * `embed()` refuses an over-count batch **before** `ensureConnected`, and the comment there
   * names this consequence explicitly: *"A malformed call should not cause discovery, an
   * election, or a supervisor spawn."* That was written before an election existed; this is
   * the arm that makes it true rather than aspirational.
   */
  test('an invalid request never reaches the election', async () => {
    const dir = freshDir('invalid-request');
    const r = rig(dir, async () => ({ status: 'started', endpoint: 'unused' }));

    const out = await r.client.embed({ ...QUERY, texts: ['a', 'b'] });

    expect(out).toEqual([null, null]);
    expect(r.elections).toEqual([]);
    expect(r.events.map((e) => e.reason)).toEqual(['invalid_request']);
  });

  /**
   * §4.11.5 fails closed, so a corrupt record is not a cold start and must not elect.
   *
   * Malformed content remains excluded. CP-stm-093 adds a Linux-only route for
   * one valid/one absent record, through the existing lease-held model-owner
   * re-probe and counter validation. Windows keeps its original torn-pair refusal.
   */
  /**
   * **The gap a surviving mutation found.** Widening `shouldAutoStart` to include
   * `endpoint_unreachable` survived a green 14-arm run, because every arm here started from a
   * cold `R` and none held a *warm* one whose endpoint was dead. The narrowness of the trigger
   * is a decision with a reason, and until this arm it was asserted nowhere.
   *
   * Records exist, so something published an endpoint. Deciding it is dead belongs to
   * §4.11.3's repair — under the election lock, after a stable-snapshot re-probe, with
   * three-valued liveness — and a client that elected here would fork the singleton against a
   * supervisor that was merely slow to accept.
   */
  test('a WARM R with a dead endpoint does not elect DIRECTLY - it routes to repair', async () => {
    const dir = freshDir('warm-dead-endpoint');
    // Published before the call, so discovery yields `endpoint_unreachable`, not `no_supervisor`.
    publishGeneration(dir);

    // NO `repair` seam. Per `BrokerClientDependencies.repairOverride`, a client given
    // `electOverride` and no repair seam has declared it HAS NO PLATFORM, so repair refuses
    // rather than composing the real backend through its own dynamic imports.
    const r = rig(dir, async () => ({ status: 'started', endpoint: 'must-not-be-reached' }));

    const out = await r.client.embed(QUERY);

    expect(out).toEqual([null]);
    expect(r.elections).toEqual([]);
    expect(r.repairs).toEqual([]);
    expect(r.events.map((e) => e.reason)).toEqual(['unreachable']);
    // Arrival-calibrated: the endpoint really was probed, so the absence of an election is
    // attributable to the trigger condition rather than to a discovery that never ran. Two
    // attempts is 4.7 budget - the first plus the one paired reread.
    //
    // **This count is what caught the seam defect.** When repair first composed the real
    // backend regardless of the declared platform absence, this arm read 40 rather than 2:
    // the client reached real FFI, a real lock and real liveness probes through the repair
    // door. The number is load-bearing, not decoration.
    expect(r.connects()).toBe(2);
  });

  /**
   * 4.10 DD-10, the ROUTING half - and the reason the arm above is not sufficient on its own.
   *
   * That arm asserts what a client does with no platform. In production there IS a platform,
   * and `endpoint_unreachable` now reaches the repair actor: Stage A refused it in BOTH
   * `shouldAutoStart` and `triage`, so records naming a dead endpoint reached no path at all
   * and nothing in the system could ever clean up - 13.5.1 "a hung supervisor is never
   * detected or cleaned up... the custody actor is absent in practice".
   *
   * Reading the arm above as evidence that repair does not run would be reading a harness
   * property as a production one.
   */
  test('DD-10: endpoint_unreachable reaches the repair actor exactly once', async () => {
    const dir = freshDir('warm-dead-endpoint-repairs');
    publishGeneration(dir);

    const r = rig(
      dir,
      async () => ({ status: 'started', endpoint: 'must-not-be-reached' }),
      {},
      { repair: async () => ({ status: 'not_repaired', reason: 'liveness_unavailable' }) },
    );

    const out = await r.client.embed(QUERY);

    expect(out).toEqual([null]);
    // Repair ran; election did NOT. They are separate compositions and only one may run.
    expect(r.repairs.length).toBe(1);
    expect(r.repairs[0]?.status).toBe('endpoint_unreachable');
    expect(r.elections).toEqual([]);
    // A refusal starts nothing, so no bounded wait follows: still 4.7 two attempts.
    expect(r.connects()).toBe(2);
  });

  test('DD-10: a REPAIRED outcome is waited through like a start', async () => {
    const dir = freshDir('warm-dead-endpoint-repaired');
    publishGeneration(dir);

    const r = rig(
      dir,
      async () => ({ status: 'started', endpoint: 'must-not-be-reached' }),
      { startWaitMs: 120, startPollMs: 20 },
      { repair: async () => ({ status: 'repaired' }) },
    );

    const out = await r.client.embed(QUERY);

    expect(out).toEqual([null]);
    expect(r.repairs.length).toBe(1);
    // DISCRIMINATING: a successor was elected under the repair lease, so the client polls for
    // it exactly as a losing elector polls for the winner. Without the wait this would still
    // be 2. The confusable negative is the arm above, where a refusal produced no extra
    // connects at all - so the count separates "repaired" from "not repaired" rather than
    // merely showing that repair was called.
    expect(r.connects()).toBeGreaterThan(2);
  });

  test('CONTROL: a COLD R elects and never repairs - the branches are alternatives', async () => {
    const dir = freshDir('cold-elects-not-repairs');
    // No generation published, so discovery yields `no_supervisor` and `shouldAutoStart` fires.
    let repaired = 0;
    const r = rig(
      dir,
      async () => ({ status: 'lost_race' }),
      { startWaitMs: 60, startPollMs: 20 },
      { repair: async () => { repaired += 1; return { status: 'not_repaired', reason: 'x' }; } },
    );

    await r.client.embed(QUERY);

    // One heavy recovery action per establishment, never two: the `else if` is what makes the
    // election and the repair mutually exclusive within one call.
    expect(r.elections.length).toBe(1);
    expect(repaired).toBe(0);
  });

  /**
   * §4.7's shared budget: *"one call performs at most one reconnect in total."*
   *
   * **A second surviving mutation is what produced this arm, and the first diagnosis of it was
   * wrong.** Dropping `reconnectsUsed === 0` from the trigger survived, and the obvious reading
   * was that the conjunct is unreachable — `no_supervisor` comes from the `absent` branch,
   * which is decided before any probe. But `discover` is a **loop**: on its second iteration,
   * after spending the reconnect, it re-reads the pair, and if an idle exit or a rotation
   * removed the records in between it returns `no_supervisor` with `reconnectsUsed === 1`.
   *
   * So the conjunct does real work on an input the suite simply never supplied, which is a
   * coverage gap rather than an equivalent mutant. Electing there would spend a second connect
   * attempt on a call that has already spent its one.
   *
   * The records are removed from inside `beforeConnect` on the first attempt, which is the
   * only place that lands between discovery's two paired reads.
   */
  test('records vanishing mid-discovery do not elect — the one reconnect is already spent', async () => {
    const dir = freshDir('vanishing-records');
    publishGeneration(dir);

    const r = rig(
      dir,
      async () => ({ status: 'started', endpoint: 'must-not-be-reached' }),
      {},
      {
        beforeConnect: (attempt) => {
          // Remove the pair as the FIRST probe is made. Discovery's re-read then finds neither
          // record and reports a cold start — with its reconnect already consumed.
          // The exported constants, not literals: `rmSync(..., { force: true })` on a wrong
          // path succeeds silently, so a future rename would turn this into a no-op that still
          // looks like it ran.
          if (attempt === 1) {
            rmSync(join(dir, TOKEN_FILE), { force: true });
            rmSync(join(dir, ENDPOINT_FILE), { force: true });
          }
        },
      },
    );

    const out = await r.client.embed(QUERY);

    expect(out).toEqual([null]);
    expect(r.elections).toEqual([]);
    // Arrival-calibrated: exactly one probe happened before the records vanished, so the
    // refusal is attributable to the spent budget rather than to a discovery that never ran.
    expect(r.connects()).toBe(1);
  });

  for (const shape of ['token-only', 'endpoint-only'] as const) test(`structurally torn ${shape} enters guarded election on Linux only`, async () => {
    const dir = freshDir(`torn-${shape}`);
    if (shape === 'token-only') writeToken(dir, generateToken());
    else writeEndpoint(dir, freshEndpointName(dir));
    const r = rig(dir, async () => ({ status: 'blocked', reason: 'liveness_unanswerable' }));
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.elections.length).toBe(process.platform === 'linux' ? 1 : 0);
    expect(r.events.map(e => e.reason)).toEqual([process.platform === 'linux' ? 'unavailable' : 'unreachable']);
    expect(r.connects()).toBe(0);
  });

  for (const malformed of ['token', 'endpoint', 'both'] as const) test(`malformed ${malformed} content never enters auto-election`, async () => {
    const dir = freshDir(`malformed-${malformed}`);
    if (malformed !== 'endpoint') writeFileSync(join(dir, TOKEN_FILE), '{"schema":"wrong"}', { mode: 0o600 });
    if (malformed !== 'token') writeFileSync(join(dir, ENDPOINT_FILE), '{"schema":"wrong"}', { mode: 0o600 });
    const r = rig(dir, async () => ({ status: 'started', endpoint: 'must-not-start' }));
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.elections).toEqual([]);
    expect(r.events.map(e => e.reason)).toEqual(['unreachable']);
  });

  for (const code of ['EAGAIN', 'EWOULDBLOCK', 'ENOSYS', 'ECONNREFUSED', 'ENOENT'] as const) test(`typed connect ${code} preserves Linux backlog non-observation versus repairable refusal`, async () => {
    const dir = freshDir(`typed-connect-${code}`);
    publishGeneration(dir);
    const r = rig(dir, async () => ({ status: 'started', endpoint: 'must-not-elect' }),
      { startWaitMs: 60, startPollMs: 10 }, { connectErrorCode: code,
        repair: async () => ({ status: 'not_repaired', reason: 'test-observed-refusal' }) });
    expect(await r.client.embed(QUERY)).toEqual([null]);
    expect(r.connects()).toBeGreaterThan(0);
    expect(r.elections).toEqual([]);
    const backlog = process.platform === 'linux' && (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'ENOSYS');
    expect(r.repairs.length).toBe(backlog ? 0 : 1);
    if (!backlog) expect(r.repairs[0].status).toBe('endpoint_unreachable');
    if (process.platform === 'linux' && code === 'ENOSYS') expect(r.client.startup_detail).toMatchObject({
      cause: 'linux_kernel_capability_unavailable', retryable: true, source: 'this_provider' });
  });
});

/* ------------------------------------------------------------------------- */

/**
 * `mapElectionOutcome` — every member of the union, driven directly.
 *
 * **This block exists because a mutation SURVIVED a green 14-arm run.** Reporting `lost_race`
 * as a failure changed nothing observable, because the mapping lived inside `runElection`
 * *below* the `electOverride` early return — so every arm above bypassed it. The override's
 * own documentation claimed a bounded scope, and the boundary was real but one line wider than
 * stated: the mapping is on the **production** side of the seam and no in-process arm could
 * reach it. Extracting it as a pure total function is what makes each branch drivable, and is
 * the same move pass 9 made for `parseSupervisorArguments`.
 */
describe('CP-063 §4.3 — ElectionOutcome → AutoStartOutcome', () => {
  const CASES: ReadonlyArray<{
    readonly outcome: Parameters<typeof mapElectionOutcome>[0];
    readonly expected: AutoStartOutcome;
  }> = [
    { outcome: { status: 'elected', endpoint: '\\\\.\\pipe\\gen-1' }, expected: { status: 'started', endpoint: '\\\\.\\pipe\\gen-1' } },
    { outcome: { status: 'lost_race' }, expected: { status: 'lost_race' } },
    { outcome: { status: 'blocked' }, expected: { status: 'blocked', reason: 'election_bound' } },
    { outcome: { status: 'gpu_blocked' }, expected: { status: 'blocked', reason: 'gpu_posture' } },
    { outcome: { status: 'records_unusable' }, expected: { status: 'blocked', reason: 'records_unusable' } },
    { outcome: { status: 'liveness_unanswerable' }, expected: { status: 'blocked', reason: 'liveness_unanswerable' } },
    { outcome: { status: 'spawn_failed', detail: 'no interpreter' }, expected: { status: 'failed', detail: 'no interpreter' } },
  ];

  for (const { outcome, expected } of CASES) {
    test(`${outcome.status} maps to ${expected.status}`, () => {
      expect(mapElectionOutcome(outcome)).toEqual(expected);
    });
  }

  /**
   * The three refusals collapse to one `status` and must NOT collapse to one `reason`.
   *
   * A count-based assertion — "all three are blocked" — is satisfied by a mapping that threw
   * the reason away, and §4.11.6's posture refusal would then be indistinguishable from an
   * ordinary cross-generation bound in the only record a caller sees.
   */
  test('the four refusals stay distinguishable by reason', () => {
    // `liveness_unanswerable` joined this set at Rev 40 (F-8), and it is the one the set
    // exists for. Through Rev 39 it WAS `records_unusable` — same member, discriminated only
    // by a string prefix inside `detail`. The two refuse identically and are remedied
    // oppositely: a corrupt `generations` record is sticky and clearing it is a destructive
    // operator act, while an unanswerable liveness verdict clears itself on retry. A caller
    // that could not tell them apart would send an operator to clear records that were not
    // corrupt, for a condition that would have healed on its own.
    const reasons = (['blocked', 'gpu_blocked', 'records_unusable', 'liveness_unanswerable'] as const)
      .map((status) => mapElectionOutcome({ status }))
      .map((o) => (o.status === 'blocked' ? o.reason : `NOT-BLOCKED:${o.status}`));

    expect(reasons).toEqual(['election_bound', 'gpu_posture', 'records_unusable', 'liveness_unanswerable']);
    expect(new Set(reasons).size).toBe(4);
  });

  /**
   * Totality is enforced by the COMPILER, not here, and this arm records where.
   *
   * There is no runtime enumeration of `ElectionOutcome` to compare against — it is a type.
   * The guard is that {@link BrokerClient} passes the genuine union into this function at the
   * one site where the real type is in scope, so an EIGHTH member fails to compile. That guard
   * is verified by a `tsc` positive control (evidence §25), not asserted here: an arm claiming
   * a compile-time property it cannot evaluate would be an assertion whose passing is not
   * evidence of the property it names.
   *
   * The literal count below is the runtime half, and it earned its place at Rev 40: adding
   * `liveness_unanswerable` (F-8) made this arm fail, which is exactly what a pin against
   * silent narrowing is for. Seven members, seven cases.
   */
  test('every case in this block is a distinct status — the population is not silently narrowed', () => {
    expect(new Set(CASES.map((c) => c.outcome.status)).size).toBe(CASES.length);
    expect(CASES).toHaveLength(7);
  });
});
