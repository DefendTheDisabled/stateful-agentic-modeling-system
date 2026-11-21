/**
 * CP-063 Stage B — the CONNECT bound: a connect abandoned at its deadline is its own outcome.
 *
 * Authored: Partner-Opus 2026-09-05 (CP-063 Rev 45 + the Rev-46 queue, Stage-B §b8).
 * Frozen by: §4.4 (the handshake deadline), §4.7 (the shared retry budget and the bounded
 * start wait), §4.11.3 (M-3's two consecutive failures), §7.2b (`tests/integration/
 * embedding-broker-*`).
 *
 * ## What is under test, and why it needed a member of its own
 *
 * §4.4's handshake deadline is armed *after* `connect` resolves. Evidence §b6 §2 measured what
 * that costs on Windows: a connect against a named pipe with no free instance does not fail —
 * it blocks inside `WaitNamedPipeW` and returns `ECONNREFUSED` at **30,005.57 ms**. That
 * exceeds every foreground budget on `webgpu/fp16` (largest 11,120 ms) and every scalar budget
 * on CPU/q8 (query 14,600, document 16,400, `document_batch(1)` 16,850), so one saturated
 * listener could hold such a caller past its entire budget inside a single syscall.
 *
 * The brief that commissioned this work called 14,600 ms *"§4.7's largest foreground budget"*;
 * it is the **smallest** — `constants.ts:479` puts `document_batch(128)` at 74,000 ms. The
 * corrected figure is what this file states (evidence §b8 §7).
 *
 * The remedy is a bound in `BrokerClient.connectWithin`, and the *classification* is the whole
 * difficulty. Evidence §b7 §8 established that neither existing member can carry it:
 *
 *   - **`endpoint_busy` cannot**, because `client.ts`'s `proven` and `monitor.ts`'s
 *     `peer_busy` both rest on the entailment *a live peer wrote the typed frame*. A connect
 *     that never resolved satisfies neither, and routing it through `endpoint_busy` would
 *     silently weaken D2's own safety argument.
 *   - **`endpoint_unreachable` cannot**, because that member **is** repair-eligible — and it
 *     must stay so. The platform's own refusal means thirty seconds with no free instance,
 *     i.e. a listener that is not accepting, which is exactly §13.5.1's DD-10 case.
 *
 * So a five-second abandonment and a thirty-second platform refusal must classify
 * *differently*. The injected client arms plus the direct mapping/triage pairs establish that
 * composition. The real-listener arms establish occurrence, bound timing and disposal; since
 * Rev 51 they do not directly expose the internal discovery member.
 *
 * ## The two sites the compiler cannot cover, and why they are here
 *
 * `tsc` covers the monitor path: `probeUnderLock`'s catch-all narrows `reason` to a three-way
 * union, so an unhandled `ProbeOutcome` member fails to compile there. It covers **nothing**
 * on the client path — `client.ts`'s `proven` and `stillStarting` are `===` chains, and a chain
 * admits a new member silently.
 *
 * That is not a supposition. It was measured before these arms were written: a planted
 * `ProbeOutcome` member produced `TS2322` in `discovery.ts` and `monitor.ts` and **nothing** in
 * `client.ts`; a planted `DiscoveryFailure` member produced `TS2366` in `monitor.ts`'s `triage`
 * and **nothing** in `client.ts`. Both sites therefore carry an arm here, and each carries a
 * mutation that reddens it.
 *
 * ## The real-pipe arms, and what makes them more than a slow unit test
 *
 * The direct `discover`/`triage` pairs decide what those modules do with a scripted
 * `connect_timeout`; they cannot show that the client produces one. The bound-only client arms
 * below decide timing, socket use and disposal. Client classification remains armed separately:
 * the resolved-before-bound arm reaches `endpoint_unreachable` repair, while the §4.7 arm's
 * extra connects plus empty repair ledger fail if expiry leaves `isInitialStartTransient`.
 * These injected arms cannot establish that the physical condition **occurs**. The
 * starved-listener arms do that, using §b6's own instrument: the production listener shape (`createServer()` +
 * `listen(path)`, no backlog argument) with its accept loop starved by a synchronous spin in a
 * child process, so the runtime cannot replenish the pipe instances it pre-created.
 *
 * Saturation is **calibrated, not assumed**. §b6 measured the pre-created pool at 4 and noted
 * that neither that number nor the 30 s bound was read from source. A fixture that filled a
 * pool of 4 and silently connected against a pool of 8 would produce a passing arm that tested
 * nothing, so {@link saturate} keeps opening filler connections until one of them *fails to
 * resolve*, and reports how many that took. An arm whose fixture never reached saturation
 * fails rather than skips.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-connect-bound.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AvailabilitySeam,
  type AvailabilityUpdate,
} from '../../src/embedding/broker/availability.js';
import {
  BrokerClient,
  FOREGROUND_ESTABLISHMENT_PATIENCE_MS,
  type ClientDiagnostic,
  type RepairOutcome,
} from '../../src/embedding/broker/client.js';
import { HANDSHAKE_DEADLINE_MS } from '../../src/embedding/broker/constants.js';
import {
  discover,
  type DiscoveryResult,
  type ProbeOutcome,
} from '../../src/embedding/broker/discovery.js';
import { buildComparedCore, type ComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import {
  enteredRepair,
  monitor,
  triage,
  type MonitorDependencies,
  type MonitorStep,
} from '../../src/embedding/broker/monitor.js';
import { generateToken } from '../../src/embedding/broker/protocol.js';
import type { AutoStartConfig } from '../../src/embedding/broker/client.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { privateParentPath } from '../fixtures/external-material.js';

const IS_WINDOWS = process.platform === 'win32';

const RAW_ROOT = privateParentPath('Artifacts_Agents', 'evidence', 'cp063', 'stage-b', 'raw', 'b8');

/**
 * Present ⇒ run the 30-second platform-bound reproduction. Its contents are the run id.
 *
 * Gated by a **file** rather than an environment variable for the reason
 * `embedding-broker-capacity.test.ts` records: `tests/isolation/supervisor.ts` builds the
 * child's environment from `SAFE_INHERITED_ENV_KEYS` and passes nothing else through, so a
 * variable would never arrive and the arm would skip while reporting the gate as unset.
 */
