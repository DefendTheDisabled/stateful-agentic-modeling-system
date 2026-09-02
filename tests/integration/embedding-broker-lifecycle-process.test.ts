/**
 * CP-063 Stage A — real-process lifecycle: the §13.3 rows that need a live worker.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 38, Stage-A pass 11).
 *
 * ## Why this is a NEW file rather than arms added to `embedding-broker-lifecycle.test.ts`
 *
 * That file's header declares its own scope, and the declaration is load-bearing: it lands
 * *"the arms that are decidable **in process**, against the real modules with injected
 * platform primitives"*, and it enumerates what is deliberately absent — *"item 15's
 * wedged-worker termination, item 16's real-supervisor-start arm, item 8's
 * spawn/idle-exit/hung-kill/no-orphan arms, and item 5's terminal-guard exit... the injected
 * lock and injected spawn used here prove the **orchestration**, never the **primitive**."*
 *
 * Adding real-process arms there would falsify that declaration and erase the
 * orchestration-versus-primitive line it exists to draw. So the real-process obligations live
 * here, and the two files stay honest about which instrument each wields.
 *
 * ## What this file establishes, stated before the arms rather than implied by them
 *
 * - **§4.8 step 5 is NOT implemented, and a first request therefore cannot be served.**
 *   Measured, with a confusable control, in the first block. This is a *characterization*
 *   arm: it pins committed behaviour so the gap is visible to the §13.3 audit instead of
 *   living in prose, and it names the condition that must change.
 * - **Row 17** — a wedged worker declared hung at the custody deadline: health `draining`,
 *   inner-tree termination, descendant death verified to the **grandchild**, outstanding work
 *   resolved `worker_failed`; with a slow-but-progressing control that survives the same
 *   deadline.
 * - **Row 16** — `terminal_guard`, in **two separable halves**, because neither implies the
 *   other and `worker.ts:572-577` is explicit about why: `EXIT_WORKER_FATAL` (73) is held
 *   distinct from `EXIT_TERMINAL_GUARD` (70) precisely so *"exited 70 ⇒ the guard was
 *   terminal"* is not satisfiable by a worker that never reached the guard.
 * - **Row 9's idle-exit composition** — the two *inputs* `waitForIdle` consumes, driven
 *   through a real admitted request. Evidence §25.4's mutation **I3 survived** because the
 *   landed arms prove the decision *rule* and not that its inputs are maintained.
 * - **DD-18 at the supervisor composition** — one failed chunk within a 4-chunk dispatch.
 *
 * ## What this file does NOT establish
 *
 * **Spawn-on-first-request through the real §4.3 auto-start chain, and the concurrent-start
 * race.** Both are blocked by the gap the first block measures, not by harness effort. Every
 * arm below that needs a ready worker performs the worker start the supervisor does not,
 * and each says so at its call site. Reading them as closing row 9 would be the
 * composite-from-parts overclaim §4.2a records Revs 26/27 making.
 *
 * ## Conventions (handoff §4), each because something failed without it
 *
 * Real children run under `buildCurrentIsolatedChildEnvironment()`; the parent asserts over
 * raw bytes; every check carries a confusable negative; readback on both jobs; assert state,
 * not survival; `writeFileSync`, never `Bun.write`; a fixture that can block says where it
 * blocked; **and a worker's whole lifetime sits inside ONE `test()`**, because Bun's runner
 * reaps children that outlive the test that spawned them.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/integration/embedding-broker-lifecycle-process.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  createWindowsChannelAdapter,
  createWindowsCustodyBackend,
} from '../../src/embedding/broker/adapter-win32.js';
import { AvailabilitySeam, type AvailabilityUpdate } from '../../src/embedding/broker/availability.js';
import { BrokerClient } from '../../src/embedding/broker/client.js';
import { EXIT_TERMINAL_GUARD, EXIT_WORKER_FATAL } from '../../src/embedding/broker/constants.js';
import { freshEndpointName } from '../../src/embedding/broker/election.js';
import {
  buildComparedCore,
  canonicalComparedCore,
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  type ComparedCore,
} from '../../src/embedding/broker/execution-profile.js';
import { writeEndpoint, writeToken } from '../../src/embedding/broker/failure-record.js';
import { generateToken } from '../../src/embedding/broker/protocol.js';
import {
  Supervisor,
  type SupervisorDiagnostic,
  type WorkerDispatchOutcome,
  type WorkerHost,
} from '../../src/embedding/broker/supervisor.js';
import { dispatch as workerDispatch, type ModelProvider } from '../../src/embedding/broker/worker.js';
import {
  BrokerWorkerHost,
  type WorkerHostDiagnostic,
} from '../../src/embedding/broker/worker-host.js';
import { getEmbeddingRealmGuard } from '../../src/write/embedding-process-guard.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const IS_WINDOWS = process.platform === 'win32';
const RUN_ID = `lifecycle-process-${Date.now()}`;
const ROOT = join(
  process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.',
  'Temp', 'opencode', `cp063-stage-a-${RUN_ID}`,
);
const SRC = join(import.meta.dir, '..', '..', 'src', 'embedding', 'broker');

const custody = createWindowsCustodyBackend();
const channel = createWindowsChannelAdapter();
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/**
 * The profile both sides agree on.
 *
 * `normalize: true`, so §4.6's `vectorContractViolation` L2 check is **live** on the client's
 * accept path. The fixture therefore emits genuine unit vectors rather than zeros — a
 * zero-vector fixture would be rejected by the real client and the failure would look like a
 * transport defect.
 */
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
  sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
  transformersVersion: '4.0.1',
  onnxruntimeVersion: '1.24.3',
  os: 'windows',
  arch: 'x64',
});