const PLATFORM_BOUND_MARKER = join(RAW_ROOT, 'MEASURE-PLATFORM-BOUND');
const MEASURE_PLATFORM_BOUND = existsSync(PLATFORM_BOUND_MARKER);
// Said at load, so a run that selects only a gated case (-t) still prints why it skipped.
if (!MEASURE_PLATFORM_BOUND) {
  process.stderr.write(
    `[cp063-b8] platform-bound reproduction NOT run: marker absent at ${PLATFORM_BOUND_MARKER}\n`);
}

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

const QUERY = { kind: 'query' as const, texts: ['connect bound'], serviceClass: 'foreground' as const };

let root: string;
const openSockets: Socket[] = [];
const spawned: Array<{ kill(): void }> = [];

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp063-connect-bound-')); });
afterAll(() => {
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const p of spawned) { try { p.kill(); } catch { /* gone */ } }
  // A fake socket holds the loop for as long as it is "open" (see {@link fakeSocket}); one
  // that an arm never destroyed would otherwise outlive this file and stall the suite.
  for (const release of fakeSocketReleases) { try { release(); } catch { /* gone */ } }
});

/** A directory with a valid, readable generation pair — what discovery requires to probe. */
function freshPair(name: string): { dir: string; endpoint: string } {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeToken(dir, generateToken());
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);
  return { dir, endpoint };
}

/* ------------------------------------------------------------------------- */
/* §4.3 — discovery maps the probe outcome to its own member                  */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.3 — a connect abandoned at its bound is `endpoint_connect_timeout`', () => {
  /** A probe that answers from a script, so `discover`'s budget behaviour is observable. */
  const scripted = (outcomes: readonly ProbeOutcome[]): { probe: () => Promise<ProbeOutcome>; calls: () => number } => {
    let n = 0;
    return {
      probe: async () => outcomes[Math.min(n++, outcomes.length - 1)]!,
      calls: () => n,
    };
  };

  test('a persistent connect timeout ends as `endpoint_connect_timeout`, budget spent', async () => {
    const { dir } = freshPair('discover-timeout');
    const s = scripted([{ status: 'connect_timeout', detail: 'connect deadline' }]);

    const result = await discover(dir, s.probe);

    expect(result.status).toBe('endpoint_connect_timeout');
    // §4.7's one shared allowance, spent — not a second budget of its own.
    expect(result.reconnectsUsed).toBe(1);
    expect(s.calls()).toBe(2);
  });

  /**
   * The CONFUSABLE NEGATIVE that makes the arm above discriminate.
   *
   * Same harness, same budget, same call count — one field of the probe outcome differs, and
   * the discovery status must differ with it. Without this, `endpoint_connect_timeout` could
   * be the fixture's fixed output rather than the classification under test.
   */
  test('DISCRIMINATING — the same shape with `unreachable` still ends as `endpoint_unreachable`', async () => {
    const { dir } = freshPair('discover-unreachable');
    const s = scripted([{ status: 'unreachable', detail: 'ECONNREFUSED' }]);

    const result = await discover(dir, s.probe);

    expect(result.status).toBe('endpoint_unreachable');
    expect(result.reconnectsUsed).toBe(1);
    expect(s.calls()).toBe(2);
  });

  test('one transient connect timeout is retried, and then connects', async () => {
    const { dir } = freshPair('discover-transient');
    const health = {
      protocolVersion: '1', buildIdentity: 'x', singletonScope: null, workerGeneration: 'g',
      state: 'ready' as const, executionProfile: PROFILE,
      runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' as const } },
    };
    const s = scripted([
      { status: 'connect_timeout', detail: 'connect deadline' },
      { status: 'healthy', health },
    ]);

    const result = await discover(dir, s.probe);

    expect(result.status).toBe('connected');
    expect(result.reconnectsUsed).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* §4.11.3 — triage refuses it, and `endpoint_unreachable` still passes        */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.3 — the connect timeout is NOT repair-eligible', () => {
  const CONTEXT = { drainingForMs: null, stuckDrainingAfterMs: 75_000 };

  test('triage refuses `endpoint_connect_timeout` with its own reason', () => {
    expect(triage({ status: 'endpoint_connect_timeout', detail: 'connect deadline' }, CONTEXT))
      .toBe('connect_timeout');
  });

  /**
   * The CONFUSABLE NEGATIVE, and the one that matters most in this file.
   *
   * The temptation the design had to refuse was folding the new condition into
   * `endpoint_unreachable`, which is one line shorter and reads as harmless. It is not: that
   * member is *admitted* here, so folding would make a saturated-but-healthy supervisor
   * repair-eligible after five seconds. This arm is what fails if the two are ever collapsed.
   */
  test('DISCRIMINATING — `endpoint_unreachable` is still ADMITTED, and must be', () => {
    expect(triage({ status: 'endpoint_unreachable', detail: 'peer closed' }, CONTEXT)).toBeNull();
  });

  test('and `endpoint_busy` is still refused as `peer_busy` — the neighbouring refusal is unmoved', () => {
    expect(triage({ status: 'endpoint_busy', detail: 'peer at pre-handshake capacity' }, CONTEXT))
      .toBe('peer_busy');
  });
});

/* ------------------------------------------------------------------------- */
/* §4.11.3 — M-3's SECOND probe: a non-observation is not a second failure     */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.11.3 — an M-3 second probe that times out settles non-destructively', () => {
  interface Rig {
    readonly steps: MonitorStep[];
    readonly livenessCalls: () => number;
    readonly terminateCalls: () => number;
    readonly deps: MonitorDependencies;
  }

  function monitorRig(second: ProbeOutcome): Rig {
    const steps: MonitorStep[] = [];
    let livenessCalls = 0;
    let terminateCalls = 0;
    let probeCalls = 0;

    const deps: MonitorDependencies = {
      lock: { tryAcquire: async () => ({ release: async () => { /* held in-process */ } }) },
      // Probe 1 always fails proof — the entrance M-3 exists for. Probe 2 is the variable.
      probe: async () => (probeCalls++ === 0
        ? { status: 'proof_failed', detail: 'server proof did not verify' }
        : second),
      tree: {
        treeLiveness: async () => { livenessCalls += 1; return 'unavailable'; },
        terminateTree: async () => { terminateCalls += 1; return { terminated: false, deathVerified: false }; },
      },
      // Step 4 is unreachable in both arms below — each returns before it, and the outcome
      // status is what establishes that rather than a promise about this object.
      election: {} as unknown as MonitorDependencies['election'],
      sleep: async () => { /* M-3's gap, without spending it */ },
      note: (step) => { steps.push(step); },
    };

    return { steps, livenessCalls: () => livenessCalls, terminateCalls: () => terminateCalls, deps };
  }

  test('DECISIVE — first probe fails proof, second times out ⇒ released, nothing terminated', async () => {
    const { dir } = freshPair('m3-second-timeout');
    const rig = monitorRig({ status: 'connect_timeout', detail: 'connect deadline' });

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'server proof did not verify' },
        lockWaitMs: 100,
        executionProvider: 'cpu',
        triageContext: { drainingForMs: null, stuckDrainingAfterMs: 75_000 },
      },
      rig.deps,
    );

    expect(outcome.status).toBe('connect_timeout');
    expect(enteredRepair(outcome)).toBe(false);
    // The destructive branch was never entered — `treeLiveness` is the first thing past M-3,
    // and `enteredRepair` alone could not tell "repair released" from "repair never wired".
    expect(rig.livenessCalls()).toBe(0);
    expect(rig.terminateCalls()).toBe(0);
    expect(rig.steps).toEqual(['repair_triage_passed', 'repair_lock_held', 'repair_probe_failed_first']);
  });

  /**
   * The CONFUSABLE NEGATIVE: the identical episode with a real second failure.
   *
   * One field of the second probe outcome differs, and the sequence must reach the tree
   * instrument. Without this the arm above would pass on a monitor that never terminates
   * anything — which is exactly the shape §13.5.1's DD-10 row was written against.
   */
  test('DISCRIMINATING — the same episode with a real second failure REACHES the tree', async () => {
    const { dir } = freshPair('m3-second-failure');
    const rig = monitorRig({ status: 'proof_failed', detail: 'server proof did not verify' });

    const outcome = await monitor(
      {
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'server proof did not verify' },
        lockWaitMs: 100,
        executionProvider: 'cpu',
        triageContext: { drainingForMs: null, stuckDrainingAfterMs: 75_000 },
      },
      rig.deps,
    );

    expect(outcome.status).toBe('repair_incomplete');
    expect(enteredRepair(outcome)).toBe(true);
    expect(rig.livenessCalls()).toBe(1);
    expect(rig.steps).toContain('repair_probe_failed_second');
  });
});

/* ------------------------------------------------------------------------- */
/* The client rig — an injected connect, so the bound is driven exactly        */
/* ------------------------------------------------------------------------- */

/** What `deps.connect` resolved or rejected with, and when, per attempt. */
interface ConnectRecord {
  readonly attempt: number;
  readonly startedMs: number;
  settledMs: number | null;
  outcome: 'resolved' | 'rejected' | 'pending';
}

/** Every fake socket ever built, so a leaked one cannot outlive the file. */
const fakeSocketReleases: Array<() => void> = [];

/**
 * A `Socketish` that records its own destruction — **and holds the event loop while it is
 * open**, exactly as a real socket does.
 *
 * `on`/`once` are no-ops: `FramedChannel` registers `data`/`end`/`close` and never hears from
 * any of them, so a client handed this socket reaches its handshake deadline — which is the
 * behaviour the "resolved before the bound" arm needs.
 *
 * ## The `setInterval` is fidelity, not a hack, and it was earned by a false result
 *
 * The first version was a plain object with no handles. That is not a faithful stand-in for a
 * socket, and the difference is not cosmetic: `client.ts` deliberately `unref`s its handshake
 * deadline *because a live socket holds the loop open* — its own comment states the rule. Hand
 * the client a socket that holds nothing and every unref'd timer in the code under test stops
 * firing, so the arm hangs on a defect it invented. Measured: the "resolved before the bound"
 * arm sat past its own 30,000 ms timeout with no verdict at all.
 *
 * An arm whose fixture disables the mechanism under test is worse than no arm, because it
 * fails in a way that looks like a product defect. The interval is released on `destroy()`,
 * which is the same lifetime a real socket's handle has.
 */
function fakeSocket(): { socket: unknown; destroyed: () => boolean } {
  let destroyed = false;
  const hold = setInterval(() => { /* holds the loop, as an open socket does */ }, 1_000);
  const release = (): void => { clearInterval(hold); };
  fakeSocketReleases.push(release);
  const socket = {
    on: (): unknown => socket,
    once: (): unknown => socket,
    write: (): boolean => true,
    destroy: (): void => { destroyed = true; release(); },
    get destroyed(): boolean { return destroyed; },
  };
  return { socket, destroyed: () => destroyed };
}

interface ClientRig {
  readonly client: BrokerClient;
  readonly availability: AvailabilitySeam;
  readonly events: AvailabilityUpdate[];
  readonly repairs: DiscoveryResult[];
  readonly connects: ConnectRecord[];
}

function autoStart(over: Partial<AutoStartConfig> = {}): AutoStartConfig {
  return {
    supervisorEntry: join(root, 'UNUSED-supervisor-main.ts'),
    workerEntry: join(root, 'UNUSED-worker.ts'),
    cacheRoot: join(root, 'UNUSED-cache'),
    buildIdentity: 'cp063-connect-bound',
    executionProvider: 'cpu',
    lockWaitMs: 250,
    startWaitMs: 400,
    startPollMs: 20,
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
    ...over,
  };
}

/**
 * A client whose `connect` is supplied by the arm.
 *
 * When auto-start is composed, `electOverride` and `repairOverride` are both supplied
 * deliberately. `runRepair` is the only place a client's own discovery trigger becomes
 * observable from outside. With `electOverride` set and no repair override the client declares
 * itself platform-less, so the trigger would never be recorded; neither seam changes what
 * discovery classified. Bound-only arms set `autoStart: false` and therefore prove socket
 * use/timing only; the resolved-before and §4.7 arms retain the client-side classification
 * consequences that the direct scripted pairs cannot establish.
 */