/* ========================================================================= */
/* The fixture worker — the REAL protocol, no ORT                             */
/* ========================================================================= */

/**
 * A worker child that speaks the committed protocol and nothing else.
 *
 * **No ORT, and that is a scoping decision rather than a shortcut.** Rows 16 and 17 are about
 * the *supervisor's and host's* reaction to a worker that wedges, exits terminal, or fails a
 * chunk. A real model process would add a multi-second uncontrolled dependency to arms that
 * measure none of it, and it cannot be made to wedge or return a null on demand. A1 already
 * carries the real-model bitwise obligation (§12).
 *
 * It imports the **real** `protocol.ts` and `framing.ts` by file URL, so the bytes it speaks
 * are the bytes production speaks; a hand-written frame would drift silently and leave these
 * arms proving containment for a protocol nothing else speaks.
 *
 * It discovers its own root from `cwd`, because `worker-host.ts` builds the child's argv from
 * `BrokerLaunchSpec.arguments` and passes **no** script arguments — so `cwd` (`R/run`) is the
 * only channel available. One runtime directory per scenario is what makes that unambiguous.
 */
const FIXTURE_WORKER_SOURCE = (protocolUrl: string, framingUrl: string): string => `
import fs from 'node:fs';
import path from 'node:path';

const R = path.join(process.cwd(), '..');
const raw = path.join(R, 'raw');
fs.mkdirSync(raw, { recursive: true });
const ev = (o) => fs.appendFileSync(path.join(raw, 'worker.jsonl'), JSON.stringify({ t: Date.now(), ...o }) + '\\n');
const mode = fs.readFileSync(path.join(R, 'mode.txt'), 'utf8').trim();
const profile = JSON.parse(fs.readFileSync(path.join(R, 'profile.json'), 'utf8'));

const {
  parseWorkerRelease, parseEmbeddingRequestBytes,
  encodeSuccessHeader, encodeFailureHeader, encodeVectorPayload,
} = await import(${JSON.stringify(protocolUrl)});
const { FrameReader, encodeResponseFrame } = await import(${JSON.stringify(framingUrl)});

// stdout is the protocol channel and nothing else (4.8a). Diagnostics go to the log file.
const out = (bytes) => { process.stdout.write(bytes); };

const reader = new FrameReader('request');
let generation = null;
let phase = 'awaiting_release';
let dispatchIndex = -1;

ev({ event: 'started', pid: process.pid, mode });

process.stdin.on('data', (chunk) => {
  reader.push(chunk);
  for (;;) {
    const frame = reader.next();
    if (frame === null) break;

    if (phase === 'awaiting_release') {
      const release = parseWorkerRelease(frame.json);
      if (!release.ok) { ev({ event: 'bad_release', detail: release.detail }); process.exit(72); }
      generation = release.value.workerGeneration;
      phase = 'running';
      ev({ event: 'released', generation });

      // The grandchild is created ONLY after \`go\`, matching production quiescence. It exists
      // so descendant death is OBSERVED rather than inferred.
      const gc = Bun.spawn([process.execPath, path.join(R, 'grandchild.mjs'), raw], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      ev({ event: 'grandchild_spawned', pid: gc.pid });

      // READY (4.8 step 7). Published only after the gate, exactly as production does.
      const ready = {
        status: 'ready',
        executionProfile: profile,
        canonicalProfile: ${JSON.stringify('__CANONICAL__')},
        runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } },
      };
      out(encodeResponseFrame(JSON.stringify(ready)));
      ev({ event: 'ready_written' });
      continue;
    }

    const parsed = parseEmbeddingRequestBytes(frame.jsonBytes);
    if (!parsed.ok) { ev({ event: 'bad_request', detail: parsed.detail }); continue; }
    const request = parsed.value;
    dispatchIndex += 1;
    ev({ event: 'dispatch', index: dispatchIndex, requestId: request.requestId, items: request.texts.length });

    if (mode === 'wedge') {
      // 4.10's wedged case: accept the dispatch and never answer. The process stays alive and
      // responsive to nothing, which is exactly what a native call stuck in ORT looks like
      // from the supervisor's side.
      ev({ event: 'wedged', index: dispatchIndex });
      continue;
    }

    if (mode === 'terminal') {
      // The ONLY exit class 4.8a permits for a terminal realm guard. This fixture reaches it
      // by fiat; the REAL guard transition is proven separately and in process.
      ev({ event: 'terminal_exit' });
      process.exit(${EXIT_TERMINAL_GUARD});
    }

    if (mode === 'fatal') {
      // The confusable negative for the arm above: a startup/ordinary fatal, NOT the guard.
      ev({ event: 'fatal_exit' });
      process.exit(${EXIT_WORKER_FATAL});
    }

    const delayMs = mode === 'slow' ? Number(fs.readFileSync(path.join(R, 'delay.txt'), 'utf8').trim()) : 0;
    const failAt = mode === 'chunkfail' ? Number(fs.readFileSync(path.join(R, 'failat.txt'), 'utf8').trim()) : -1;

    const respond = () => {
      if (dispatchIndex === failAt) {
        ev({ event: 'chunk_failed', index: dispatchIndex });
        out(encodeResponseFrame(encodeFailureHeader(request.requestId, generation, 'model_unavailable')));
        return;
      }
      // Genuine UNIT vectors: the client's L2 contract check is live under normalize:true.
      const vectors = request.texts.map(() => {
        const v = new Float32Array(768);
        v[0] = 1;
        return v;
      });
      out(encodeResponseFrame(
        encodeSuccessHeader(request.requestId, generation, vectors.length),
        encodeVectorPayload(vectors),
      ));
      ev({ event: 'responded', index: dispatchIndex });
    };

    if (delayMs > 0) setTimeout(respond, delayMs); else respond();
  }
});

process.stdin.on('close', () => { process.exit(0); });
`;