function clientRig(
  dir: string,
  connectImpl: (endpoint: string, record: ConnectRecord) => Promise<unknown>,
  options: {
    handshakeTimeoutMs?: number;
    startWaitMs?: number;
    startPollMs?: number;
    elected?: boolean;
    autoStart?: boolean;
    onDiagnostic?: (diagnostic: ClientDiagnostic) => void;
    repairOverride?: (trigger: DiscoveryResult) => Promise<RepairOutcome>;
    /** Run when the election is asked for — where a fixture publishes the pair a real
     *  supervisor publishes at §4.8 step 4, before its model is loaded. */
    onElect?: () => void;
  } = {},
): ClientRig {
  const events: AvailabilityUpdate[] = [];
  const seam = new AvailabilitySeam();
  seam.subscribe((u) => { events.push(u); });

  const repairs: DiscoveryResult[] = [];
  const connects: ConnectRecord[] = [];
  const t0 = Date.now();

  const client = new BrokerClient(
    {
      runtimeDirectory: dir,
      expectedProfile: PROFILE,
      embeddingMode: 'cpu_only',
      ...(options.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
      ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
    },
    {
      connect: (endpoint) => {
        const record: ConnectRecord = {
          attempt: connects.length + 1, startedMs: Date.now() - t0, settledMs: null, outcome: 'pending',
        };
        connects.push(record);
        return connectImpl(endpoint, record).then(
          (socket) => { record.settledMs = Date.now() - t0; record.outcome = 'resolved'; return socket as never; },
          (error: unknown) => { record.settledMs = Date.now() - t0; record.outcome = 'rejected'; throw error; },
        );
      },
      nowMs: () => Date.now(),
      availability: seam,
      ...(options.autoStart === false ? {} : {
        autoStart: autoStart({
          ...(options.startWaitMs === undefined ? {} : { startWaitMs: options.startWaitMs }),
          ...(options.startPollMs === undefined ? {} : { startPollMs: options.startPollMs }),
        }),
        electOverride: async () => (options.onElect?.(), options.elected === true
          ? { status: 'started' as const, endpoint: 'unused' }
          // Only reached by an arm that opts into election; every other arm's discovery status
          // is not `no_supervisor`, so `shouldAutoStart` is false and this is never called.
          : { status: 'failed' as const, detail: 'b8: this arm does not elect' }),
        repairOverride: options.repairOverride ?? (async (trigger: DiscoveryResult): Promise<RepairOutcome> => {
          repairs.push(trigger);
          return { status: 'not_repaired', reason: 'b8_observation_only' };
        }),
      }),
    },
  );

  return { client, availability: seam, events, repairs, connects };
}

/* ------------------------------------------------------------------------- */
/* The bound: timing, socket use, disposal                                     */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.4 — the connect bound fires and disposes of what it abandoned', () => {
  const BOUND = 300;

  test('DECISIVE — a connect that never resolves is abandoned at the bound, not awaited', async () => {
    const { dir } = freshPair('bound-never');
    const rig = clientRig(dir, async () => new Promise(() => { /* never settles */ }), {
      handshakeTimeoutMs: BOUND,
      autoStart: false,
    });

    const started = Date.now();
    const vectors = await rig.client.embed(QUERY);
    const elapsed = Date.now() - started;

    expect(vectors).toEqual([null]);
    // Two connects — discovery's attempt and §4.7's one shared reconnect — each bounded.
    expect(rig.connects).toHaveLength(2);
    for (const c of rig.connects) expect(c.outcome).toBe('pending');
    // The whole call is ~2 × BOUND. The upper bound is what would fail if the bound were not
    // applied at all: an unbounded call against this connect never returns.
    expect(elapsed).toBeGreaterThanOrEqual(BOUND * 2 * 0.8);
    expect(elapsed).toBeLessThan(BOUND * 2 + 2_000);
  }, 30_000);

  /**
   * The CONFUSABLE NEGATIVE for the bound itself: the same fake connect, resolving on the
   * other side of it.
   *
   * One variable differs — when the connect resolves — and both socket use and downstream
   * classification must flip. Under Rev 51 the timeout side is observed through the adjacent
   * initial-wait arm (`>2` connects and no repair), because that status is intentionally routed
   * before triage; this resolved side remains observable at the repair seam. The direct
   * `discover`/`triage` pairs above independently bind both internal members.
   */
  test('DISCRIMINATING — resolving BEFORE the bound is used and is `endpoint_unreachable`', async () => {
    const { dir } = freshPair('bound-before');
    const sockets: Array<{ destroyed: () => boolean }> = [];
    const rig = clientRig(dir, async () => {
      await new Promise((r) => { setTimeout(r, BOUND / 6); });
      const f = fakeSocket();
      sockets.push(f);
      return f.socket;
    }, { handshakeTimeoutMs: BOUND });

    const vectors = await rig.client.embed(QUERY);

    expect(vectors).toEqual([null]);
    expect(rig.repairs).toHaveLength(1);
    expect(rig.repairs[0]!.status).toBe('endpoint_unreachable');
    // The socket WAS handed to the handshake rather than disposed as a late connect.
    expect(sockets.length).toBeGreaterThanOrEqual(1);
    for (const c of rig.connects) expect(c.outcome).toBe('resolved');
  }, 30_000);

  test('DECISIVE — a socket that arrives AFTER the bound is destroyed, never leaked', async () => {
    const { dir } = freshPair('bound-disposal');
    const sockets: Array<{ destroyed: () => boolean }> = [];
    const rig = clientRig(dir, async () => {
      // Resolves well past the bound: the client has abandoned this connect and moved on.
      await new Promise((r) => { setTimeout(r, BOUND * 2); });
      const f = fakeSocket();
      sockets.push(f);
      return f.socket;
    }, { handshakeTimeoutMs: BOUND, autoStart: false });

    const vectors = await rig.client.embed(QUERY);
    expect(vectors).toEqual([null]);

    // Wait past the late resolution of BOTH abandoned connects, then require every socket
    // that ever appeared to have been destroyed. A leaked socket here is a leaked descriptor
    // and — against a real listener — a pipe instance held on a peer already short of them.
    await new Promise((r) => { setTimeout(r, BOUND * 2); });
    expect(sockets.length).toBe(2);
    for (const s of sockets) expect(s.destroyed()).toBe(true);
  }, 30_000);

  test('a connect that REJECTS after abandonment is absorbed — no second fault, no extra event', async () => {
    const { dir } = freshPair('bound-late-reject');
    const rig = clientRig(dir, async () => {
      await new Promise((r) => { setTimeout(r, BOUND * 2); });
      throw new Error('late connect failure, after the bound');
    }, { handshakeTimeoutMs: BOUND, autoStart: false });

    const vectors = await rig.client.embed(QUERY);
    expect(vectors).toEqual([null]);

    // The late rejections land here. If they were unhandled the runtime would report them
    // against this test rather than against the client's own failure path.
    await new Promise((r) => { setTimeout(r, BOUND * 2); });
    expect(rig.events).toHaveLength(1);
  }, 30_000);
});

/* ------------------------------------------------------------------------- */
/* client.ts `proven` — the availability reason, at a compiler-blind site      */
/* ------------------------------------------------------------------------- */

describe('CP-063 §9.1 item 20 — a connect timeout reports `unreachable`, exactly once', () => {
  /**
   * The arm for `client.ts`'s `proven` chain.
   *
   * `proven` decides `unavailable` vs `unreachable`, and rests on *a live peer affirmatively
   * said something*. A connect that never resolved said nothing, so it takes the `unreachable`
   * side. The mutation that reddens this is folding the member into `endpoint_busy`, which
   * would report a peer as having answered when nothing did.
   */
  test('DECISIVE — exactly one event, and its reason is `unreachable` not `unavailable`', async () => {
    const { dir } = freshPair('reason-connect-timeout');
    const rig = clientRig(dir, async () => new Promise(() => { /* never settles */ }), {
      handshakeTimeoutMs: 200,
      autoStart: false,
    });

    const vectors = await rig.client.embed(QUERY);

    expect(vectors).toEqual([null]);
    expect(rig.events).toEqual([{ reason: 'unreachable' }]);
  }, 30_000);
});

describe('CP-063 §9.1 item 20 — an unexpected establishment rejection still reports', () => {
  test('all callers abandoned → one diagnosed late refusal; a re-entrant call starts fresh', async () => {
    const { dir } = freshPair('establishment-rejection');
    const diagnostics: ClientDiagnostic[] = [];
    let repairCalls = 0;
    const rig = clientRig(dir, async () => fakeSocket().socket, {
      handshakeTimeoutMs: 20,
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
        throw new Error('a diagnostic sink cannot replace the original failure');
      },
      repairOverride: async () => {
        repairCalls += 1;
        if (repairCalls === 1) {
          await new Promise((resolve) => {
            setTimeout(resolve, FOREGROUND_ESTABLISHMENT_PATIENCE_MS + 750);
          });
          throw new Error('deliberate unexpected establishment rejection');
        }
        return { status: 'not_repaired', reason: 're-entrant control' };
      },
    });

    let reentrant: Promise<(Float32Array | null)[]> | null = null;
    let firstEvent!: () => void;
    const firstEventSeen = new Promise<void>((resolve) => { firstEvent = resolve; });
    rig.availability.subscribe(() => {
      if (reentrant !== null) return;
      reentrant = rig.client.embed({ ...QUERY, serviceClass: 'background' });
      firstEvent();
    });

    // The only foreground caller abandons before the injected programming error arrives.
    expect(await rig.client.embed(QUERY)).toEqual([null]);
    expect(rig.events).toEqual([]);
    expect(diagnostics).toEqual([]);

    let missingEventTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        firstEventSeen,
        new Promise<never>((_, reject) => {
          missingEventTimer = setTimeout(() => {
            reject(new Error('late establishment verdict never emitted'));
          }, 2_500);
        }),
      ]);
    } finally {
      if (missingEventTimer !== null) clearTimeout(missingEventTimer);
    }
    expect(reentrant).not.toBeNull();
    expect(await reentrant!).toEqual([null]);

    expect(diagnostics).toEqual([{ kind: 'establishment_rejected', thrown: 'error' }]);
    expect(rig.events).toEqual([{ reason: 'unreachable' }, { reason: 'unreachable' }]);
    // Two discovery attempts per establishment. If rejection never sets `settled`, the
    // listener joins the rejected slot and these remain 2/1 rather than 4/2.
    expect(rig.connects).toHaveLength(4);
    expect(repairCalls).toBe(2);
    await rig.client.close();
  }, 10_000);
});

/* ------------------------------------------------------------------------- */
/* client.ts `stillStarting` — the bounded wait, at the other blind site       */
/* ------------------------------------------------------------------------- */