const GRANDCHILD_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';
const raw = process.argv[2];
fs.writeFileSync(path.join(raw, 'gc.json'), JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`;

/* ========================================================================= */
/* Harness                                                                    */
/* ========================================================================= */

interface Rig {
  readonly dir: string;
  readonly endpoint: string;
  readonly host: BrokerWorkerHost;
  readonly supervisor: Supervisor;
  readonly hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }>;
  readonly supEvents: SupervisorDiagnostic[];
}

const openSockets: Socket[] = [];
const rigs: Rig[] = [];

function workerLog(dir: string): Array<Record<string, unknown>> {
  const p = join(dir, 'raw', 'worker.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function readPid(dir: string, file: string): number | null {
  const p = join(dir, 'raw', file);
  if (!existsSync(p)) return null;
  try { return (JSON.parse(readFileSync(p, 'utf8')) as { pid: number }).pid; } catch { return null; }
}

/**
 * LIVENESS, not openability — a terminated process stays `OpenProcess`-able while any handle
 * to it survives, so an identity-readability predicate reports a killed worker as alive.
 */
async function alive(pid: number): Promise<boolean> {
  const id = await custody.readProcessIdentity(pid);
  if (!id.ok) return false;
  const a = await custody.isProcessAlive(id.value);
  return a.ok ? a.value : false;
}

async function waitDead(pid: number, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await alive(pid))) return true;
    await sleep(100);
  }
  return !(await alive(pid));
}

async function waitFor(predicate: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
}

interface RigOptions {
  readonly mode: string;
  readonly custodyDeadlineMs?: number;
  readonly delayMs?: number;
  readonly failAt?: number;
  /** Substituted for the real host, to observe the composition rather than the platform. */
  readonly workerOverride?: WorkerHost;
}

async function makeRig(name: string, options: RigOptions): Promise<Rig> {
  const dir = join(ROOT, name);
  mkdirSync(join(dir, 'run'), { recursive: true });
  mkdirSync(join(dir, 'raw'), { recursive: true });

  writeFileSync(join(dir, 'mode.txt'), options.mode);
  writeFileSync(join(dir, 'profile.json'), JSON.stringify(PROFILE));
  if (options.delayMs !== undefined) writeFileSync(join(dir, 'delay.txt'), String(options.delayMs));
  if (options.failAt !== undefined) writeFileSync(join(dir, 'failat.txt'), String(options.failAt));
  writeFileSync(join(dir, 'grandchild.mjs'), GRANDCHILD_SOURCE);

  const protocolUrl = pathToFileURL(join(SRC, 'protocol.ts')).href;
  const framingUrl = pathToFileURL(join(SRC, 'framing.ts')).href;
  writeFileSync(
    join(dir, 'worker.mjs'),
    FIXTURE_WORKER_SOURCE(protocolUrl, framingUrl).replace('"__CANONICAL__"', JSON.stringify(canonicalComparedCore(PROFILE))),
  );

  const token = generateToken();
  writeToken(dir, token);
  const endpoint = freshEndpointName(dir);
  writeEndpoint(dir, endpoint);

  const identity = await custody.readProcessIdentity(process.pid);
  expect(identity.ok, 'this process must be identity-readable').toBe(true);
  if (!identity.ok) throw new Error('unreachable');

  const hostEvents: Array<{ event: WorkerHostDiagnostic; detail?: string }> = [];
  const host = new BrokerWorkerHost(
    {
      workerEntry: join(dir, 'worker.mjs'),
      workingDirectory: join(dir, 'run'),
      cacheRoot: join(dir, 'cache'),
      // Convention 1 — every Stage-A real-process child builds its environment here.
      environment: buildCurrentIsolatedChildEnvironment() as Record<string, string>,
      readyDeadlineMs: 30_000,
    },
    {
      custody,
      // `null` is the DOCUMENTED test seam, not a production shape. This test process is not
      // inside an outer job, and putting it in one would arm kill-on-close on the test
      // runner — pass 9 recorded exactly that hazard. The host emits
      // `outer_membership_unverified`, so the skipped check can never read as a passed one,
      // and the arms below assert that emission rather than letting it pass silently.
      outerTree: null,
      supervisorIdentity: identity.value,
      nowMs: () => Date.now(),
      diagnostic: (event, detail) => { hostEvents.push({ event, detail }); },
    },
  );

  const supEvents: SupervisorDiagnostic[] = [];
  const supervisor = new Supervisor(
    {
      runtimeDirectory: dir,
      endpoint,
      buildIdentity: 'sams-test',
      custodyDeadlineMs: options.custodyDeadlineMs,
    },
    {
      channel,
      worker: options.workerOverride ?? host,
      nowMs: () => Date.now(),
      diagnostic: (event) => { supEvents.push(event); },
    },
  );

  const started = await supervisor.start();
  expect(started.ok, `supervisor must start: ${started.ok ? '' : started.detail}`).toBe(true);

  const rig: Rig = { dir, endpoint, host, supervisor, hostEvents, supEvents };
  rigs.push(rig);
  return rig;
}

function makeClient(dir: string, seam: AvailabilitySeam): BrokerClient {
  return new BrokerClient(
    { runtimeDirectory: dir, expectedProfile: PROFILE, handshakeTimeoutMs: 5_000 },
    {
      connect: (endpoint) => new Promise((resolve, reject) => {
        const s = connect(endpoint);
        openSockets.push(s);
        s.once('connect', () => { resolve(s as never); });
        s.once('error', reject);
      }),
      nowMs: () => Date.now(),
      availability: seam,
      pid: process.pid,
      startTime: '1',
    },
  );
}

function collect(seam: AvailabilitySeam): AvailabilityUpdate[] {
  const out: AvailabilityUpdate[] = [];
  seam.subscribe((u) => { out.push(u); });
  return out;
}

async function teardown(rig: Rig): Promise<void> {
  try { await rig.supervisor.stop(); } catch { /* already stopped */ }
  try { await rig.host.stop(); } catch { /* already stopped */ }
}

beforeAll(() => {
  if (!IS_WINDOWS) return;
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, 'OWNER.txt'), 'CP-063 Stage A pass 11 — Partner-Opus. Disposable.\n');
});

afterAll(async () => {
  if (!IS_WINDOWS) return;
  for (const s of openSockets) { try { s.destroy(); } catch { /* gone */ } }
  for (const rig of rigs) await teardown(rig);
  await sleep(300);
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* disposable */ }
});

/* ========================================================================= */
/* A. §4.8 step 5 — the supervisor never starts its worker                    */
/* ========================================================================= */

describe('CP-063 §4.8 step 5 — start-on-first-request, measured', () => {
  /**
   * **A characterization arm, and it is green on the DEFECT.** That polarity is deliberate
   * and is stated here so nobody reads a passing suite as a working chain.
   *
   * §4.8 step 5 assigns the supervisor the worker start at startup — *"It constructs
   * `BrokerWorkerHost`, which samples `spawnedAfterMs` immediately before starting the
   * worker"* — publishes `state: "starting"`, and step 7 admits requests only after READY.
   * `runSupervisor` does not perform that start; its comment defers it to
   * `BrokerWorkerHost.dispatch`'s `ensureStarted`.
   *
   * That deferral cannot complete, and the loop is closed by three committed gates:
   *   - `worker-host.ts:365-369` — `state()` is `'starting'` while no generation exists;
   *   - `supervisor.ts:628-632` — a request is refused `unavailable` unless health is `ready`;
   *   - `client.ts:835` — a client settles `not_ready` and sends **no text** unless `ready`.
   *
   * So: no request is admitted, no dispatch occurs, `ensureStarted` is never reached, the
   * worker never starts, and health is never `ready`.
   *
   * **The control is what makes this a measurement rather than an assertion.** The identical
   * rig with a worker that reports `ready` must produce a dispatch and a vector. If both
   * halves reported "no dispatch", the instrument would be broken rather than the system.
   */
  test.if(IS_WINDOWS)('a fresh supervisor never starts its worker, and the ready control proves the rig can', async () => {
    /* ---- the measurement: the real host, nothing started ------------------ */
    const observed: string[] = [];
    const rig = await makeRig('gap-measure', { mode: 'echo' });

    // Observe the HOST, not what came back. §17.7: an arm asserting only on the absence of a
    // response is satisfiable by a guard other than the one it names.
    const watched: WorkerHost = {
      state: () => { observed.push('state'); return rig.host.state(); },
      generation: () => rig.host.generation(),
      executionProfile: () => rig.host.executionProfile(),
      runtimeFacts: () => rig.host.runtimeFacts(),
      dispatch: async (p) => { observed.push('dispatch'); return rig.host.dispatch(p); },
      terminate: () => rig.host.terminate(),
    };
    const gapRig = await makeRig('gap-measure-2', { mode: 'echo', workerOverride: watched });

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(gapRig.dir, seam);
    const vectors = await client.embed({ kind: 'query', texts: ['hello'], serviceClass: 'foreground' });
    await client.close();

    // The client sent no text and fell back.
    expect(vectors).toEqual([null]);
    expect(observed).not.toContain('dispatch');
    expect(gapRig.host.state()).toBe('starting');
    expect(gapRig.host.generation()).toBeNull();
    // No worker process was ever created.
    expect(workerLog(gapRig.dir).length).toBe(0);
    expect(events.length).toBeGreaterThan(0);

    /* ---- the confusable control: identical rig, worker already ready ------ */
    const controlDispatches: string[][] = [];
    const readyWorker: WorkerHost = {
      state: () => 'ready',
      generation: () => 'c'.repeat(32),
      executionProfile: () => PROFILE,
      runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
      dispatch: async ({ texts }): Promise<WorkerDispatchOutcome> => {
        controlDispatches.push([...texts]);
        return {
          status: 'ok',
          vectors: texts.map(() => { const v = new Float32Array(768); v[0] = 1; return v; }),
        };
      },
      terminate: async () => ({ terminated: true, deathVerified: true }),
    };
    const controlRig = await makeRig('gap-control', { mode: 'echo', workerOverride: readyWorker });
    const controlSeam = new AvailabilitySeam();
    const controlClient = makeClient(controlRig.dir, controlSeam);
    const controlVectors = await controlClient.embed({ kind: 'query', texts: ['hello'], serviceClass: 'foreground' });
    await controlClient.close();

    expect(controlDispatches.length).toBe(1);
    expect(controlVectors.length).toBe(1);
    expect(controlVectors[0]).not.toBeNull();

    await teardown(rig);
    await teardown(gapRig);
    await teardown(controlRig);
  }, 120_000);
});

/* ========================================================================= */
/* B. Row 17 — the wedged worker                                              */
/* ========================================================================= */

describe('CP-063 §4.10 / §13.3 row 17 — wedged worker at the custody deadline', () => {
  /**
   * The whole scenario lives in ONE test, because Bun reaps children that outlive the test
   * that spawned them (convention 11).
   *
   * **The worker start here is performed by the harness**, because §4.8 step 5's start does
   * not exist (block A). What this arm establishes is the supervisor's and host's reaction to
   * a wedged worker **given a ready one** — which is exactly what row 17 names. It does not
   * establish that a supervisor reaches this state on its own.
   */
  test.if(IS_WINDOWS)('draining before termination, descendant death verified, outstanding work fails', async () => {
    // **The client's budget is the binding constraint, and it bounds this arm's design.**
    // `client.ts:425` uses `timeoutFor(kind, n)` as BOTH its own `exchange` timer and the
    // `remainingBudgetMs` the supervisor turns into pre-dispatch expiry. A `query` carries
    // `EMBEDDING_QUERY_TIMEOUT_MS = 200`, so a first draft of this arm — query, 4,000 ms
    // custody deadline — had the client give up at 200 ms and the custody deadline never
    // fire. The arm failed in 370 ms and the *timing*, not the message, was the diagnosis.
    //
    // `batchTimeoutMs(n) = min(2000 + 500*ceil(n/16), 8000)` peaks at **6,000 ms** for the
    // 128-item maximum, so a 128-item `document_batch` buys the largest budget reachable and
    // the deadline must sit well inside it.
    const rig = await makeRig('wedge', { mode: 'wedge', custodyDeadlineMs: 2_000 });

    // §4.8 step 5, performed by the harness.
    await rig.host.ensureStarted();
    expect(rig.host.state()).toBe('ready');

    // The skipped outer-membership check must be VISIBLE as skipped, never silent.
    expect(rig.hostEvents.map((e) => e.event)).toContain('outer_membership_unverified');

    const workerPid = rig.host.generation() === null ? null : readPid(rig.dir, 'worker.json');
    const log = workerLog(rig.dir);
    const spawnEvent = log.find((e) => e.event === 'grandchild_spawned');
    expect(spawnEvent, 'the fixture must have spawned a grandchild after `go`').toBeDefined();
    const gcPid = await waitFor(() => readPid(rig.dir, 'gc.json') !== null, 10_000)
      ? readPid(rig.dir, 'gc.json')
      : null;
    expect(gcPid, 'the grandchild must have recorded its pid').not.toBeNull();

    // Health is `ready` BEFORE the deadline — the state this arm transitions away from.
    expect(rig.supervisor.health().state).toBe('ready');

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const texts = Array.from({ length: 128 }, (_, i) => `wedge-${i}`);
    const started = Date.now();
    const vectors = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });
    const elapsed = Date.now() - started;

    // §4.10: outstanding work resolves `worker_failed`, which the client surfaces as null.
    expect(vectors.length).toBe(128);
    expect(vectors.every((v) => v === null)).toBe(true);

    // **The supervisor's deadline is what ended this, not the client's.** Without this the
    // arm is satisfied by a client that simply timed out, which is exactly the defect the
    // first draft had. The custody deadline is 2,000 ms and the client budget is 6,000 ms.
    expect(elapsed).toBeGreaterThanOrEqual(2_000);
    expect(elapsed).toBeLessThan(6_000);

    // The custody deadline fired, and health went `draining` — before termination, per
    // §4.4/§4.11.4. `declareWorkerDead` sets it prior to `terminate()`.
    expect(rig.supEvents).toContain('worker_custody_deadline');
    expect(rig.supEvents).toContain('worker_failed');
    expect(rig.supervisor.health().state).toBe('draining');

    // Death VERIFIED, to the grandchild — the descendant-death half row 17 owes.
    //
    // **Attribution, stated to the precision the mutations license and no further.** Faking
    // `custody.terminate` as successful ALONE leaves this arm green (mutation M4 survived),
    // because `terminate()` also calls `custody.dispose()` and kill-on-close is armed. Faking
    // BOTH fails it (M4b caught). So what is established is that **the custody object killed
    // the tree** — not that `terminate()` specifically did. That also rules out the rival
    // explanation §25.2 raises: if Bun's own containment of its spawned children were what
    // killed the grandchild, M4b would have survived too.
    const hostEventNames = rig.hostEvents.map((e) => e.event);
    expect(hostEventNames).toContain('worker_terminated');
    expect(hostEventNames).not.toContain('worker_death_unverified');
    if (workerPid !== null) expect(await waitDead(workerPid)).toBe(true);
    expect(await waitDead(gcPid!)).toBe(true);

    /* ---- admission stops, and NO replacement follows -------------------- */
    //
    // §13.3 row 16 owes *"stop admission"*, and §4.10's wedged-worker row owes the other
    // half — *"proceeds as for a crash"*, i.e. the gated start into a **fresh** inner job.
    // A second request through the same connection settles both, and they settle opposite
    // ways.
    //
    // **⚠ MEASURED DIVERGENCE, recorded rather than repaired.** `supervisor.ts` declares
    // `draining = false` at `:292`, sets `this.draining = true` at `:773` in
    // `declareWorkerDead`, and **never resets it** — the only other references are reads at
    // `:383` (health) and `:681` (the pump's early return). So after one custody deadline the
    // supervisor is permanently draining: it refuses every subsequent request `unavailable`
    // and its pump never runs again, so `BrokerWorkerHost.ensureStarted` is never reached and
    // no replacement generation is ever started. §4.10 requires the opposite for the crash
    // path this one is told to follow.
    //
    // Admission stopping is therefore GENUINE and asserted as such; the absent replacement is
    // asserted as the divergence it is, so a future fix fails this arm loudly rather than
    // silently satisfying it. Queued for Rev 39; not repaired here, per the brief.
    const second = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });
    expect(second.length).toBe(128);
    expect(second.every((v) => v === null)).toBe(true);
    expect(rig.supervisor.health().state).toBe('draining');

    // No replacement: exactly one worker was ever spawned, and the fixture logged one start.
    expect(rig.hostEvents.filter((e) => e.event === 'worker_spawned').length).toBe(1);
    expect(workerLog(rig.dir).filter((e) => e.event === 'started').length).toBe(1);

    await client.close();
    await teardown(rig);
  }, 180_000);

  /**
   * The confusable negative. Same deadline, same rig, one variable: the worker answers at
   * roughly a third of the window. It must survive, and nothing may go `draining`.
   *
   * Without this, the arm above is satisfied by a supervisor that terminates every worker.
   */
  test.if(IS_WINDOWS)('CONTROL — a slow-but-progressing worker survives the same deadline', async () => {
    // Same shape as the arm above — 128-item batch, 6,000 ms client budget — with exactly
    // ONE variable changed: the worker answers each chunk in 300 ms instead of never. The
    // custody deadline sits at 4,000 ms, comfortably above the per-dispatch cost and below
    // the client's budget, so a termination here would be attributable to the deadline
    // firing on progressing work rather than to a mis-sized harness.
    const rig = await makeRig('slow', { mode: 'slow', custodyDeadlineMs: 4_000, delayMs: 300 });
    await rig.host.ensureStarted();
    expect(rig.host.state()).toBe('ready');

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const texts = Array.from({ length: 128 }, (_, i) => `slow-${i}`);
    const vectors = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });

    expect(vectors.length).toBe(128);
    expect(vectors.every((v) => v !== null)).toBe(true);
    expect(rig.supEvents).not.toContain('worker_custody_deadline');
    expect(rig.supervisor.health().state).toBe('ready');
    expect(rig.hostEvents.map((e) => e.event)).not.toContain('worker_terminated');

    await client.close();
    await teardown(rig);
  }, 180_000);
});

/* ========================================================================= */
/* C. Row 16 — `terminal_guard`, in two separable halves                      */
/* ========================================================================= */

describe('CP-063 §4.8a / §13.3 row 16 — terminal_guard', () => {
  /**
   * **HALF ONE — the host's reaction to exit class 70.** This proves the seam, not the guard.
   *
   * The fixture exits 70 by fiat; it never consults a realm guard. What is established is
   * §4.8a's requirement that outstanding requests resolve `worker_failed`, and that the exit
   * **class** is observable to the host.
   *
   * **⚠ MEASURED: `worker-host.ts:490`'s terminal-class mapping does NOT reach the dispatch
   * outcome, and this arm asserts what actually happens rather than what that line intends.**
   * `onWorkerGone` is idempotent — *"all three routes can fire for one death"*, first caller
   * wins — and the child's stdout closing drives `FramedChannel`'s `onClose` before
   * `child.exited` settles. Measured 2/2: exit 70 and exit 73 BOTH resolve the waiter with
   * detail `'worker closed the channel'`, so the `code === EXIT_TERMINAL_GUARD ?
   * 'terminal_guard' : 'exit N'` ternary is effectively unreachable on this platform.
   *
   * Nothing consults that detail today — `supervisor.ts`'s pump branches on `status`, never on
   * `detail` — so the §4.8a obligation (outstanding work becomes `worker_failed`) holds. What
   * does **not** hold is the class distinction §4.10 leans on for the GPU posture, which is
   * carried only by the `worker_exited` diagnostic. Recorded for Rev 39; not repaired here,
   * because the brief forbids building production code in this pass.
   *
   * So the class assertion moves to the instrument that genuinely carries it — the
   * `worker_exited` diagnostic, emitted from `child.exited.then` — and it is **awaited**,
   * because it can arrive after the dispatch has already settled by the close route.
   */
  test.if(IS_WINDOWS)('exit 70 fails outstanding work, and the terminal class is observable on the host', async () => {
    const rig = await makeRig('terminal', { mode: 'terminal' });
    await rig.host.ensureStarted();
    expect(rig.host.state()).toBe('ready');

    const outcome = await rig.host.dispatch({ texts: ['die'], kind: 'query' });
    expect(outcome.status).toBe('worker_failed');

    // The class, from the one route that reports it faithfully.
    expect(await waitFor(() => rig.hostEvents.some((e) => e.event === 'worker_exited'))).toBe(true);
    const exited = rig.hostEvents.find((e) => e.event === 'worker_exited');
    expect(exited?.detail).toBe(`code=${EXIT_TERMINAL_GUARD}`);

    await teardown(rig);
  }, 180_000);

  test.if(IS_WINDOWS)('CONTROL — exit 73 also fails the request, but is NOT the terminal class', async () => {
    const rig = await makeRig('fatal', { mode: 'fatal' });
    await rig.host.ensureStarted();

    const outcome = await rig.host.dispatch({ texts: ['die'], kind: 'query' });
    expect(outcome.status).toBe('worker_failed');

    // **This is the discrimination the pair exists for.** `worker.ts:572-577` holds 73 apart
    // from 70 precisely so that *"exited 70 ⇒ the guard was terminal"* is not satisfiable by
    // a worker that never reached the guard. An arm that could not tell them apart would be
    // asserting nothing about the class — and since BOTH resolve the dispatch with the same
    // close-route detail, the diagnostic is the only place the distinction survives.
    expect(await waitFor(() => rig.hostEvents.some((e) => e.event === 'worker_exited'))).toBe(true);
    const exited = rig.hostEvents.find((e) => e.event === 'worker_exited');
    expect(exited?.detail).toBe(`code=${EXIT_WORKER_FATAL}`);
    expect(exited?.detail).not.toBe(`code=${EXIT_TERMINAL_GUARD}`);

    await teardown(rig);
  }, 180_000);

  /**
   * **HALF TWO — the REAL guard transition, in process.**
   *
   * The brief's condition was whether `embedding-process-guard.ts` exposes a path to
   * `isTerminal() === true` without modifying existing source. It does:
   * `getEmbeddingRealmGuard()` is exported and `enterTerminal(signal)` is a public method.
   *
   * So this drives the **real** `dispatch()` from `worker.ts` against the **real** realm
   * guard, with a stub `ModelProvider` supplying the null the guard is only ever consulted
   * after (`worker.ts:217-223`). The provider must be a stub because a real provider cannot
   * be made to return null on demand — which is why `worker.ts` exports `dispatch` and
   * `ModelProvider` as a test seam in the first place.
   *
   * **The pre-transition call is the confusable negative**, and it is the whole discrimination:
   * the identical provider and the identical call must yield `model_unavailable` while the
   * guard is non-terminal, and `terminal` only after the transition. An arm that only ran the
   * second half would pass against a `dispatch` that ignored the guard entirely.
   *
   * **⚠ THIS ARM MUST RESET THE GUARD, AND A REGRESSION IS WHAT ESTABLISHED THAT.** The realm
   * guard is a **process-wide** singleton keyed on `EMBEDDING_REALM_GUARD_SYMBOL_KEY`, and
   * `terminal` is absorbing. Bun runs test files in one process, so the first version of this
   * arm poisoned the guard for every file collected *after* this one: the full suite went
   * 15 → 17 fail, and `embedding-broker-parity.test.ts:471`'s DD-18 arm failed with
   * `Expected: "failure" / Received: "terminal"` — a file this pass never opened.
   *
   * That is pass 6's lesson arriving in a new costume: *a change's stale effect lives, by
   * definition, somewhere you did not look, and only the full suite can see it.* An earlier
   * comment here claimed the transition was "not reversible within this process"; that was
   * wrong — `resetForTests()` exists at `embedding-process-guard.ts:1264` precisely for this,
   * and it also calls `resetEmbeddingHealthForTests()`.
   *
   * The reset is **verified rather than trusted**: a reset that silently did nothing would
   * restore exactly the failure it exists to prevent, so the arm re-runs the same dispatch
   * afterwards and requires the original `model_unavailable` back.
   */
  test('the real realm guard drives the real dispatch from model_unavailable to terminal', async () => {
    const nullProvider: ModelProvider = {
      modelId: 'stub',
      dimensions: 768,
      activeDevice: 'cpu',
      embedQuery: async () => null,
      embedDocument: async () => null,
      embedDocumentBatch: async (texts: string[]) => texts.map(() => null),
    } as unknown as ModelProvider;

    const request = {
      protocolVersion: '1.0',
      requestId: 'r1',
      executionProfile: PROFILE,
      kind: 'query' as const,
      serviceClass: 'foreground' as const,
      remainingBudgetMs: 10_000,
      texts: ['anything'],
    };

    const guard = getEmbeddingRealmGuard();

    // `finally`, not a trailing statement: if any assertion below throws, an unreset guard
    // leaks the absorbing terminal state into every subsequent FILE in this process. The
    // cleanup has to survive the failure path, or a red arm here becomes a red suite there.
    try {
      // NEGATIVE — non-terminal realm, same provider, same call.
      expect(guard.isTerminal()).toBe(false);
      const before = await workerDispatch(nullProvider, request);
      expect(before.kind).toBe('failure');
      if (before.kind === 'failure') expect(before.reason).toBe('model_unavailable');

      // The real transition, through the guard's own public API.
      guard.enterTerminal('webgpu_device_lost');
      expect(guard.isTerminal()).toBe(true);

      const after = await workerDispatch(nullProvider, request);
      expect(after.kind).toBe('terminal');
    } finally {
      guard.resetForTests();
    }

    // The reset is VERIFIED, not trusted. `isTerminal() === false` alone would be satisfied
    // by a flag cleared while the realm stayed broken; re-running the identical dispatch and
    // requiring the ORIGINAL outcome back is what proves the process was actually restored
    // for the files that run after this one.
    expect(guard.isTerminal()).toBe(false);
    const recovered = await workerDispatch(nullProvider, request);
    expect(recovered.kind).toBe('failure');
    if (recovered.kind === 'failure') expect(recovered.reason).toBe('model_unavailable');
  }, 30_000);
});

/* ========================================================================= */
/* D. Row 9 — the idle-exit composition (evidence §25.4's surviving I3)        */
/* ========================================================================= */

describe('CP-063 §4.9 / §13.3 row 9 — the two inputs waitForIdle consumes', () => {
  /**
   * Evidence §25.4 recorded mutation **I3 (the acceptance clock never advances) SURVIVED**,
   * because the landed arms drive `waitForIdle`'s decision *rule* against an
   * `IdleObservable` stub and therefore cannot see whether the supervisor maintains its two
   * inputs. This closes that named gap by driving one real admitted request.
   *
   * Both inputs are asserted, and neither is sufficient alone:
   *   - `lastAcceptedAtMs()` advances at `queue.admit` (`supervisor.ts:658`), using
   *     `receivedAt`, so the expiry clock and the idle clock cannot disagree;
   *   - `outstandingParentCount()` tracks `parentTexts`, which both settlement routes delete
   *     from, so it cannot report work already answered.
   */
  test.if(IS_WINDOWS)('a real admitted request advances the acceptance clock and the outstanding count', async () => {
    const seenOutstanding: number[] = [];
    let sampledDuringDispatch = -1;

    const readyWorker: WorkerHost = {
      state: () => 'ready',
      generation: () => 'd'.repeat(32),
      executionProfile: () => PROFILE,
      runtimeFacts: () => ({ nativeInferenceBuild: { resolution: 'manifest_resolved' } }),
      dispatch: async ({ texts }): Promise<WorkerDispatchOutcome> => {
        // Sampled from INSIDE the dispatch: after this returns the parent settles, so a
        // sample taken afterwards could never observe a non-zero count.
        sampledDuringDispatch = rig.supervisor.outstandingParentCount();
        return {
          status: 'ok',
          vectors: texts.map(() => { const v = new Float32Array(768); v[0] = 1; return v; }),
        };
      },
      terminate: async () => ({ terminated: true, deathVerified: true }),
    };

    const rig = await makeRig('idle-inputs', { mode: 'echo', workerOverride: readyWorker });

    const seededAt = rig.supervisor.lastAcceptedAtMs();
    seenOutstanding.push(rig.supervisor.outstandingParentCount());
    expect(seenOutstanding[0]).toBe(0);

    // A measurable gap, so "advanced" cannot be satisfied by clock granularity.
    await sleep(50);
    const beforeRequest = Date.now();

    const seam = new AvailabilitySeam();
    const client = makeClient(rig.dir, seam);
    const vectors = await client.embed({ kind: 'query', texts: ['tick'], serviceClass: 'foreground' });
    expect(vectors[0]).not.toBeNull();

    const acceptedAt = rig.supervisor.lastAcceptedAtMs();
    expect(acceptedAt).toBeGreaterThan(seededAt);
    expect(acceptedAt).toBeGreaterThanOrEqual(beforeRequest);

    expect(sampledDuringDispatch).toBe(1);
    expect(rig.supervisor.outstandingParentCount()).toBe(0);

    await client.close();
    await teardown(rig);
  }, 120_000);
});

/* ========================================================================= */
/* E. DD-18 at the supervisor composition                                     */
/* ========================================================================= */

describe('CP-063 DD-18 / §13.3 row 3 residue — one failed chunk in a 4-chunk dispatch', () => {
  /**
   * §13.3 row 3's recorded residue: *"the supervisor-level composition of one failed chunk
   * within a 4-chunk dispatch is not separately driven; DD-18 is proven at the worker seam
   * and at the queue."* This drives it at the supervisor.
   *
   * 128 items is exactly `MAX_ITEM_COUNT`, and `chunkItemsFor` returns `QUEUE_CHUNK_ITEMS`
   * (32) for both classes, so one wire request becomes exactly **four** worker dispatches —
   * the same arithmetic §19.7 recorded from the other side. The fixture fails dispatch index
   * **1**, so the parent has already accumulated a successful chunk when the failure lands:
   * a fixture that failed the first chunk would pass against an implementation that never
   * accumulated anything.
   */
  test.if(IS_WINDOWS)('the parent is all-null at the client, with exactly one typed event', async () => {
    const rig = await makeRig('dd18', { mode: 'chunkfail', failAt: 1 });
    await rig.host.ensureStarted();
    expect(rig.host.state()).toBe('ready');

    const seam = new AvailabilitySeam();
    const events = collect(seam);
    const client = makeClient(rig.dir, seam);

    const texts = Array.from({ length: 128 }, (_, i) => `item-${i}`);
    const started = Date.now();
    const vectors = await client.embed({ kind: 'document_batch', texts, serviceClass: 'background' });
    const elapsed = Date.now() - started;

    // All-or-none: same length, every element null. A shorter array would be the incumbent's
    // clamp behaviour, which §4.5 explicitly does not reproduce.
    expect(vectors.length).toBe(128);
    expect(vectors.every((v) => v === null)).toBe(true);

    // Exactly one typed availability event (§9.1 item 20).
    expect(events.length).toBe(1);

    // **The two assertions below exist because a mutation proved the ones above vacuous.**
    // Replacing `chunkFailed`'s settlement with `null` — so the supervisor silently drops the
    // parent instead of failing it — left every assertion above still true: the client simply
    // waits out its 6,000 ms budget and returns the same 128 nulls, with the same single
    // event and the same two dispatches. All-null is reached by BOTH routes, so all-null
    // cannot discriminate them. §17.7 records the same shape in arm (g).
    //
    // What separates them is *how* the caller learned: an actively-settled parent fails in
    // milliseconds carrying the wire reason, a dropped one costs the full client budget and
    // carries `timeout`.
    expect(elapsed).toBeLessThan(3_000);
    expect(events[0]!.reason).toBe('model_unavailable');

    // The worker observed the chunking, and stopped being dispatched to after the failure:
    // two dispatches (index 0 succeeded, index 1 failed), never all four.
    const log = workerLog(rig.dir);
    const dispatches = log.filter((e) => e.event === 'dispatch');
    expect(dispatches.length).toBe(2);
    expect(log.some((e) => e.event === 'chunk_failed')).toBe(true);

    await client.close();
    await teardown(rig);
  }, 180_000);
});