describe('CP-063 §4.7 — a starting supervisor whose connects time out is WAITED for', () => {
  test('an INITIAL endpoint_connect_timeout waits before triage and never enters repair', async () => {
    const { dir } = freshPair('initial-connect-timeout-waits');
    const rig = clientRig(dir, async () => new Promise(() => { /* never settles */ }), {
      handshakeTimeoutMs: 100,
      startWaitMs: 250,
      startPollMs: 10,
    });

    const started = Date.now();
    const vectors = await rig.client.embed({ ...QUERY, serviceClass: 'background' });
    const elapsed = Date.now() - started;

    expect(vectors).toEqual([null]);
    // One discovery alone consumes exactly two bounded connects. More than two
    // is the discriminator that the initial status entered the start wait.
    expect(rig.connects.length).toBeGreaterThan(2);
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(rig.repairs).toEqual([]);
    expect(rig.events).toEqual([{ reason: 'unreachable' }]);
  }, 30_000);

  /**
   * The arm for `stillStarting`.
   *
   * §4.8 has a supervisor bind its endpoint *before* it loads its model, so a burst of clients
   * can saturate its pre-created instances while it is still coming up. Returning on the first
   * abandoned connect would convert that into a hard failure on the one path §4.7 wrote its
   * bounded wait for.
   *
   * The observable is the connect COUNT, not the answer: both readings end in a refusal here,
   * and only the number of attempts distinguishes "waited" from "gave up". The elapsed bound
   * is asserted too — a `true` that never ends would be a worse defect than the one it fixes.
   */
  test('DECISIVE — the poll continues across abandoned connects, and still ends at `startWaitMs`', async () => {
    // **The records must be ABSENT at first, and this is the correction that made the arm
    // reach its own subject.** Written with a valid pair, discovery returns
    // `endpoint_connect_timeout` immediately — but `shouldAutoStart` fires only on
    // `no_supervisor`, so no election happened, `awaitStartedSupervisor` never ran, and
    // `stillStarting` was never consulted. The arm recorded 2 connects and would have passed
    // any weaker assertion while testing nothing.
    //
    // The sequence below is §4.8's real one: nothing published ⇒ elect; the elected supervisor
    // publishes its endpoint BEFORE its model is loaded; clients arriving in that window meet a
    // listener that cannot yet accept them.
    const dir = join(root, 'still-starting');
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const rig = clientRig(dir, async () => new Promise(() => { /* never settles */ }), {
      handshakeTimeoutMs: 120,
      startWaitMs: 1_200,
      startPollMs: 10,
      elected: true,
      // What a real supervisor does at §4.8 step 4: bind, publish, then load the model.
      onElect: () => {
        writeToken(dir, generateToken());
        writeEndpoint(dir, freshEndpointName(dir));
      },
    });

    const started = Date.now();
    const vectors = await rig.client.embed({ ...QUERY, serviceClass: 'background' });
    const elapsed = Date.now() - started;

    expect(vectors).toEqual([null]);
    // Discovery alone spends exactly 2 connects. Anything beyond that is the poll iterating,
    // which is the property under test.
    expect(rig.connects.length).toBeGreaterThan(4);
    // And it is BOUNDED: the wait ends on the caller's budget, not on the peer's behaviour.
    expect(elapsed).toBeGreaterThanOrEqual(1_200);
    expect(elapsed).toBeLessThan(1_200 + 120 * 4 + 3_000);
  }, 30_000);
});

/* ------------------------------------------------------------------------- */
/* The real thing: a listener whose accept loop is starved (§b6's instrument)  */
/* ------------------------------------------------------------------------- */

/**
 * §b6's starved listener, reproduced as a child process.
 *
 * A synchronous spin is the only form that cannot be special-cased by the runtime into
 * yielding, and it must run in a **child** — in-process it would freeze the arm's own timers,
 * including the bound under test.
 *
 * The ledger it writes is what makes the disposal observable from the peer's side: a socket
 * the client abandoned arrives, sends nothing, and closes; a socket it kept sends flight 1.
 * "Bytes received" is therefore the discriminator between the two, and it is the peer's own
 * count rather than the client's claim about itself.
 */
const STARVED_LISTENER_SOURCE = `
import { createServer } from 'node:net';
import { appendFileSync, writeFileSync } from 'node:fs';

const [ , , pipePath, readyFile, logFile, blockMsRaw, lifeMsRaw ] = process.argv;
const blockMs = Number(blockMsRaw);
const t0 = Date.now();
const log = (o) => { appendFileSync(logFile, JSON.stringify({ t: Date.now() - t0, ...o }) + '\\n'); };

let n = 0;
const server = createServer((socket) => {
  const id = ++n;
  const acceptedAt = Date.now() - t0;
  let bytes = 0;
  log({ ev: 'accept', id, at: acceptedAt });
  socket.on('data', (c) => { bytes += c.length; });
  socket.on('error', () => {});
  socket.on('close', () => {
    log({ ev: 'close', id, at: Date.now() - t0, bytes, sinceAcceptMs: (Date.now() - t0) - acceptedAt });
  });
});
server.on('error', (e) => { log({ ev: 'server_error', code: e.code ?? null }); });

server.listen(pipePath, () => {
  log({ ev: 'listening' });
  // Written BEFORE the spin, synchronously, so the parent's connects land inside the starved
  // window rather than after it.
  writeFileSync(readyFile, 'listening');
  const end = Date.now() + blockMs;
  while (Date.now() < end) { /* starve the accept loop */ }
  log({ ev: 'unblocked' });
});

setTimeout(() => { log({ ev: 'exit' }); process.exit(0); }, Number(lifeMsRaw));
`;

interface StarvedListener {
  readonly dir: string;
  readonly endpoint: string;
  readonly logPath: string;
  readLedger(): Array<Record<string, number | string | null>>;
}

async function startStarvedListener(
  name: string,
  blockMs: number,
  lifeMs: number,
): Promise<StarvedListener> {
  const { dir, endpoint } = freshPair(name);
  const entry = join(dir, 'starved-listener.mjs');
  writeFileSync(entry, STARVED_LISTENER_SOURCE);
  const readyFile = join(dir, 'READY');
  const logPath = join(dir, 'ledger.jsonl');

  const child = Bun.spawn(
    [process.execPath, entry, endpoint, readyFile, logPath, String(blockMs), String(lifeMs)],
    { env: buildCurrentIsolatedChildEnvironment(), stdout: 'ignore', stderr: 'ignore' },
  );
  spawned.push({ kill: () => { child.kill(); } });

  const deadline = Date.now() + 15_000;
  while (!existsSync(readyFile)) {
    if (Date.now() > deadline) throw new Error(`starved listener never bound ${endpoint}`);
    await new Promise((r) => { setTimeout(r, 20); });
  }

  return {
    dir,
    endpoint,
    logPath,
    readLedger: () => (existsSync(logPath)
      ? readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, number | string | null>)
      : []),
  };
}

/**
 * Open filler connections until one FAILS TO RESOLVE — the calibrated way to reach saturation.
 *
 * §b6 measured the runtime's pre-created instance pool at 4 but did not read it from source,
 * and recorded that a runtime upgrade could move it. A fixture that assumed 4 and met 8 would
 * leave the subject connect resolving immediately, and every arm below would pass while
 * testing nothing. So the fixture measures its own state instead of asserting it, and reports
 * how many fillers it took.
 *
 * Each filler writes one tagged byte on connect, which is what separates it from the client's
 * abandoned socket in the listener's ledger.
 */
async function saturate(
  endpoint: string,
  maxFillers = 32,
  waitMs = 700,
): Promise<{ fillers: Socket[]; used: number; saturated: boolean }> {
  const fillers: Socket[] = [];
  for (let i = 0; i < maxFillers; i += 1) {
    const socket = connect(endpoint);
    socket.on('error', () => { /* the arm may tear this down first */ });
    openSockets.push(socket);
    fillers.push(socket);
    const settled = await Promise.race([
      new Promise<'connected'>((r) => { socket.once('connect', () => { r('connected'); }); }),
      new Promise<'errored'>((r) => { socket.once('error', () => { r('errored'); }); }),
      new Promise<'blocked'>((r) => { setTimeout(() => { r('blocked'); }, waitMs); }),
    ]);
    if (settled === 'connected') { socket.write(Buffer.from('F')); continue; }
    // A filler that did not resolve is the proof that the pool is exhausted: the next connect
    // — the subject's — will block the same way.
    return { fillers, used: i + 1, saturated: settled === 'blocked' };
  }
  return { fillers, used: maxFillers, saturated: false };
}

describe('CP-063 §4.4 — against a REAL saturated listener (§b6\'s instrument)', () => {
  /**
   * The CONTROL, and it is the reason the arm after it means anything.
   *
   * It uses no client at all: a raw connect against the saturated fixture, measured. If this
   * did not block past `HANDSHAKE_DEADLINE_MS`, the arm below would be measuring a bound
   * against a condition that does not occur, and its abandonment at the bound would be an
   * artefact of the harness rather than of a real stall.
   */
  test.if(IS_WINDOWS)('CONTROL — an UNBOUNDED connect blocks past the deadline, then resolves at unblock', async () => {
    const listener = await startStarvedListener('starved-control', 9_000, 20_000);
    const sat = await saturate(listener.endpoint);
    expect(sat.saturated, `the fixture must reach saturation; fillers used=${sat.used}`).toBe(true);

    const started = Date.now();
    const socket = connect(listener.endpoint);
    socket.on('error', () => { /* recorded below */ });
    openSockets.push(socket);
    const settled = await Promise.race([
      new Promise<'connected'>((r) => { socket.once('connect', () => { r('connected'); }); }),
      new Promise<string>((r) => { socket.once('error', (e: NodeJS.ErrnoException) => { r(`error:${e.code ?? '?'}`); }); }),
      new Promise<'still_blocked'>((r) => { setTimeout(() => { r('still_blocked'); }, 20_000); }),
    ]);
    const elapsed = Date.now() - started;

    // It connects, and it does so LATE — the runtime waits on a busy pipe rather than failing,
    // which is §b6 §1(1) and is why the client-side bound had to be added at all.
    expect(settled, `settled=${settled} after ${elapsed}ms`).toBe('connected');
    expect(elapsed).toBeGreaterThan(HANDSHAKE_DEADLINE_MS);

    for (const f of sat.fillers) { try { f.destroy(); } catch { /* gone */ } }
    socket.destroy();
  }, 60_000);

  /**
   * DECISIVE — the same fixture, through the production client, at the production bound.
   *
   * Three things are established at once and each has its own failure: the bound fires, the
   * timing is ~two `HANDSHAKE_DEADLINE_MS` intervals rather than the platform's 30,005 ms, and
   * disposal is read from the listener's own ledger rather than from the client.
   */
  test.if(IS_WINDOWS)('DECISIVE — each connect is abandoned at ~5,000 ms and its late socket disposed', async () => {
    // The spin must outlast BOTH bounded connects, so the abandonment is attributable to the
    // bound rather than to the listener recovering underneath it.
    const listener = await startStarvedListener('starved-client', 12_000, 40_000);
    const sat = await saturate(listener.endpoint);
    expect(sat.saturated, `the fixture must reach saturation; fillers used=${sat.used}`).toBe(true);

    // No `handshakeTimeoutMs`: this measures the PRODUCTION bound. Use a
    // background caller because Rev 51 correctly lets foreground abandon the
    // shared establishment at 3,000 ms, before this 5,000 ms connect bound.
    const rig = clientRig(listener.dir, (endpoint) => new Promise((resolve, reject) => {
      const socket = connect(endpoint);
      openSockets.push(socket);
      socket.once('connect', () => { resolve(socket); });
      socket.once('error', reject);
    }), { autoStart: false });

    const started = Date.now();
    const vectors = await rig.client.embed({ ...QUERY, serviceClass: 'background' });
    const wholeCallMs = Date.now() - started;

    expect(vectors).toEqual([null]);
    expect(rig.events).toEqual([{ reason: 'unreachable' }]);

    // **The abandonment, observed directly.** At the moment the call returned, both connects
    // were still UNRESOLVED — the platform had not settled them and would not for several more
    // seconds. That is what "abandoned" means, and it is the strongest form of the claim: the
    // client did not wait for a connect that had not happened.
    expect(rig.connects).toHaveLength(2);
    for (const c of rig.connects) expect(c.outcome).toBe('pending');

    // Two bounded connects — ~2 x 5,000 ms. The alternative this replaces is the platform's
    // own bound, measured at 30,005.57 ms for ONE connect (evidence §b6 §2), against a
    // smallest-foreground budget of 14,600 ms (CPU/q8 `query`).
    expect(wholeCallMs).toBeGreaterThanOrEqual(HANDSHAKE_DEADLINE_MS * 2 * 0.8);
    expect(wholeCallMs).toBeLessThan(HANDSHAKE_DEADLINE_MS * 2 + 4_000);

    // Let the listener unblock and the abandoned sockets attach and close.
    await new Promise((r) => { setTimeout(r, 8_000); });

    // They did arrive — late, and after the client had stopped waiting. A connect that never
    // resolved at all would leave nothing to dispose of, and the ledger check below would be
    // vacuous rather than discriminating.
    for (const c of rig.connects) expect(c.outcome).toBe('resolved');

    const ledger = listener.readLedger();
    const closes = ledger.filter((e) => e.ev === 'close');
    const abandoned = closes.filter((e) => e.bytes === 0);
    // The client's sockets sent nothing — they were destroyed the moment they arrived — while
    // every filler sent its tag byte. That is the peer-side signature of disposal.
    expect(abandoned.length, `ledger=${JSON.stringify(ledger)}`).toBeGreaterThanOrEqual(1);
    for (const e of abandoned) expect(Number(e.sinceAcceptMs)).toBeLessThan(2_000);

    for (const f of sat.fillers) { try { f.destroy(); } catch { /* gone */ } }
  }, 90_000);

  /**
   * The NEGATIVE that must not have moved: an endpoint nobody ever created.
   *
   * §b6 §2 measured `ENOENT` at 3.42 ms, and that path must stay `endpoint_unreachable` —
   * repair-eligible — because it is a genuinely absent endpoint rather than a slow one. If the
   * bound had been implemented as a blanket "any connect that does not succeed", this is the
   * arm that would fail.
   */
  test.if(IS_WINDOWS)('NEGATIVE — an absent pipe is still `endpoint_unreachable`, in milliseconds', async () => {
    const { dir } = freshPair('absent-pipe');
    const rig = clientRig(dir, (endpoint) => new Promise((resolve, reject) => {
      const socket = connect(endpoint);
      openSockets.push(socket);
      socket.once('connect', () => { resolve(socket); });
      socket.once('error', reject);
    }));

    const started = Date.now();
    const vectors = await rig.client.embed(QUERY);
    const elapsed = Date.now() - started;

    expect(vectors).toEqual([null]);
    expect(rig.repairs[0]!.status).toBe('endpoint_unreachable');
    expect(elapsed).toBeLessThan(HANDSHAKE_DEADLINE_MS);
    for (const c of rig.connects) expect(c.outcome).toBe('rejected');
  }, 30_000);
});

/* ------------------------------------------------------------------------- */
/* The platform's own bound — 30 s, gated, announced rather than skipped       */
/* ------------------------------------------------------------------------- */

describe('CP-063 §b8 — the platform bound the client bound replaces', () => {
  test('ANNOUNCES why the 30-second reproduction did not run — never a silent skip', () => {
    expect(MEASURE_PLATFORM_BOUND).toBe(existsSync(PLATFORM_BOUND_MARKER));
  });

  /**
   * The full stall, end to end: what a caller experienced before the bound existed.
   *
   * §b6 measured 30,005.57 ms with a different instrument (a .NET single-instance pipe). This
   * reproduces it at THIS tree with the production listener shape, and pairs it with the
   * bounded client against the same fixture — so "5,000 versus 30,005" is one measurement with
   * one variable, rather than two numbers from two passes.
   *
   * Marker-gated because 30 seconds is half a suite's budget for a number that does not change.
   */
  test.skipIf(!(IS_WINDOWS && MEASURE_PLATFORM_BOUND))(
    'MEASURES — the unbounded connect refuses at the platform bound; the client stops at its own',
    async () => {
      const listener = await startStarvedListener('starved-platform', 60_000, 120_000);
      const sat = await saturate(listener.endpoint);
      expect(sat.saturated, `fillers used=${sat.used}`).toBe(true);

      const rawStarted = Date.now();
      const socket = connect(listener.endpoint);
      socket.on('error', () => { /* recorded below */ });
      openSockets.push(socket);
      const raw = await Promise.race([
        new Promise<string>((r) => { socket.once('connect', () => { r('connected'); }); }),
        new Promise<string>((r) => { socket.once('error', (e: NodeJS.ErrnoException) => { r(`error:${e.code ?? '?'}`); }); }),
        new Promise<string>((r) => { setTimeout(() => { r('no_settle_within_cap'); }, 45_000); }),
      ]);
      const rawMs = Date.now() - rawStarted;

      const rig = clientRig(listener.dir, (endpoint) => new Promise((resolve, reject) => {
        const s = connect(endpoint);
        openSockets.push(s);
        s.once('connect', () => { resolve(s); });
        s.once('error', reject);
      }), { autoStart: false });
      const clientStarted = Date.now();
      await rig.client.embed({ ...QUERY, serviceClass: 'background' });
      const clientMs = Date.now() - clientStarted;

      mkdirSync(RAW_ROOT, { recursive: true });
      const runId = (readFileSync(PLATFORM_BOUND_MARKER, 'utf8').trim() || `b8-${Date.now()}`);
      writeFileSync(join(RAW_ROOT, `platform-bound-${runId}.json`), `${JSON.stringify({
        schema: 'cp063.b8.platform-bound/1',
        runId,
        recordedAt: new Date().toISOString(),
        runtime: { bun: Bun.version, platform: process.platform, release: process.release.name },
        fillersUsedToSaturate: sat.used,
        unboundedRawConnect: { outcome: raw, elapsedMs: rawMs },
        boundedClient: {
          availabilityReason: rig.events[0]?.reason ?? null,
          wholeCallMs: clientMs,
          connects: rig.connects.length,
        },
        handshakeDeadlineMs: HANDSHAKE_DEADLINE_MS,
      }, null, 2)}\n`);
      process.stderr.write(`[cp063-b8] raw connect ${raw} at ${rawMs}ms; client ${rig.events[0]?.reason} in ${clientMs}ms\n`);

      // The platform gives up, and it takes about thirty seconds to do it.
      expect(raw).toBe('error:ECONNREFUSED');
      expect(rawMs).toBeGreaterThan(25_000);
      // The client, against the same fixture, stops at its own bound — two of them.
      expect(rig.events).toEqual([{ reason: 'unreachable' }]);
      expect(rig.connects).toHaveLength(2);
      expect(clientMs).toBeLessThan(HANDSHAKE_DEADLINE_MS * 2 + 5_000);

      for (const f of sat.fillers) { try { f.destroy(); } catch { /* gone */ } }
      socket.destroy();
      rmSync(PLATFORM_BOUND_MARKER, { force: true });
    },
    180_000,
  );
});
